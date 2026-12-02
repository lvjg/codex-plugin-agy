import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { extractAntigravityHandoff } from "../scripts/lib/agy-session-transfer.mjs";
import { buildAppServerAuthStatus } from "../scripts/lib/codex-env.mjs";
import { collectReviewContext, resolveReviewTarget } from "../scripts/lib/git.mjs";
import { CodexJobManager } from "../scripts/lib/job-manager.mjs";
import { runCommand, runCommandChecked } from "../scripts/lib/process.mjs";
import {
  getConfig,
  getJob,
  getJobLogPath,
  listJobs,
  loadState,
  resolveJobsDir,
  resolveStateDir,
  resolveStateFile,
  resolveWorktreesDir,
  saveState,
  setConfig,
  upsertJob
} from "../scripts/lib/state-store.mjs";
import { truncateUtf8Bytes } from "../scripts/lib/utf8.mjs";
import { createIsolatedWorktree, removeIsolatedWorktree } from "../scripts/lib/worktree.mjs";
import { createTempGitRepo, getDeadPid, withTempPluginData } from "./test-helpers.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TEST_DIR, "..");
const FAKE_CODEX = path.join(TEST_DIR, "fake-codex.mjs");

test("concurrent multi-thread routing, child collabAgentToolCall, and inferred completion", async () => {
  const repo = createTempGitRepo("codex-agy-mux-");
  const envData = withTempPluginData("codex-agy-data-");

  const manager = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX,
    inferredCompletionDelayMs: 60
  });

  try {
    const [j1, j2] = await Promise.all([
      manager.startTask({ cwd: repo, prompt: "[COLLAB] [SLOW:80] task one", conversationId: "conv-1" }),
      manager.startTask({ cwd: repo, prompt: "[INFER_COMPLETE] [SLOW:40] task two", conversationId: "conv-1" })
    ]);

    assert.notEqual(j1.threadId, j2.threadId);

    const waited = await manager.waitForJobs({
      cwd: repo,
      jobIds: [j1.jobId, j2.jobId],
      waitMode: "all",
      timeoutMs: 5_000
    });

    assert.equal(waited.timedOut, false);
    assert.equal(waited.completed.length, 2);

    const r1 = waited.completed.find((c) => c.jobId === j1.jobId);
    const r2 = waited.completed.find((c) => c.jobId === j2.jobId);
    assert.equal(r1.status, "completed");
    assert.match(r1.finalMessage, /task one/);
    assert.deepEqual(r1.filesChanged, ["src/child.js"]);

    assert.equal(r2.status, "completed");
    assert.match(r2.finalMessage, /task two/);
  } finally {
    await manager.close();
    fs.rmSync(repo, { recursive: true, force: true });
    envData.restore();
  }
});

test("standard review default inline, branch+baseRef, baseRef injection guard, CJK & symlink collectReviewContext", async () => {
  const repo = createTempGitRepo("codex-agy-review-");
  const envData = withTempPluginData("codex-agy-data-");
  const outsideSecret = path.join(os.tmpdir(), `codex-agy-secret-${Date.now()}.txt`);
  fs.writeFileSync(outsideSecret, "SUPER_SECRET_DO_NOT_LEAK\n", "utf8");

  const manager = new CodexJobManager({ pluginRoot: PLUGIN_ROOT, codexBin: FAKE_CODEX });

  try {
    // Working-tree change + CJK untracked file + untracked symlink pointing outside repo
    fs.writeFileSync(path.join(repo, "app.js"), "export const x = 2;\n", "utf8");
    fs.writeFileSync(path.join(repo, "中文测试文件.txt"), "你好世界\n", "utf8");
    fs.symlinkSync(outsideSecret, path.join(repo, "leak-link.txt"));

    // collectReviewContext includes CJK untracked content and excludes symlink content
    const ctx = collectReviewContext(repo, { mode: "working-tree", label: "working tree diff" });
    assert.match(ctx, /--- 中文测试文件\.txt ---/);
    assert.match(ctx, /你好世界/);
    assert.match(ctx, /- leak-link\.txt \(symlink, omitted\)/);
    assert.doesNotMatch(ctx, /SUPER_SECRET_DO_NOT_LEAK/);

    // baseRef option injection rejected
    assert.throws(() => resolveReviewTarget(repo, { scope: "branch", baseRef: "--all" }), /Invalid baseRef/);
    await assert.rejects(
      () => manager.runReview({ cwd: repo, mode: "standard", scope: "branch", baseRef: "--all" }),
      /Invalid baseRef/
    );

    // focus guard on standard mode
    await assert.rejects(
      () => manager.runReview({ cwd: repo, mode: "standard", focus: "check auth" }),
      /does not support custom `focus`/
    );

    // Default delivery for standard review is "inline"
    const standardInline = await manager.runReview({ cwd: repo, mode: "standard" });
    assert.equal(standardInline.status, "completed");
    assert.match(standardInline.reviewText, /target=uncommittedChanges/);
    assert.match(standardInline.reviewText, /delivery=inline/);

    // Explicit detached delivery
    const standardDetached = await manager.runReview({ cwd: repo, mode: "standard", delivery: "detached" });
    assert.equal(standardDetached.status, "completed");
    assert.match(standardDetached.reviewText, /delivery=detached/);

    // Branch review with explicit baseRef
    runCommandChecked("git", ["checkout", "-b", "feat/branch-review"], { cwd: repo });
    fs.unlinkSync(path.join(repo, "leak-link.txt"));
    fs.unlinkSync(path.join(repo, "中文测试文件.txt"));
    runCommandChecked("git", ["add", "app.js"], { cwd: repo });
    runCommandChecked("git", ["commit", "-m", "feat change"], { cwd: repo });

    const branchReview = await manager.runReview({
      cwd: repo,
      mode: "standard",
      scope: "branch",
      baseRef: "main"
    });
    assert.equal(branchReview.status, "completed");
    assert.match(branchReview.reviewText, /target=baseBranch/);
    assert.match(branchReview.reviewText, /branch=main/);
    assert.match(branchReview.reviewText, /delivery=inline/);

    // Adversarial structured review
    const adv = await manager.runReview({
      cwd: repo,
      mode: "adversarial",
      scope: "branch",
      baseRef: "main",
      focus: "check input validation"
    });
    assert.equal(adv.status, "completed");
    assert.equal(adv.structuredReview.verdict, "needs-attention");
    assert.equal(adv.structuredReview.findings.length, 1);
  } finally {
    await manager.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outsideSecret, { force: true });
    envData.restore();
  }
});

test("model/effort passthrough & null defaults across run, review, fork + setup unauth/missing/bedrock/gcp", async () => {
  const repo = createTempGitRepo("codex-agy-params-");
  const envData = withTempPluginData("codex-agy-params-data-");
  fs.writeFileSync(path.join(repo, "app.js"), "export const x = 3;\n", "utf8");

  const manager = new CodexJobManager({ pluginRoot: PLUGIN_ROOT, codexBin: FAKE_CODEX });

  try {
    // 1. runTask null defaults
    const runDefault = await manager.runTask({ cwd: repo, prompt: "[ECHO_PARAMS] defaults" });
    assert.equal(runDefault.status, "completed");
    const defaultParams = JSON.parse(runDefault.finalMessage);
    assert.equal(defaultParams.threadModel, null);
    assert.equal(defaultParams.turnModel, null);
    assert.equal(defaultParams.turnEffort, null);

    // 2. runTask explicit model & effort
    const runExplicit = await manager.runTask({
      cwd: repo,
      prompt: "[ECHO_PARAMS] explicit",
      model: "gpt-5.4-mini",
      effort: "high"
    });
    assert.equal(runExplicit.status, "completed");
    const explicitParams = JSON.parse(runExplicit.finalMessage);
    assert.equal(explicitParams.threadModel, "gpt-5.4-mini");
    assert.equal(explicitParams.turnModel, "gpt-5.4-mini");
    assert.equal(explicitParams.turnEffort, "high");

    // 3. runReview standard & adversarial defaults + overrides
    const stdDefault = await manager.runReview({ cwd: repo, mode: "standard" });
    assert.match(stdDefault.reviewText, /model=null/);
    const stdModel = await manager.runReview({ cwd: repo, mode: "standard", model: "gpt-5.4-mini" });
    assert.match(stdModel.reviewText, /model=gpt-5\.4-mini/);

    const advDefault = await manager.runReview({ cwd: repo, mode: "adversarial" });
    assert.match(advDefault.structuredReview.summary, /model=null, effort=null/);
    const advExplicit = await manager.runReview({
      cwd: repo,
      mode: "adversarial",
      model: "gpt-5.4-mini",
      effort: "xhigh"
    });
    assert.match(advExplicit.structuredReview.summary, /model=gpt-5\.4-mini, effort=xhigh/);

    // 4. forkThread null defaults & explicit overrides
    const forkDefault = await manager.forkThread({
      cwd: repo,
      threadId: runDefault.threadId,
      prompt: "[ECHO_PARAMS] fork default"
    });
    assert.equal(forkDefault.ok, true);
    const waitedForkDefault = await manager.waitForJobs({
      cwd: repo,
      jobIds: [forkDefault.jobId],
      waitMode: "all",
      timeoutMs: 5_000
    });
    const forkDefaultParams = JSON.parse(waitedForkDefault.completed[0].finalMessage);
    assert.equal(forkDefaultParams.forkModel, null);
    assert.equal(forkDefaultParams.resumedModel, null);
    assert.equal(forkDefaultParams.turnModel, null);
    assert.equal(forkDefaultParams.turnEffort, null);

    const forkExplicit = await manager.forkThread({
      cwd: repo,
      threadId: runDefault.threadId,
      prompt: "[ECHO_PARAMS] fork explicit",
      model: "gpt-5.4-mini",
      effort: "high"
    });
    assert.equal(forkExplicit.ok, true);
    const waitedForkExplicit = await manager.waitForJobs({
      cwd: repo,
      jobIds: [forkExplicit.jobId],
      waitMode: "all",
      timeoutMs: 5_000
    });
    const forkExplicitParams = JSON.parse(waitedForkExplicit.completed[0].finalMessage);
    assert.equal(forkExplicitParams.forkModel, "gpt-5.4-mini");
    assert.equal(forkExplicitParams.resumedModel, "gpt-5.4-mini");
    assert.equal(forkExplicitParams.turnModel, "gpt-5.4-mini");
    assert.equal(forkExplicitParams.turnEffort, "high");
  } finally {
    await manager.close();
  }

  // 5. buildAppServerAuthStatus unit checks for amazonBedrock & gcp
  const bedrockUnit = buildAppServerAuthStatus(
    { account: { type: "amazonBedrock" }, requiresOpenaiAuth: true },
    { config: {} }
  );
  assert.equal(bedrockUnit.loggedIn, true);
  assert.equal(bedrockUnit.authMethod, "amazonBedrock");
  assert.equal(bedrockUnit.provider, "amazon-bedrock");

  const gcpUnit = buildAppServerAuthStatus(
    { account: { type: "gcp" }, requiresOpenaiAuth: true },
    { config: {} }
  );
  assert.equal(gcpUnit.loggedIn, true);
  assert.equal(gcpUnit.authMethod, "gcp");
  assert.equal(gcpUnit.provider, "gcp");

  // 6. setup() with missing binary, FAKE_CODEX_UNAUTH=1, amazonBedrock, gcp
  const missingMgr = new CodexJobManager({ pluginRoot: PLUGIN_ROOT, codexBin: "/nonexistent/codex-missing-bin" });
  const unauthMgr = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX,
    env: { ...process.env, FAKE_CODEX_UNAUTH: "1" }
  });
  const bedrockMgr = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX,
    env: { ...process.env, FAKE_CODEX_ACCOUNT_TYPE: "amazonBedrock", FAKE_CODEX_OMIT_PROVIDER: "1" }
  });
  const gcpMgr = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX,
    env: { ...process.env, FAKE_CODEX_ACCOUNT_TYPE: "gcp", FAKE_CODEX_OMIT_PROVIDER: "1" }
  });

  try {
    const missingSetup = await missingMgr.setup({ cwd: repo });
    assert.equal(missingSetup.available, false);
    assert.equal(missingSetup.authenticated, false);

    const unauthSetup = await unauthMgr.setup({ cwd: repo });
    assert.equal(unauthSetup.available, true);
    assert.equal(unauthSetup.authenticated, false);
    assert.equal(unauthSetup.authMethod, null);

    const bedrockSetup = await bedrockMgr.setup({ cwd: repo });
    assert.equal(bedrockSetup.available, true);
    assert.equal(bedrockSetup.authenticated, true);
    assert.equal(bedrockSetup.authMethod, "amazonBedrock");
    assert.equal(bedrockSetup.provider, "amazon-bedrock");

    const gcpSetup = await gcpMgr.setup({ cwd: repo });
    assert.equal(gcpSetup.available, true);
    assert.equal(gcpSetup.authenticated, true);
    assert.equal(gcpSetup.authMethod, "gcp");
    assert.equal(gcpSetup.provider, "gcp");
  } finally {
    await Promise.all([missingMgr.close(), unauthMgr.close(), bedrockMgr.close(), gcpMgr.close()]);
    fs.rmSync(repo, { recursive: true, force: true });
    envData.restore();
  }
});

test("willRetry error, subagent error, turn.error failure, and parentThreadId-only thread/started routing", async () => {
  const repo = createTempGitRepo("codex-agy-errors-");
  const envData = withTempPluginData("codex-agy-errors-data-");

  const manager = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX,
    env: { ...process.env, FAKE_CODEX_EMIT_THREAD_STARTED: "1" }
  });

  try {
    // Job A is running with a subagent error; while active, Job B starts and emits thread/started (parentThreadId: null).
    // Job B also hits a transient willRetry:true error before completing.
    const jobA = await manager.startTask({ cwd: repo, prompt: "[SLOW:200] [SUBAGENT_ERROR] job A" });
    const jobB = await manager.startTask({ cwd: repo, prompt: "[WILL_RETRY_ERROR] job B" });

    const waited = await manager.waitForJobs({
      cwd: repo,
      jobIds: [jobA.jobId, jobB.jobId],
      waitMode: "all",
      timeoutMs: 5_000
    });
    assert.equal(waited.timedOut, false);
    assert.equal(waited.completed.length, 2);

    const resA = waited.completed.find((c) => c.jobId === jobA.jobId);
    const resB = waited.completed.find((c) => c.jobId === jobB.jobId);

    // Subagent error did not fail Job A, and parentThreadId routed child fileChanges to Job A only
    assert.equal(resA.status, "completed");
    assert.equal(resA.error, undefined);
    assert.deepEqual(resA.filesChanged, ["src/subagent.js"]);

    // willRetry:true did not fail Job B, and Job A did not hijack Job B's thread
    assert.equal(resB.status, "completed");
    assert.equal(resB.error, undefined);
    assert.match(resB.finalMessage, /job B/);
    assert.deepEqual(resB.filesChanged, []);

    // turn.error without prior error notification fails turn cleanly
    const failedTurn = await manager.runTask({ cwd: repo, prompt: "[TURN_ERROR_ONLY] fail via turn.error" });
    assert.equal(failedTurn.status, "failed");
    assert.match(failedTurn.error, /Turn failed cleanly from turn\.error/);
  } finally {
    await manager.close();
    fs.rmSync(repo, { recursive: true, force: true });
    envData.restore();
  }
});

test("steer, -32601 capability fallback, approval bridge, worktree isolation, and crash recovery", async () => {
  const repo = createTempGitRepo("codex-agy-control-");
  const envData = withTempPluginData("codex-agy-data-");

  const manager = new CodexJobManager({ pluginRoot: PLUGIN_ROOT, codexBin: FAKE_CODEX });

  try {
    // 1. Steer mid-flight (deterministic [WAIT_FOR_STEER] avoids wall-clock flake)
    const started = await manager.startTask({ cwd: repo, prompt: "[WAIT_FOR_STEER] steer target" });
    const steerRes = await manager.steerJob({ jobId: started.jobId, guidance: "use v2 schema" });
    assert.equal(steerRes.ok, true);
    const waitedSteer = await manager.waitForJobs({ cwd: repo, jobIds: [started.jobId], waitMode: "all", timeoutMs: 5_000 });
    assert.match(waitedSteer.completed[0].finalMessage, /STEERED:use v2 schema/);

    // 2. Approval bridge (approvalPolicy: on-request)
    const approvalJob = await manager.startTask({
      cwd: repo,
      prompt: "[APPROVAL] run tests",
      approvalPolicy: "on-request"
    });
    const waitApproval = await manager.waitForJobs({ cwd: repo, jobIds: [approvalJob.jobId], timeoutMs: 5_000 });
    assert.equal(waitApproval.awaitingInput.length, 1);
    const reqId = waitApproval.awaitingInput[0].pendingRequest.requestId;

    const respondRes = await manager.respondToJob({ jobId: approvalJob.jobId, requestId: reqId, decision: "accept" });
    assert.equal(respondRes.ok, true);

    const afterApprove = await manager.waitForJobs({ cwd: repo, jobIds: [approvalJob.jobId], waitMode: "all", timeoutMs: 5_000 });
    assert.equal(afterApprove.completed[0].finalMessage, "APPROVED:accept");

    // 3. Worktree creation, re-entry guard, and interrupt cleanup
    const wtJob = await manager.startTask({ cwd: repo, prompt: "[SLOW:2000] isolated edit", worktree: "create" });
    assert.ok(wtJob.worktreePath && fs.existsSync(wtJob.worktreePath));

    // Nested worktree must be rejected
    await assert.rejects(
      () => manager.startTask({ cwd: wtJob.worktreePath, prompt: "nested", worktree: "create" }),
      /Refusing to create a nested git worktree/
    );

    const cancelRes = await manager.interruptJob({ cwd: repo, jobId: wtJob.jobId, cleanupWorktree: true });
    assert.equal(cancelRes.status, "cancelled");
    assert.equal(cancelRes.worktreeCleaned, true);
    assert.equal(fs.existsSync(wtJob.worktreePath), false);

    // 4. Crash recovery: crashed app-server marks job failed, next run transparently reconnects
    const crashed = await manager.runTask({ cwd: repo, prompt: "[CRASH] boom" });
    assert.equal(crashed.status, "failed");

    const recovered = await manager.runTask({ cwd: repo, prompt: "after crash" });
    assert.equal(recovered.status, "completed");
    assert.match(recovered.finalMessage, /after crash/);
  } finally {
    await manager.close();
    fs.rmSync(repo, { recursive: true, force: true });
    envData.restore();
  }

  // 5. -32601 graceful degradation when steer/fork unsupported
  const repo2 = createTempGitRepo("codex-agy-no-steer-");
  const envData2 = withTempPluginData("codex-agy-data2-");
  const managerNoSteer = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX,
    env: { ...process.env, FAKE_CODEX_NO_STEER: "1", FAKE_CODEX_NO_FORK: "1" }
  });
  try {
    const job = await managerNoSteer.startTask({ cwd: repo2, prompt: "[SLOW:2000] no steer" });
    const steerRes = await managerNoSteer.steerJob({ jobId: job.jobId, guidance: "redirect" });
    assert.equal(steerRes.ok, false);
    assert.equal(steerRes.unsupportedCapability, "turn/steer");

    const forkRes = await managerNoSteer.forkThread({ cwd: repo2, threadId: job.threadId });
    assert.equal(forkRes.ok, false);
    assert.equal(forkRes.unsupportedCapability, "thread/fork");

    await managerNoSteer.interruptJob({ cwd: repo2, jobId: job.jobId });
  } finally {
    await managerNoSteer.close();
    fs.rmSync(repo2, { recursive: true, force: true });
    envData2.restore();
  }
});

test("codex_respond cross-job rejection, ToolRequestUserInput answers formatting, and serverRequest/resolved", async () => {
  const repo = createTempGitRepo("codex-agy-respond-");
  const envData = withTempPluginData("codex-agy-respond-data-");
  const manager = new CodexJobManager({ pluginRoot: PLUGIN_ROOT, codexBin: FAKE_CODEX });

  try {
    // 1. Cross-job requestId rejection preserves both jobs' awaiting_input states
    const [jobA, jobB] = await Promise.all([
      manager.startTask({ cwd: repo, prompt: "[APPROVAL] job A", approvalPolicy: "on-request" }),
      manager.startTask({ cwd: repo, prompt: "[APPROVAL] job B", approvalPolicy: "on-request" })
    ]);

    const bothWaiting = await manager.waitForJobs({
      cwd: repo,
      jobIds: [jobA.jobId, jobB.jobId],
      waitMode: "all",
      timeoutMs: 5_000
    });
    assert.equal(bothWaiting.timedOut, false);
    assert.equal(bothWaiting.awaitingInput.length, 2);

    const reqA = bothWaiting.awaitingInput.find((j) => j.jobId === jobA.jobId).pendingRequest.requestId;
    const reqB = bothWaiting.awaitingInput.find((j) => j.jobId === jobB.jobId).pendingRequest.requestId;

    await assert.rejects(
      () => manager.respondToJob({ jobId: jobA.jobId, requestId: reqB, decision: "accept" }),
      /belongs to job/
    );

    // Neither job was mutated by the rejected cross-job call
    assert.equal(manager.getStatus({ cwd: repo, jobId: jobA.jobId }).status, "awaiting_input");
    assert.equal(manager.getStatus({ cwd: repo, jobId: jobB.jobId }).status, "awaiting_input");

    await manager.respondToJob({ jobId: jobA.jobId, requestId: reqA, decision: "accept" });
    await manager.respondToJob({ jobId: jobB.jobId, requestId: reqB, decision: "decline" });
    const doneAB = await manager.waitForJobs({
      cwd: repo,
      jobIds: [jobA.jobId, jobB.jobId],
      waitMode: "all",
      timeoutMs: 5_000
    });
    assert.equal(doneAB.completed.find((j) => j.jobId === jobA.jobId).finalMessage, "APPROVED:accept");
    assert.equal(doneAB.completed.find((j) => j.jobId === jobB.jobId).finalMessage, "APPROVED:decline");

    // 2. Single-question ToolRequestUserInput formatting with scalar `answer`
    const singleJob = await manager.startTask({
      cwd: repo,
      prompt: "[USER_INPUT_SINGLE] ask one",
      approvalPolicy: "on-request"
    });
    const waitSingle = await manager.waitForJobs({ cwd: repo, jobIds: [singleJob.jobId], timeoutMs: 5_000 });
    assert.equal(waitSingle.awaitingInput.length, 1);
    await manager.respondToJob({
      jobId: singleJob.jobId,
      requestId: waitSingle.awaitingInput[0].pendingRequest.requestId,
      answer: "staging"
    });
    const doneSingle = await manager.waitForJobs({ cwd: repo, jobIds: [singleJob.jobId], waitMode: "all", timeoutMs: 5_000 });
    assert.equal(
      doneSingle.completed[0].finalMessage,
      'USER_INPUT_RESPONSE:{"answers":{"q1":{"answers":["staging"]}}}'
    );

    // 3. Multi-question ToolRequestUserInput: scalar `answer` rejected, `answers` map formatted properly
    const multiJob = await manager.startTask({
      cwd: repo,
      prompt: "[USER_INPUT_MULTI] ask two",
      approvalPolicy: "on-request"
    });
    const waitMulti = await manager.waitForJobs({ cwd: repo, jobIds: [multiJob.jobId], timeoutMs: 5_000 });
    assert.equal(waitMulti.awaitingInput.length, 1);
    const multiReqId = waitMulti.awaitingInput[0].pendingRequest.requestId;

    await assert.rejects(
      () => manager.respondToJob({ jobId: multiJob.jobId, requestId: multiReqId, answer: "prod" }),
      /has 2 questions/
    );

    await manager.respondToJob({
      jobId: multiJob.jobId,
      requestId: multiReqId,
      answers: { q1: "prod", q2: ["fast", "strict"] }
    });
    const doneMulti = await manager.waitForJobs({ cwd: repo, jobIds: [multiJob.jobId], waitMode: "all", timeoutMs: 5_000 });
    assert.equal(
      doneMulti.completed[0].finalMessage,
      'USER_INPUT_RESPONSE:{"answers":{"q1":{"answers":["prod"]},"q2":{"answers":["fast","strict"]}}}'
    );

    // 4. serverRequest/resolved clears awaiting_input and allows turn to finish cleanly
    const resolvedJob = await manager.startTask({
      cwd: repo,
      prompt: "[APPROVAL_RESOLVED_BY_SERVER] external resolve",
      approvalPolicy: "on-request"
    });
    const firstWait = await manager.waitForJobs({ cwd: repo, jobIds: [resolvedJob.jobId], waitMode: "any", timeoutMs: 5_000 });
    assert.equal(firstWait.awaitingInput.length, 1);

    // Wait until serverRequest/resolved clears awaiting_input and turn finishes
    let finalPayload = null;
    const deadline = Date.now() + 5_000;
    while (!finalPayload && Date.now() < deadline) {
      const nextWait = await manager.waitForJobs({
        cwd: repo,
        jobIds: [resolvedJob.jobId],
        waitMode: "all",
        timeoutMs: 200
      });
      if (nextWait.completed.length === 1) {
        finalPayload = nextWait.completed[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(finalPayload, "Job should finish after serverRequest/resolved");
    assert.equal(finalPayload.status, "completed");
    assert.equal(finalPayload.finalMessage, "RESOLVED_EXTERNALLY");
    assert.equal(finalPayload.pendingRequest, undefined);
  } finally {
    await manager.close();
    fs.rmSync(repo, { recursive: true, force: true });
    envData.restore();
  }
});

test("cross-workspace wait/interrupt without cwd, dead-PID stale normalization, same-threadId rejection, and resumeLast filtering", async () => {
  const repo = createTempGitRepo("codex-agy-xws-");
  const envData = withTempPluginData("codex-agy-xws-data-");
  const manager = new CodexJobManager({ pluginRoot: PLUGIN_ROOT, codexBin: FAKE_CODEX });

  try {
    // 1. Completed job in temp repo (different from process.cwd()) can be waited & cleaned up WITHOUT passing cwd
    const completedWt = await manager.runTask({
      cwd: repo,
      prompt: "finish in worktree",
      worktree: "create",
      conversationId: "conv-xws"
    });
    assert.equal(completedWt.status, "completed");
    assert.equal(manager.liveJobs.size, 0);
    assert.ok(completedWt.worktreePath && fs.existsSync(completedWt.worktreePath));

    const waitedNoCwd = await manager.waitForJobs({
      jobIds: [completedWt.jobId],
      waitMode: "all",
      timeoutMs: 2_000
    });
    assert.equal(waitedNoCwd.timedOut, false);
    assert.equal(waitedNoCwd.completed[0].status, "completed");

    const cleanedNoCwd = await manager.interruptJob({
      jobId: completedWt.jobId,
      cleanupWorktree: true
    });
    assert.equal(cleanedNoCwd.ok, true);
    assert.equal(cleanedNoCwd.worktreeCleaned, true);
    assert.equal(fs.existsSync(completedWt.worktreePath), false);
    const persistedAfterCleanup = getJob(repo, completedWt.jobId);
    assert.equal(persistedAfterCleanup.worktreePath, null);
    assert.equal(persistedAfterCleanup.branchName, null);

    // 2. Dead-PID stale job normalization + persisted interruptJob cancellation & worktree clearing
    const deadWt = createIsolatedWorktree(repo, "stale-dead-job");
    upsertJob(repo, {
      jobId: "stale-dead-job",
      kind: "task",
      status: "running",
      ownerPid: getDeadPid(),
      workspaceRoot: repo,
      cwd: deadWt.worktreePath,
      worktreePath: deadWt.worktreePath,
      branchName: deadWt.branchName,
      threadId: "thr_dead"
    });

    const listStatus = manager.getStatus({ cwd: repo });
    assert.equal(listStatus.activeCount, 0);
    const staleSummary = listStatus.jobs.find((j) => j.jobId === "stale-dead-job");
    assert.equal(staleSummary.status, "stale");

    const detailStatus = manager.getStatus({ cwd: repo, jobId: "stale-dead-job" });
    assert.equal(detailStatus.status, "stale");

    const waitStale = await manager.waitForJobs({
      cwd: repo,
      jobIds: ["stale-dead-job"],
      waitMode: "all",
      timeoutMs: 1_000
    });
    assert.equal(waitStale.completed[0].status, "stale");

    const cancelStale = await manager.interruptJob({
      cwd: repo,
      jobId: "stale-dead-job",
      cleanupWorktree: true
    });
    assert.equal(cancelStale.ok, true);
    assert.equal(cancelStale.status, "cancelled");
    assert.equal(cancelStale.worktreeCleaned, true);
    assert.equal(fs.existsSync(deadWt.worktreePath), false);
    const cancelledRecord = getJob(repo, "stale-dead-job");
    assert.equal(cancelledRecord.status, "cancelled");
    assert.equal(cancelledRecord.worktreePath, null);
    assert.equal(cancelledRecord.branchName, null);

    // 3. Concurrent same-threadId rejection + concurrent workspace-write warning
    const runningA = await manager.startTask({
      cwd: repo,
      prompt: "[SLOW:2000] active turn",
      sandbox: "workspace-write",
      conversationId: "conv-conc"
    });

    await assert.rejects(
      () => manager.startTask({ cwd: repo, threadId: runningA.threadId, prompt: "overlap" }),
      /already has an active turn/
    );

    const runningB = await manager.startTask({
      cwd: repo,
      prompt: "[SLOW:2000] second writer",
      sandbox: "workspace-write",
      worktree: "none",
      conversationId: "conv-conc"
    });
    assert.match(runningB.warning ?? "", /worktree: "create"/);

    await manager.interruptJob({ cwd: repo, jobId: runningA.jobId });
    await manager.interruptJob({ cwd: repo, jobId: runningB.jobId });

    // 4. resumeLast skips ephemeral and active jobs, selecting latest completed persistent task
    const persistent1 = await manager.runTask({
      cwd: repo,
      prompt: "persistent job 1",
      ephemeral: false,
      conversationId: "conv-resume"
    });
    const ephemeral2 = await manager.runTask({
      cwd: repo,
      prompt: "ephemeral job 2",
      ephemeral: true,
      conversationId: "conv-resume"
    });
    assert.notEqual(ephemeral2.threadId, persistent1.threadId);

    const active3 = await manager.startTask({
      cwd: repo,
      prompt: "[SLOW:2000] active persistent job 3",
      ephemeral: false,
      conversationId: "conv-resume"
    });

    const resumed4 = await manager.runTask({
      cwd: repo,
      prompt: "should resume persistent1",
      resumeLast: true,
      sandbox: "read-only",
      conversationId: "conv-resume"
    });
    assert.equal(resumed4.threadId, persistent1.threadId);

    await manager.interruptJob({ cwd: repo, jobId: active3.jobId });
  } finally {
    await manager.close();
    fs.rmSync(repo, { recursive: true, force: true });
    envData.restore();
  }
});

test("worktree containment, state-store corrupt backup/active non-pruning/stale lock, waitForJobs timeout, outputSchema/fenced JSON, and happy-path forkThread", async () => {
  const repo = createTempGitRepo("codex-agy-guards-");
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-agy-outside-"));
  const outsideLog = path.join(outsideDir, "do-not-delete.log");
  fs.writeFileSync(outsideLog, "keep me\n", "utf8");
  const envData = withTempPluginData("codex-agy-guards-data-");

  const manager = new CodexJobManager({ pluginRoot: PLUGIN_ROOT, codexBin: FAKE_CODEX });

  try {
    // 1. Worktree containment guard rejects main repo root and outside paths
    assert.throws(
      () => removeIsolatedWorktree(repo, repo),
      /Refusing to remove worktree outside plugin-managed worktrees directory/
    );
    assert.throws(
      () => removeIsolatedWorktree(repo, outsideDir),
      /Refusing to remove worktree outside plugin-managed worktrees directory/
    );
    assert.equal(fs.existsSync(outsideDir), true);

    // 2. state-store corrupt backup
    const stateFile = resolveStateFile(repo);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, "{corrupt json!!!", "utf8");
    const recoveredState = loadState(repo);
    assert.deepEqual(recoveredState.jobs, []);
    const stateFiles = fs.readdirSync(resolveStateDir(repo));
    const backupFile = stateFiles.find((f) => f.startsWith("state.json.corrupt."));
    assert.ok(backupFile, "Corrupt state.json backup file should be created");
    assert.equal(fs.readFileSync(path.join(resolveStateDir(repo), backupFile), "utf8"), "{corrupt json!!!");

    // 3. state-store stale lock recovery (dead PID lock broken cleanly)
    const lockPath = path.join(resolveStateDir(repo), ".state.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: getDeadPid(), token: "stale", createdAt: Date.now() }), "utf8");
    const cfg = setConfig(repo, { stopReviewGate: true });
    assert.equal(cfg.stopReviewGate, true);
    assert.equal(getConfig(repo).stopReviewGate, true);

    // 4. state-store active-job non-pruning + outside logPath containment guard
    const jobsDir = resolveJobsDir(repo);
    fs.mkdirSync(jobsDir, { recursive: true });
    const activeLog = getJobLogPath(repo, "active-old");
    fs.writeFileSync(activeLog, "live log\n", "utf8");
    const droppedInternalLog = getJobLogPath(repo, "done-01");
    fs.writeFileSync(droppedInternalLog, "old log\n", "utf8");

    const bulkJobs = [
      {
        jobId: "active-old",
        kind: "task",
        status: "running",
        ownerPid: process.pid,
        updatedAt: "2020-01-01T00:00:00.000Z",
        logPath: activeLog
      },
      {
        jobId: "done-00",
        kind: "task",
        status: "completed",
        ownerPid: process.pid,
        updatedAt: "2020-01-01T00:00:01.000Z",
        logPath: outsideLog
      },
      {
        jobId: "done-01",
        kind: "task",
        status: "completed",
        ownerPid: process.pid,
        updatedAt: "2020-01-01T00:00:02.000Z",
        logPath: droppedInternalLog
      }
    ];
    for (let i = 2; i < 56; i += 1) {
      bulkJobs.push({
        jobId: `done-${String(i).padStart(2, "0")}`,
        kind: "task",
        status: "completed",
        ownerPid: process.pid,
        updatedAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`,
        logPath: getJobLogPath(repo, `done-${i}`)
      });
    }
    saveState(repo, { jobs: bulkJobs });
    const storedJobs = listJobs(repo);
    assert.equal(storedJobs.length, 50);
    assert.ok(storedJobs.some((j) => j.jobId === "active-old"), "Active job must not be pruned");
    assert.equal(fs.existsSync(activeLog), true);
    assert.equal(fs.existsSync(droppedInternalLog), false);
    assert.equal(fs.existsSync(outsideLog), true, "Outside logPath must never be unlinked");

    // 5. waitForJobs timeout
    const slowJob = await manager.startTask({ cwd: repo, prompt: "[SLOW:3000] timeout target" });
    const timedOutWait = await manager.waitForJobs({
      cwd: repo,
      jobIds: [slowJob.jobId],
      waitMode: "all",
      timeoutMs: 150
    });
    assert.equal(timedOutWait.timedOut, true);
    assert.equal(timedOutWait.running.length, 1);
    assert.equal(timedOutWait.completed.length, 0);
    await manager.interruptJob({ cwd: repo, jobId: slowJob.jobId });

    // 6. outputSchema & fenced/invalid JSON parsing for tasks and adversarial reviews
    const fencedTask = await manager.runTask({
      cwd: repo,
      prompt: "[FENCED_JSON] structured task",
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } } }
    });
    assert.equal(fencedTask.status, "completed");
    assert.equal(fencedTask.structuredOutput?.ok, true);
    assert.equal(fencedTask.structuredOutput?.source, "fenced");

    const invalidJsonTask = await manager.runTask({
      cwd: repo,
      prompt: "[INVALID_JSON] bad json task",
      outputSchema: { type: "object" }
    });
    assert.equal(invalidJsonTask.status, "completed");
    assert.equal(invalidJsonTask.structuredOutput, undefined);
    assert.match(invalidJsonTask.finalMessage, /Not valid JSON/);

    fs.writeFileSync(path.join(repo, "app.js"), "export const x = 7;\n", "utf8");
    const fencedAdv = await manager.runReview({
      cwd: repo,
      mode: "adversarial",
      focus: "[FENCED_JSON] check fenced review"
    });
    assert.equal(fencedAdv.status, "completed");
    assert.equal(fencedAdv.structuredReview?.verdict, "needs-attention");

    const invalidAdv = await manager.runReview({
      cwd: repo,
      mode: "adversarial",
      focus: "[INVALID_JSON] check invalid review"
    });
    assert.equal(invalidAdv.status, "completed");
    assert.equal(invalidAdv.structuredReview, undefined);
    assert.match(invalidAdv.finalMessage, /Not valid JSON/);

    // 7. Happy-path forkThread (without prompt, rejecting promptless worktree:create, and with prompt + worktree)
    const baseTask = await manager.runTask({ cwd: repo, prompt: "fork base", conversationId: "conv-fork-base" });

    const forkNoPrompt = await manager.forkThread({ cwd: repo, threadId: baseTask.threadId });
    assert.equal(forkNoPrompt.ok, true);
    assert.ok(forkNoPrompt.newThreadId && forkNoPrompt.newThreadId !== baseTask.threadId);
    assert.equal(forkNoPrompt.jobId, undefined);

    await assert.rejects(
      () => manager.forkThread({ cwd: repo, threadId: baseTask.threadId, worktree: "create" }),
      /requires `prompt`/
    );

    const forkWithPrompt = await manager.forkThread({
      cwd: repo,
      threadId: baseTask.threadId,
      prompt: "explore alternative branch",
      sandbox: "read-only",
      worktree: "create",
      conversationId: "conv-fork-child"
    });
    assert.equal(forkWithPrompt.ok, true);
    assert.ok(forkWithPrompt.newThreadId && forkWithPrompt.newThreadId !== baseTask.threadId);
    assert.ok(forkWithPrompt.jobId);
    assert.ok(forkWithPrompt.worktreePath && fs.existsSync(forkWithPrompt.worktreePath));

    const waitedFork = await manager.waitForJobs({
      cwd: repo,
      jobIds: [forkWithPrompt.jobId],
      waitMode: "all",
      timeoutMs: 5_000
    });
    assert.equal(waitedFork.completed[0].status, "completed");
    const convStatus = manager.getStatus({ cwd: repo, conversationId: "conv-fork-child" });
    assert.ok(convStatus.jobs.some((j) => j.jobId === forkWithPrompt.jobId));

    const cleanedFork = await manager.interruptJob({
      cwd: repo,
      jobId: forkWithPrompt.jobId,
      cleanupWorktree: true
    });
    assert.equal(cleanedFork.worktreeCleaned, true);
    assert.equal(fs.existsSync(forkWithPrompt.worktreePath), false);
  } finally {
    await manager.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    envData.restore();
  }
});

test("session transfer validates brain root and creates persistent resumable thread", async () => {
  const repo = createTempGitRepo("codex-agy-transfer-");
  const envData = withTempPluginData("codex-agy-data-");
  const fakeBrain = fs.mkdtempSync(path.join(os.tmpdir(), "codex-agy-brain-"));
  const outsideFile = path.join(os.tmpdir(), `outside-${Date.now()}.jsonl`);
  fs.writeFileSync(outsideFile, "{}\n", "utf8");

  const transcriptPath = path.join(fakeBrain, "conv-123", "transcript.jsonl");
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ type: "USER_INPUT", content: "Fix flaky login timeout in auth.ts" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        content: "Identified stale token refresh lock in src/auth.ts",
        tool_calls: [{ name: "read_file", args: { Path: "src/auth.ts" } }]
      })
    ].join("\n") + "\n",
    "utf8"
  );

  // Auto-resolution preference: .system_generated/logs/transcript_full.jsonl over transcript.jsonl
  const autoFullPath = path.join(fakeBrain, "conv-auto", ".system_generated", "logs", "transcript_full.jsonl");
  const autoCompactPath = path.join(fakeBrain, "conv-auto", ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(autoFullPath), { recursive: true });
  fs.writeFileSync(
    autoCompactPath,
    `${JSON.stringify({ type: "USER_INPUT", content: "Compact summary only" })}\n`,
    "utf8"
  );
  fs.writeFileSync(
    autoFullPath,
    `${JSON.stringify({ type: "USER_INPUT", content: "Full transcript auto-located by conversationId" })}\n`,
    "utf8"
  );

  const manager = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX,
    allowedTranscriptRoots: [fakeBrain]
  });

  try {
    await assert.rejects(
      () => manager.transferSession({ cwd: repo, transcriptPath: outsideFile }),
      /outside allowed Antigravity brain directories/
    );

    await assert.rejects(
      () => manager.transferSession({ cwd: repo, conversationId: "../escape" }),
      /Invalid `conversationId` for transcript lookup/
    );

    await assert.rejects(
      () => manager.transferSession({ cwd: repo }),
      /Missing `transcriptPath`/
    );

    const res = await manager.transferSession({ cwd: repo, transcriptPath, focus: "Finish auth lock fix" });
    assert.match(res.resumeCommand, /^codex resume thr_/);
    assert.match(res.summaryPreview, /Fix flaky login timeout/);

    // Auto-locate by conversationId without explicit transcriptPath (prefers transcript_full.jsonl)
    const autoRes = await manager.transferSession({ cwd: repo, conversationId: "conv-auto" });
    assert.match(autoRes.resumeCommand, /^codex resume thr_/);
    assert.match(autoRes.summaryPreview, /Full transcript auto-located by conversationId/);

    // Falls back to compact .system_generated/logs/transcript.jsonl when transcript_full.jsonl is absent
    fs.rmSync(autoFullPath);
    const fallbackRes = await manager.transferSession({ cwd: repo, conversationId: "conv-auto" });
    assert.match(fallbackRes.resumeCommand, /^codex resume thr_/);
    assert.match(fallbackRes.summaryPreview, /Compact summary only/);
  } finally {
    await manager.close();
    fs.rmSync(repo, { recursive: true, force: true });
    envData.restore();
    fs.rmSync(fakeBrain, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }
});

test("regression: sync detached review burst, liveJobs eviction, close() settles captures, worktree rollback & resumeLast", async () => {
  const repo = createTempGitRepo("codex-agy-regressions-");
  const envData = withTempPluginData("codex-agy-reg-data-");
  fs.writeFileSync(path.join(repo, "app.js"), "export const x = 99;\n", "utf8");

  const manager = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX,
    env: { ...process.env, FAKE_CODEX_SYNC_REVIEW_BURST: "1" }
  });

  try {
    // Bug 1: detached reviewThreadId notifications emitted in the SAME stdout chunk as review/start response
    const syncReview = await manager.runReview({ cwd: repo, mode: "standard", delivery: "detached" });
    assert.equal(syncReview.status, "completed");
    assert.match(syncReview.reviewText, /uncommittedChanges/);
    // Bug 2a: terminal jobs evicted from liveJobs
    assert.equal(manager.liveJobs.size, 0);

    // Bug 8: conflicting setup flags throw
    await assert.rejects(
      () => manager.setup({ cwd: repo, enableReviewGate: true, disableReviewGate: true }),
      /Cannot pass both/
    );

    // Bug 3: worktree rollback when turn/start fails
    await assert.rejects(
      () => manager.startTask({ cwd: repo, prompt: "[FAIL_TURN_START]", worktree: "create" }),
      /Simulated turn\/start failure/
    );
    const wtBase = resolveWorktreesDir(repo);
    const remainingWorktrees = fs.existsSync(wtBase) ? fs.readdirSync(wtBase) : [];
    assert.equal(remainingWorktrees.length, 0);
    const codexBranches = runCommand("git", ["branch", "--list", "codex-bridge/*"], { cwd: repo }).stdout.trim();
    assert.equal(codexBranches, "");

    // Bug 4: resumeLast=true with worktree=create still finds prior thread from main repo state
    const first = await manager.runTask({ cwd: repo, prompt: "initial persistent task", conversationId: "conv-wt" });
    assert.equal(first.status, "completed");
    const resumedInWt = await manager.runTask({
      cwd: repo,
      prompt: "continue in isolated worktree",
      resumeLast: true,
      worktree: "create",
      conversationId: "conv-wt"
    });
    assert.equal(resumedInWt.threadId, first.threadId);
    await manager.interruptJob({ cwd: repo, jobId: resumedInWt.jobId, cleanupWorktree: true });

    // Bug 2b: closing pool settles any in-flight capture instead of hanging forever
    const inFlight = await manager.startTask({ cwd: repo, prompt: "[SLOW:5000] will be closed" });
    const waitPromise = manager.waitForJobs({ cwd: repo, jobIds: [inFlight.jobId], waitMode: "all", timeoutMs: 5_000 });
    await manager.close();
    const afterClose = await waitPromise;
    assert.equal(afterClose.timedOut, false);
    assert.equal(afterClose.completed[0].status, "failed");
  } finally {
    await manager.close();
    fs.rmSync(repo, { recursive: true, force: true });
    envData.restore();
  }
});

test("regression: large diff ENOBUFS + unborn HEAD in collectReviewContext, CJK UTF-8 byte budget, and failed transfer", async () => {
  // Bug 5: unborn HEAD (no commits yet) + >250KB staged diff triggers ENOBUFS fallback cleanly
  const unbornRepo = fs.mkdtempSync(path.join(os.tmpdir(), "codex-agy-unborn-"));
  const fakeBrain = fs.mkdtempSync(path.join(os.tmpdir(), "codex-agy-cjkbrain-"));
  const envData = withTempPluginData("codex-agy-cjkdata-");

  try {
    runCommandChecked("git", ["init", "-b", "main"], { cwd: unbornRepo });
    fs.writeFileSync(path.join(unbornRepo, "big.txt"), `${"A".repeat(120)}\n`.repeat(2500), "utf8");
    runCommandChecked("git", ["add", "big.txt"], { cwd: unbornRepo });

    const ctx = collectReviewContext(unbornRepo, { mode: "working-tree", label: "working tree diff" });
    assert.match(ctx, /Diff exceeds inline limit; stat summary:/);
    assert.match(ctx, /big\.txt/);

    // Surrogate-safe UTF-8 byte truncation never splits emoji surrogate pairs or exceeds byte budget
    const emojiTrunc = truncateUtf8Bytes("a😀b😀c", 10, "...");
    assert.equal(emojiTrunc.truncated, true);
    assert.ok(Buffer.byteLength(emojiTrunc.text, "utf8") <= 10);
    assert.equal(emojiTrunc.text.includes("\uFFFD"), false);
    assert.equal(Buffer.from(emojiTrunc.text, "utf8").toString("utf8"), emojiTrunc.text);
    const exactFit = truncateUtf8Bytes("中文😀", 10, "...");
    assert.deepEqual(exactFit, { text: "中文😀", truncated: false });

    // Bug 6: CJK UTF-8 byte truncation respects 12KB byte budget
    const cjkTranscript = path.join(fakeBrain, "conv-cjk", "transcript.jsonl");
    fs.mkdirSync(path.dirname(cjkTranscript), { recursive: true });
    const lines = [];
    for (let i = 0; i < 40; i += 1) {
      lines.push(JSON.stringify({ type: "USER_INPUT", content: `中文需求描述${i}：` + "修复鉴权超时问题并补充回归测试".repeat(30) }));
      lines.push(JSON.stringify({ type: "PLANNER_RESPONSE", content: `中文分析结论${i}：` + "定位到锁竞争与重试退避缺陷".repeat(40) }));
    }
    fs.writeFileSync(cjkTranscript, lines.join("\n") + "\n", "utf8");

    const handoff = await extractAntigravityHandoff(unbornRepo, cjkTranscript, { allowedRoots: [fakeBrain] });
    // Summary portion inside prompt must respect the 12KB UTF-8 budget (prompt header is < 250 bytes)
    assert.ok(Buffer.byteLength(handoff.prompt, "utf8") <= 12 * 1024 + 300);

    // Bug 6: failed transferSession throws instead of returning fake resumeCommand
    const repo = createTempGitRepo("codex-agy-transfer-fail-");
    const manager = new CodexJobManager({
      pluginRoot: PLUGIN_ROOT,
      codexBin: FAKE_CODEX,
      allowedTranscriptRoots: [fakeBrain]
    });
    try {
      await assert.rejects(
        () => manager.transferSession({ cwd: repo, transcriptPath: cjkTranscript, focus: "[CRASH]" }),
        /Session transfer failed/
      );
    } finally {
      await manager.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(unbornRepo, { recursive: true, force: true });
    fs.rmSync(fakeBrain, { recursive: true, force: true });
    envData.restore();
  }
});
