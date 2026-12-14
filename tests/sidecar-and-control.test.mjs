import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { WorkspaceAppServerPool } from "../scripts/lib/app-server-mux.mjs";
import { CodexJobManager } from "../scripts/lib/job-manager.mjs";
import { runCommand } from "../scripts/lib/process.mjs";
import { getJobLogPath, getPluginDataRoot, loadState, readLogTail, resolveJobsDir, upsertJob } from "../scripts/lib/state-store.mjs";
import { applyTurnNotification, createTurnCaptureState } from "../scripts/lib/turn-capture.mjs";
import { CONSOLE_API_VERSION, createConsoleApi, extractSdkParams } from "../sidecars/codex-console/server.mjs";
import { createTempGitRepo, getDeadPid, withTempPluginData } from "./test-helpers.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TEST_DIR, "..");
const FAKE_CODEX = path.join(TEST_DIR, "fake-codex.mjs");
const SIDECAR_SERVER = path.join(PLUGIN_ROOT, "sidecars", "codex-console", "server.mjs");

test("Phase 2: Sidecar control queue performs zero-token steer, respond, and stop against live CodexJobManager", async () => {
  const repo = createTempGitRepo("codex-p2-ctrl-", { name: "app.js", content: "export const v = 1;\n" });
  const envData = withTempPluginData("codex-p2-ctrl-data-");

  const manager = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX
  });
  const api = createConsoleApi({ codexBin: FAKE_CODEX, controlTimeoutMs: 4_000 });

  try {
    // 1. Live steer via Sidecar -> control-queue -> CodexJobManager.steerJob
    const steerStarted = await manager.startTask({
      cwd: repo,
      prompt: "[WAIT_FOR_STEER] inspect module",
      conversationId: "conv-a"
    });
    const steerRes = await api.steerJob({
      workspace: repo,
      jobId: steerStarted.jobId,
      guidance: "focus on tests/auth.test.mjs only"
    });
    assert.equal(steerRes.ok, true);
    const waitedSteer = await manager.waitForJobs({
      cwd: repo,
      jobIds: [steerStarted.jobId],
      waitMode: "all",
      timeoutMs: 5_000
    });
    assert.equal(waitedSteer.completed[0].status, "completed");
    assert.match(waitedSteer.completed[0].finalMessage, /focus on tests\/auth\.test\.mjs only/);

    // 2. Live approval respond via Sidecar -> control-queue -> CodexJobManager.respondToJob
    const approvalStarted = await manager.startTask({
      cwd: repo,
      prompt: "[APPROVAL] run command",
      approvalPolicy: "on-request",
      conversationId: "conv-a"
    });
    const waitingApproval = await manager.waitForJobs({
      cwd: repo,
      jobIds: [approvalStarted.jobId],
      waitMode: "any",
      timeoutMs: 5_000
    });
    assert.equal(waitingApproval.awaitingInput.length, 1);
    const reqId = waitingApproval.awaitingInput[0].pendingRequest.requestId;

    const respondRes = await api.respondJob({
      workspace: repo,
      jobId: approvalStarted.jobId,
      requestId: reqId,
      decision: "accept"
    });
    assert.equal(respondRes.ok, true);
    const afterApprove = await manager.waitForJobs({
      cwd: repo,
      jobIds: [approvalStarted.jobId],
      waitMode: "all",
      timeoutMs: 5_000
    });
    assert.equal(afterApprove.completed[0].status, "completed");
    assert.match(afterApprove.completed[0].finalMessage, /APPROVED:accept/);

    // 3. Live stop + concurrent-write conflict detection from another conversation
    const longTask = await manager.startTask({
      cwd: repo,
      prompt: "[SLOW:3000] edit workspace files",
      sandbox: "workspace-write",
      conversationId: "conv-other"
    });

    const statusFromA = await api.getStatus({ workspace: repo, conversationId: "conv-a" });
    assert.equal(statusFromA.sameWorkspaceActiveCount, 1);
    assert.equal(statusFromA.otherConversationWriteConflict, true);

    const stopRes = await api.stopJob({ workspace: repo, jobId: longTask.jobId });
    assert.equal(stopRes.ok, true);
    const afterStop = await manager.waitForJobs({
      cwd: repo,
      jobIds: [longTask.jobId],
      waitMode: "all",
      timeoutMs: 5_000
    });
    assert.equal(afterStop.completed[0].status, "cancelled");
  } finally {
    await manager.close();
    fs.rmSync(repo, { recursive: true, force: true });
    envData.restore();
  }
});

test("Phase 2: Sidecar APIs cover dead-PID stale protection, worktree diff & cleanup, options/quota/config, and auth gate", async () => {
  const repo = createTempGitRepo("codex-p2-api-", { name: "index.js", content: "export const n = 1;\n" });
  const envData = withTempPluginData("codex-p2-api-data-");

  const fakeCodexDir = path.join(envData.pluginData, "codex-home");
  fs.mkdirSync(fakeCodexDir, { recursive: true });
  const fakeConfigPath = path.join(fakeCodexDir, "config.toml");
  fs.writeFileSync(fakeConfigPath, 'model = "gpt-5.4"\n', "utf8");

  const manager = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX,
    codexConfigPath: fakeConfigPath
  });
  const api = createConsoleApi({ codexBin: FAKE_CODEX, codexConfigPath: fakeConfigPath });

  try {
    // 1. Dead-PID stale normalization in Sidecar
    const deadPid = getDeadPid();
    upsertJob(repo, {
      jobId: "task-zombie",
      kind: "task",
      mode: "workspace-write",
      status: "running",
      ownerPid: deadPid,
      workspaceRoot: repo,
      cwd: repo,
      conversationId: "conv-1",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    const status = await api.getStatus({ workspace: repo, conversationId: "conv-1" });
    const zombie = status.jobs.find((j) => j.jobId === "task-zombie");
    assert.equal(zombie.status, "stale");
    assert.equal(status.sameWorkspaceActiveCount, 0);

    const stopZombie = await api.stopJob({ workspace: repo, jobId: "task-zombie" });
    assert.equal(stopZombie.ok, true);
    assert.equal(stopZombie.normalizedStale, true);

    // 2. Worktree diff + cleanup closure
    const wtTask = await manager.runTask({
      cwd: repo,
      prompt: "worktree check",
      worktree: "create",
      conversationId: "conv-1"
    });
    assert.equal(wtTask.status, "completed");
    assert.ok(wtTask.worktreePath && fs.existsSync(wtTask.worktreePath));
    fs.writeFileSync(path.join(wtTask.worktreePath, "index.js"), "export const n = 2;\n", "utf8");
    fs.writeFileSync(path.join(wtTask.worktreePath, "added.txt"), "hello worktree\n", "utf8");

    const wtDiff = api.getDiff({ workspace: repo, jobId: wtTask.jobId });
    assert.equal(wtDiff.ok, true);
    assert.equal(wtDiff.source, "worktree");
    assert.equal(wtDiff.isGit, true);
    assert.ok(wtDiff.files.some((f) => f.path === "index.js" && f.status === "M"));
    assert.ok(wtDiff.files.some((f) => f.path === "added.txt" && f.status === "?"));

    const cleaned = api.cleanupWorktree({ workspace: repo, jobId: wtTask.jobId });
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.worktreeCleaned, true);
    assert.equal(fs.existsSync(wtTask.worktreePath), false);

    // 3. Options, Quota, and Config endpoints
    const opts = await api.getOptions({ workspace: repo, refresh: true });
    assert.equal(opts.ok, true);
    assert.equal(opts.models.length, 2);

    const quota = await api.getQuota({ refresh: true });
    assert.equal(quota.ok, true);
    assert.equal(quota.quota.primary.remainingPercent, 88);
    assert.equal("getLog" in api, false, "getLog must be removed from console API");

    const cfgRes = api.updateConfig({ workspace: repo, stopReviewGate: true });
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.config.stopReviewGate, true);

    // 4. Direct execution endpoints & sidecar_sdk flat params extraction
    assert.deepEqual(
      extractSdkParams({ workspace: repo, conversationId: "conv-1", refresh: "1" }),
      { workspace: repo, conversationId: "conv-1", refresh: "1" }
    );
    assert.deepEqual(
      extractSdkParams({ workspace: repo, stopReviewGate: true }),
      { workspace: repo, stopReviewGate: true }
    );
    assert.deepEqual(
      extractSdkParams(JSON.stringify({ workspace: repo, mode: "adversarial" })),
      { workspace: repo, mode: "adversarial" }
    );
    assert.deepEqual(
      extractSdkParams({ query: { workspace: repo }, body: { guidance: "focus" } }),
      { workspace: repo, guidance: "focus" }
    );

    const directTask = await api.startTask({
      workspace: repo,
      prompt: "Fix edge case in parser and run tests"
    });
    assert.equal(directTask.ok, true);
    assert.ok(directTask.jobId);
    assert.ok(directTask.threadId);
    const stAfterTask = await api.getStatus({ workspace: repo });
    assert.equal(stAfterTask.workingTree.isGit, true);
    assert.equal(typeof stAfterTask.workingTree.filesCount, "number");
    const persistedDirect = stAfterTask.jobs.find((j) => j.jobId === directTask.jobId);
    assert.ok(persistedDirect);
    assert.equal(persistedDirect.title, "Fix edge case in parser and run tests");

    // Native Codex CLI session title enrichment from session_index.jsonl
    const codexDir = path.dirname(fakeConfigPath);
    fs.writeFileSync(
      path.join(codexDir, "session_index.jsonl"),
      JSON.stringify({ id: directTask.threadId, thread_name: "解析器边界条件修复" }) + "\n",
      "utf8"
    );
    const stWithNativeTitle = await api.getStatus({ workspace: repo });
    const enrichedDirect = stWithNativeTitle.jobs.find((j) => j.jobId === directTask.jobId);
    assert.equal(enrichedDirect.threadName, "解析器边界条件修复");

    const directReview = await api.startReview({
      workspace: repo,
      mode: "standard"
    });
    assert.equal(directReview.ok, true);
    assert.ok(directReview.jobId);

    const directFork = await api.forkThread({
      workspace: repo,
      threadId: directTask.threadId,
      prompt: "Try alternative parsing strategy"
    });
    assert.equal(directFork.ok, true);
    assert.ok(directFork.newThreadId);
    assert.ok(directFork.jobId);

    // 5. Sidecar refuses unauthenticated standalone startup without CODEX_CONSOLE_STANDALONE=1
    const unauth = runCommand(process.execPath, [SIDECAR_SERVER], {
      cwd: PLUGIN_ROOT,
      env: { PATH: process.env.PATH, HOME: process.env.HOME }
    });
    assert.notEqual(unauth.status, 0);
    assert.match(unauth.stderr, /Refusing to start unauthenticated standalone HTTP server/);

    // 6. getPluginDataRoot derives plugin_data from ANTIGRAVITY_EXECUTABLE_DATA_DIR when PLUGIN_DATA is unset
    const prevPluginData = process.env.PLUGIN_DATA;
    const prevExecDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    try {
      delete process.env.PLUGIN_DATA;
      process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = "/tmp/fake-agy/sidecar_data/codex-bridge/codex-console/data";
      assert.equal(getPluginDataRoot(), path.resolve("/tmp/fake-agy/plugin_data/codex-bridge"));
    } finally {
      if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
      else process.env.PLUGIN_DATA = prevPluginData;
      if (prevExecDir === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
      else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExecDir;
    }
  } finally {
    await api.close();
    await manager.close();
    fs.rmSync(repo, { recursive: true, force: true });
    envData.restore();
  }
});

test("Phase 3: Cross-project conversationId aggregation, clean empty state, native rename, version tag, and workspace default inheritance", async () => {
  const repoA = createTempGitRepo("codex-p3-a-", { name: "a.js", content: "export const a = 1;\n" });
  const repoB = createTempGitRepo("codex-p3-b-", { name: "b.js", content: "export const b = 1;\n" });
  const envData = withTempPluginData("codex-p3-data-");

  const fakeCodexDir = path.join(envData.pluginData, "codex-home");
  fs.mkdirSync(fakeCodexDir, { recursive: true });
  const fakeConfigPath = path.join(fakeCodexDir, "config.toml");
  fs.writeFileSync(fakeConfigPath, 'model = "gpt-5.4"\n', "utf8");

  const manager = new CodexJobManager({
    pluginRoot: PLUGIN_ROOT,
    codexBin: FAKE_CODEX,
    codexConfigPath: fakeConfigPath
  });
  const api = createConsoleApi({ codexBin: FAKE_CODEX, codexConfigPath: fakeConfigPath });

  try {
    // 1. Seed tasks across two repos under the same conversationId + one unrelated conversation
    const jobA = await manager.runTask({
      cwd: repoA,
      prompt: "task in repo A",
      conversationId: "conv-shared"
    });
    const jobB = await manager.runTask({
      cwd: repoB,
      prompt: "task in repo B",
      conversationId: "conv-shared"
    });
    await manager.runTask({
      cwd: repoB,
      prompt: "unrelated task",
      conversationId: "conv-unrelated"
    });

    // 2. Clean empty state: no workspace, no hostWorkspace, fresh conversationId -> must NOT auto-grab repoA/repoB jobs
    const cleanEmpty = await api.getStatus({ conversationId: "conv-fresh-empty" });
    assert.equal(cleanEmpty.serverVersion, CONSOLE_API_VERSION);
    assert.equal(cleanEmpty.workspaceRoot, null);
    assert.deepEqual(cleanEmpty.jobs, []);
    assert.deepEqual(cleanEmpty.conversationJobs, []);
    assert.ok(cleanEmpty.projects.length >= 2, "Known projects remain browsable on demand");

    // 3. Cross-project aggregation for conv-shared while anchored on repoA
    const aggOnA = await api.getStatus({
      workspace: repoA,
      hostWorkspace: repoA,
      conversationId: "conv-shared"
    });
    assert.equal(aggOnA.serverVersion, CONSOLE_API_VERSION);
    assert.equal(aggOnA.conversationJobs.length, 2);
    const inA = aggOnA.conversationJobs.find((j) => j.jobId === jobA.jobId);
    const inB = aggOnA.conversationJobs.find((j) => j.jobId === jobB.jobId);
    assert.ok(inA && inB);
    assert.equal(inA.isCrossProject, false);
    assert.equal(inB.isCrossProject, true);
    assert.equal(inB.workspaceName, path.basename(repoB));

    // 4. Zero-process Sidecar rename (does not cold-spawn codex app-server) + warm manager RPC rename
    const renamedZeroProc = await api.renameThread({
      workspace: repoA,
      threadId: jobA.threadId,
      jobId: jobA.jobId,
      name: "重构权限校验逻辑"
    });
    assert.equal(renamedZeroProc.ok, true);
    assert.equal(renamedZeroProc.syncedToCodex, false);
    assert.equal(renamedZeroProc.threadName, "重构权限校验逻辑");

    const afterRename = await api.getStatus({ workspace: repoA, conversationId: "conv-shared", fast: true });
    assert.equal(afterRename.jobs.find((j) => j.jobId === jobA.jobId)?.threadName, "重构权限校验逻辑");
    assert.equal(afterRename.conversationJobs.find((j) => j.jobId === jobA.jobId)?.threadName, "重构权限校验逻辑");

    // Warm CodexJobManager rename syncs via thread/name/set RPC
    const renamedWarm = await manager.renameThread({
      cwd: repoA,
      threadId: jobA.threadId,
      jobId: jobA.jobId,
      name: "权限校验重构（已同步）"
    });
    assert.equal(renamedWarm.ok, true);
    assert.equal(renamedWarm.syncedToCodex, true);

    const revJob = await manager.runReview({ cwd: repoA, mode: "standard", conversationId: "conv-shared" });
    const revRenamed = await api.renameThread({
      workspace: repoA,
      threadId: revJob.threadId,
      jobId: revJob.jobId,
      name: "首轮代码审查记录"
    });
    assert.equal(revRenamed.ok, true);
    assert.equal(revRenamed.syncedToCodex, false);
    const afterRevRename = await api.getStatus({ workspace: repoA, conversationId: "conv-shared", fast: true });
    assert.equal(afterRevRename.jobs.find((j) => j.jobId === revJob.jobId)?.threadName, "首轮代码审查记录");

    // 4b. Prove getStatus(fast) + getOptions(models_cache.json) + rename spawn ZERO codex child processes
    fs.writeFileSync(
      path.join(fakeCodexDir, "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6.2-sol",
            display_name: "GPT-6.2-Sol",
            visibility: "list",
            default_reasoning_level: "medium",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }]
          },
          { slug: "hidden-internal", visibility: "hide" }
        ]
      }),
      "utf8"
    );
    const zeroProcApi = createConsoleApi({
      codexBin: "/nonexistent/must-never-spawn-codex",
      codexConfigPath: fakeConfigPath
    });
    try {
      const fastStatus = await zeroProcApi.getStatus({ workspace: repoB, conversationId: "conv-shared", fast: true });
      assert.equal(fastStatus.serverVersion, CONSOLE_API_VERSION);
      assert.equal(fastStatus.jobs.length, 2);
      const localOpts = await zeroProcApi.getOptions({ workspace: repoB });
      assert.equal(localOpts.ok, true);
      assert.equal(localOpts.models.length, 1);
      assert.equal(localOpts.models[0].id, "gpt-6.2-sol");
    } finally {
      await zeroProcApi.close();
    }

    // 5. Workspace defaultModel / defaultEffort / defaultServiceTier persistence & inheritance
    const setDefs = api.updateConfig({
      workspace: repoA,
      defaultModel: "gpt-5.4-mini",
      defaultEffort: "high",
      defaultServiceTier: "priority"
    });
    assert.equal(setDefs.ok, true);
    assert.equal(setDefs.config.defaultModel, "gpt-5.4-mini");
    assert.equal(setDefs.config.defaultEffort, "high");
    assert.equal(setDefs.config.defaultServiceTier, "priority");

    const inheritedRun = await manager.runTask({
      cwd: repoA,
      prompt: "[ECHO_PARAMS] inherit workspace defaults"
    });
    const inheritedEcho = JSON.parse(inheritedRun.finalMessage);
    assert.equal(inheritedEcho.threadModel, "gpt-5.4-mini");
    assert.equal(inheritedEcho.turnModel, "gpt-5.4-mini");
    assert.equal(inheritedEcho.turnEffort, "high");
    assert.equal(inheritedEcho.turnServiceTier, "priority");

    // Explicit per-call override still wins over workspace defaults
    const overrideRun = await manager.runTask({
      cwd: repoA,
      prompt: "[ECHO_PARAMS] explicit override wins",
      model: "gpt-6.2-sol",
      effort: "low"
    });
    const overrideEcho = JSON.parse(overrideRun.finalMessage);
    assert.equal(overrideEcho.turnModel, "gpt-6.2-sol");
    assert.equal(overrideEcho.turnEffort, "low");
    assert.equal(overrideEcho.turnServiceTier, "priority");

    // Resetting workspace defaults restores null passthrough
    const resetDefs = api.updateConfig({
      workspace: repoA,
      defaultModel: null,
      defaultEffort: null,
      defaultServiceTier: null
    });
    assert.equal(resetDefs.ok, true);
    assert.equal(resetDefs.config.defaultModel, null);
    assert.equal(resetDefs.config.defaultEffort, null);
    assert.equal(resetDefs.config.defaultServiceTier, null);

    const afterResetRun = await manager.runTask({
      cwd: repoA,
      prompt: "[ECHO_PARAMS] back to null defaults"
    });
    const afterResetEcho = JSON.parse(afterResetRun.finalMessage);
    assert.equal(afterResetEcho.threadModel, null);
    assert.equal(afterResetEcho.turnModel, null);
    assert.equal(afterResetEcho.turnEffort, null);
    assert.equal(afterResetEcho.turnServiceTier, null);

    // 6. Sidecar HTML/JS invariants: /preload.js before /app.js, uiRevision, full-stream UI without stepper/raw-log
    const revStatus = await api.getStatus({ fast: "1" });
    assert.equal(typeof revStatus.uiRevision, "string");
    assert.ok(revStatus.uiRevision.length > 0, "getStatus must expose non-empty uiRevision");

    const uiHtml = fs.readFileSync(path.join(PLUGIN_ROOT, "sidecars", "codex-console", "public", "index.html"), "utf8");
    const preloadIdx = uiHtml.indexOf('<script src="/preload.js"></script>');
    const appMatch = uiHtml.match(/<script src="\/app\.js(?:\?[^"]*)?"><\/script>/);
    assert.ok(preloadIdx > 0, "public/index.html must include /preload.js");
    assert.ok(appMatch && appMatch.index > preloadIdx, "public/index.html must load /app.js after /preload.js");

    const uiAppJs = fs.readFileSync(path.join(PLUGIN_ROOT, "sidecars", "codex-console", "public", "app.js"), "utf8");
    const uiCss = fs.readFileSync(path.join(PLUGIN_ROOT, "sidecars", "codex-console", "public", "styles.css"), "utf8");
    const serverSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "sidecars", "codex-console", "server.mjs"), "utf8");
    assert.ok(uiAppJs.includes("__ANTIGRAVITY_SIDECAR_CONFIG__"), "app.js must read host injected config fallback");
    assert.ok(uiAppJs.includes('value="" disabled selected'), "app.js must guard project select with placeholder when unmatched");
    assert.ok(uiAppJs.includes("renderCodexStream"), "app.js must render full Codex stream output");
    assert.ok(uiAppJs.includes('details class="stream-trace-group'), "app.js must render collapsible tool-call details groups");
    assert.ok(uiAppJs.includes("summarizeTraceGroup"), "app.js must summarize folded tool-call groups");
    for (const removedToken of ["renderStepper", "loadLog", "执行步骤", "原始日志", "展开全文", "expandedTimelines", "expandedLogs", "expandedFullText"]) {
      assert.equal(uiAppJs.includes(removedToken), false, `app.js must not contain removed feature token: ${removedToken}`);
    }
    assert.equal(uiCss.includes(".stepper"), false, "styles.css must not contain removed .stepper styles");
    assert.equal(uiCss.includes("pre.raw-log"), false, "styles.css must not contain removed pre.raw-log styles");
    assert.equal(uiCss.includes(".stream-live-status"), false, "styles.css must not use rotating single-line live-status ticker");
    assert.equal(serverSrc.includes("/api/log"), false, "server.mjs must not expose removed /api/log route");

    // 7. Live streaming capture: reasoning + commentary + command + streaming answer persist chronologically from start to finish
    assert.deepEqual(inA.streamItems, [], "Single-message completed job should not duplicate finalMessage in streamItems");
    const streamStarted = await manager.startTask({
      cwd: repoA,
      prompt: "[STREAM_DEMO] stream full output",
      conversationId: "conv-shared"
    });
    let liveSnap = null;
    const streamDeadline = Date.now() + 2_000;
    while (Date.now() < streamDeadline) {
      const st = await api.getStatus({ workspace: repoA, conversationId: "conv-shared", fast: true });
      const found = st.conversationJobs.find((j) => j.jobId === streamStarted.jobId);
      if (found && Array.isArray(found.streamItems) && found.streamItems.some((it) => it.kind === "message" && it.status === "streaming")) {
        liveSnap = found;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(liveSnap, "Expected live streaming snapshot with streaming message delta before completion");
    assert.ok(liveSnap.streamItems.some((it) => it.kind === "reasoning" && it.text.includes("Checking files and tests.")));
    assert.ok(liveSnap.streamItems.some((it) => it.kind === "message" && it.phase === "commentary" && it.text.includes("Inspecting the streaming pipeline")));
    assert.ok(liveSnap.streamItems.some((it) => it.kind === "command" && it.text === "npm test" && it.exitCode === 0));
    assert.ok(liveSnap.streamItems.some((it) => it.kind === "message" && it.status === "streaming" && it.text.includes("Streaming")));

    const streamDone = await manager.waitForJobs({ jobIds: [streamStarted.jobId], cwd: repoA, waitMode: "all", timeoutMs: 5_000 });
    assert.equal(streamDone.completed[0].status, "completed");
    assert.equal(streamDone.completed[0].finalMessage, "Streaming complete!");
    const finalStatus = await api.getStatus({ workspace: repoA, conversationId: "conv-shared", fast: true });
    const doneJob = finalStatus.conversationJobs.find((j) => j.jobId === streamStarted.jobId);
    assert.ok(doneJob && Array.isArray(doneJob.streamItems));
    assert.equal(doneJob.streamItems.length, 4);
    assert.deepEqual(
      doneJob.streamItems.map((it) => [it.kind, it.phase, it.status]),
      [
        ["reasoning", null, "completed"],
        ["message", "commentary", "completed"],
        ["command", null, "completed"],
        ["message", "final_answer", "completed"]
      ]
    );
    assert.equal(doneJob.streamItems[2].text, "npm test");
    assert.equal(doneJob.streamItems[3].text, "Streaming complete!");

    // 8. Native Codex rollout JSONL hydration, subagent dedup, incremental append, scope slimming, and sinceVersion
    const nowDate = new Date();
    const rolloutDir = path.join(
      fakeCodexDir,
      "sessions",
      String(nowDate.getFullYear()),
      String(nowDate.getMonth() + 1).padStart(2, "0"),
      String(nowDate.getDate()).padStart(2, "0")
    );
    fs.mkdirSync(rolloutDir, { recursive: true });
    const rolloutFile = path.join(rolloutDir, `rollout-2026-12-11T10-00-00-${jobA.threadId}.jsonl`);
    fs.writeFileSync(
      rolloutFile,
      [
        JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_attribution: { turn_id: jobA.turnId } } }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: jobA.turnId,
            item: { type: "AgentMessage", id: "r_msg_1", phase: "commentary", content: [{ type: "Text", text: "Checking repo A files." }] }
          }
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: jobA.turnId,
            item: { type: "SubAgentActivity", id: "call_sub_1", kind: "started", agent_thread_id: "sub-thr-1", agent_path: "/root/explorer_alpha" }
          }
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: jobA.turnId,
            item: { type: "CommandExecution", id: "r_cmd_1", command: ["/bin/zsh", "-lc", "git status --short"], exit_code: 0, status: "completed" }
          }
        })
      ].join("\n") + "\n",
      "utf8"
    );
    const expandedStatus = await api.getStatus({ workspace: repoA, conversationId: "conv-shared", expand: jobA.jobId, fast: true });
    const hydratedJobA = expandedStatus.conversationJobs.find((j) => j.jobId === jobA.jobId);
    assert.equal(hydratedJobA.streamItems.length, 3);
    assert.equal(hydratedJobA.streamItems[0].text, "Checking repo A files.");
    assert.equal(hydratedJobA.streamItems[1].kind, "subagent");
    assert.equal(hydratedJobA.streamItems[1].text, "explorer_alpha");
    assert.equal(hydratedJobA.streamItems[2].kind, "command");
    assert.equal(hydratedJobA.streamItems[2].text, "git status --short");

    // Incremental rollout append: completing the same subagent deduplicates in-place + Chinese UTF-8 message appends cleanly
    fs.appendFileSync(
      rolloutFile,
      [
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: jobA.turnId,
            item: { type: "SubAgentActivity", id: "subagent-completed-1", kind: "completed", agent_thread_id: "sub-thr-1", agent_path: "/root/explorer_alpha" }
          }
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: jobA.turnId,
            item: { type: "AgentMessage", id: "r_msg_2", phase: "final_answer", content: [{ type: "Text", text: "增量读取验证完成 ✅" }] }
          }
        })
      ].join("\n") + "\n",
      "utf8"
    );
    // Also append a truncated in-flight line fragment that must not corrupt incremental parsing
    fs.appendFileSync(rolloutFile, '{"type":"event_msg","payload":{"type":"item_comp', "utf8");

    const expandedAfterAppend = await api.getStatus({ workspace: repoA, conversationId: "conv-shared", expand: jobA.jobId, fast: true });
    const hydratedAfterAppend = expandedAfterAppend.conversationJobs.find((j) => j.jobId === jobA.jobId);
    assert.equal(hydratedAfterAppend.streamItems.length, 4, "Subagent started+completed should merge into 1 row");
    assert.equal(hydratedAfterAppend.streamItems.filter((it) => it.kind === "subagent").length, 1);
    assert.equal(hydratedAfterAppend.streamItems[1].status, "completed");
    assert.equal(hydratedAfterAppend.streamItems[3].text, "增量读取验证完成 ✅");
    assert.notEqual(expandedAfterAppend.statusVersion, expandedStatus.statusVersion, "Rollout append must invalidate statusVersion");

    // 9. Scoped lean payloads + sinceVersion short-circuiting
    const sessionSlim = await api.getStatus({ workspace: repoA, conversationId: "conv-shared", scope: "session", fast: true });
    assert.deepEqual(sessionSlim.jobs, [], "scope=session should omit duplicate workspace jobs list");
    assert.ok(sessionSlim.conversationJobs.length >= 2);
    assert.equal(typeof sessionSlim.statusVersion, "string");
    const slimJobA = sessionSlim.conversationJobs.find((j) => j.jobId === jobA.jobId);
    assert.deepEqual(slimJobA.streamItems, [], "Collapsed job in scope mode omits streamItems");
    assert.equal(slimJobA.detailOmitted, true, "Collapsed job in scope mode marks detailOmitted");
    assert.equal("recentEvents" in slimJobA && slimJobA.recentEvents !== undefined, false, "Completed job omits recentEvents");

    const sessionUnchanged = await api.getStatus({
      workspace: repoA,
      conversationId: "conv-shared",
      scope: "session",
      fast: true,
      sinceVersion: sessionSlim.statusVersion
    });
    assert.deepEqual(sessionUnchanged, {
      unchanged: true,
      statusVersion: sessionSlim.statusVersion,
      uiRevision: sessionSlim.uiRevision
    });

    const sessionForced = await api.getStatus({
      workspace: repoA,
      conversationId: "conv-shared",
      scope: "session",
      fast: true,
      refresh: true,
      sinceVersion: sessionSlim.statusVersion
    });
    assert.equal(sessionForced.unchanged, undefined, "refresh=true must bypass sinceVersion short-circuit");
    assert.ok(sessionForced.conversationJobs.length >= 2);

    const sessionExpanded = await api.getStatus({
      workspace: repoA,
      conversationId: "conv-shared",
      scope: "session",
      expand: jobA.jobId,
      fast: true,
      sinceVersion: sessionSlim.statusVersion
    });
    assert.equal(sessionExpanded.unchanged, undefined, "Changing expand must invalidate statusVersion");
    const expandedSlimA = sessionExpanded.conversationJobs.find((j) => j.jobId === jobA.jobId);
    assert.equal(expandedSlimA.detailOmitted, undefined);
    assert.equal(expandedSlimA.streamItems.length, 4);

    const projectSlim = await api.getStatus({ workspace: repoA, conversationId: "conv-shared", scope: "project", fast: true });
    assert.deepEqual(projectSlim.conversationJobs, [], "scope=project should omit conversationJobs");
    assert.ok(projectSlim.jobs.length >= 2);
    assert.equal(projectSlim.conversationActiveCount, 0);

    // 10. Live turn-capture subagent lifecycle: spawn_agent & item/completed(kind=started) stay running, dedup in-place, preserve friendly label
    const cap = createTurnCaptureState("thr-main");
    applyTurnNotification(cap, {
      method: "item/completed",
      params: { threadId: "thr-main", item: { type: "collabAgentToolCall", id: "c1", tool: "spawn_agent", status: "completed", receiverThreadIds: ["sub-1"] } }
    });
    assert.equal(cap.streamItems.length, 1);
    assert.equal(cap.streamItems[0].status, "running", "spawn_agent completion must not mark subagent completed");

    applyTurnNotification(cap, {
      method: "item/completed",
      params: { threadId: "thr-main", item: { type: "subAgentActivity", id: "sa1", kind: "started", agentThreadId: "sub-1", agentPath: "/root/auditor" } }
    });
    assert.equal(cap.streamItems.length, 1, "subAgentActivity merges into sub:sub-1 in place");
    assert.equal(cap.streamItems[0].text, "auditor");
    assert.equal(cap.streamItems[0].status, "running", "subAgentActivity kind=started delivered via item/completed must remain running");

    applyTurnNotification(cap, {
      method: "item/completed",
      params: { threadId: "thr-main", item: { type: "subAgentActivity", id: "sa2", kind: "completed", agentThreadId: "sub-1", agentPath: "/root/auditor" } }
    });
    assert.equal(cap.streamItems.length, 1);
    assert.equal(cap.streamItems[0].status, "completed");

    applyTurnNotification(cap, {
      method: "item/completed",
      params: { threadId: "thr-main", item: { type: "collabAgentToolCall", id: "c2", tool: "wait", status: "completed", receiverThreadIds: ["sub-1"] } }
    });
    assert.equal(cap.streamItems.length, 1);
    assert.equal(cap.streamItems[0].text, "auditor", "wait collabAgentToolCall must preserve friendly agent label");

    // 11. Native Codex thread_history_1.sqlite fallback for archived threads (no rollout file) + zero streamItems duplication in state.json
    let DatabaseSync = null;
    try {
      DatabaseSync = createRequire(import.meta.url)("node:sqlite")?.DatabaseSync ?? null;
    } catch {
      DatabaseSync = null;
    }
    if (DatabaseSync) {
      const histDbPath = path.join(fakeCodexDir, "thread_history_1.sqlite");
      const hdb = new DatabaseSync(histDbPath);
      hdb.exec(`
        CREATE TABLE thread_turns (
          thread_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          rollout_ordinal INTEGER NOT NULL,
          PRIMARY KEY (thread_id, turn_id)
        );
        CREATE TABLE thread_items (
          thread_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          rollout_ordinal INTEGER NOT NULL,
          item_type TEXT NOT NULL,
          item_json TEXT NOT NULL,
          PRIMARY KEY (thread_id, turn_id, item_id)
        );
      `);
      hdb.prepare("INSERT INTO thread_turns (thread_id, turn_id, rollout_ordinal) VALUES (?, ?, ?)").run(revJob.threadId, revJob.turnId || "t-archived", 1);
      const insItem = hdb.prepare(
        "INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, item_type, item_json) VALUES (?, ?, ?, ?, ?, ?)"
      );
      insItem.run(
        revJob.threadId,
        revJob.turnId || "t-archived",
        "m1",
        1,
        "agentMessage",
        JSON.stringify({ type: "agentMessage", id: "m1", phase: "commentary", text: "从 Codex 原生 SQLite 历史直接读取。" })
      );
      insItem.run(
        revJob.threadId,
        revJob.turnId || "t-archived",
        "c1",
        2,
        "commandExecution",
        JSON.stringify({ type: "commandExecution", id: "c1", command: "/bin/zsh -lc 'npm test'", exitCode: 0, status: "completed" })
      );
      hdb.close();

      const archivedStatus = await api.getStatus({ workspace: repoA, conversationId: "conv-shared", scope: "session", expand: revJob.jobId, fast: true });
      const hydratedRev = archivedStatus.conversationJobs.find((j) => j.jobId === revJob.jobId);
      assert.equal(hydratedRev.streamItems.length, 2, "Archived thread without rollout JSONL should hydrate directly from thread_history_1.sqlite");
      assert.equal(hydratedRev.streamItems[0].text, "从 Codex 原生 SQLite 历史直接读取。");
      assert.equal(hydratedRev.streamItems[1].kind, "command");
      assert.equal(hydratedRev.streamItems[1].text, "npm test");

      // Also verify completed job with existing native Codex rollout does NOT duplicate streamItems into plugin state.json
      const nativeJob = await manager.startTask({ cwd: repoA, prompt: "[STREAM_DEMO] native rollout present", conversationId: "conv-shared" });
      fs.writeFileSync(
        path.join(rolloutDir, `rollout-2026-12-11T11-00-00-${nativeJob.threadId}.jsonl`),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: nativeJob.turnId || "t-native",
            item: { type: "AgentMessage", id: "nm1", phase: "commentary", content: [{ type: "Text", text: "Native rollout stream" }] }
          }
        }) + "\n",
        "utf8"
      );
      const nativeDone = await manager.waitForJobs({ jobIds: [nativeJob.jobId], cwd: repoA, waitMode: "all", timeoutMs: 5_000 });
      assert.equal(nativeDone.completed[0].status, "completed");
      const persistedNative = loadState(repoA).jobs.find((j) => j.jobId === nativeJob.jobId);
      assert.deepEqual(persistedNative.streamItems, [], "Completed job with native Codex rollout must not duplicate streamItems into state.json");
    }
  } finally {
    await api.close();
    await manager.close();
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
    envData.restore();
  }
});

test("Console Markdown renderer: web/file links, LaTeX MathML (inline & multi-line display), tables, fences, and XSS safety", () => {
  const appSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "sidecars", "codex-console", "public", "app.js"), "utf8");
  const sandbox = { globalThis: {} };
  vm.runInNewContext(appSrc, sandbox);
  const { renderMarkdown, renderInlineMarkdown, renderLatexToMathML } = sandbox.globalThis.CodexMarkdown;

  // 1. Web links, bare URLs, local file links (absolute, file://, line anchors), and code-in-link (no nested <button>)
  const linksHtml = renderInlineMarkdown(
    '参考 [IBM 官方仓库](https://github.com/IBM/flow-bench)、[tasks.py L15–49](https://github.com/org/repo/blob/main/tasks.py#L15-L49)、[`sop-blueprint.ts`](/Users/dev/sop-blueprint.ts#L123)、[文档 01](file:///Users/dev/01%20design.md#L129) 与 https://arxiv.org/abs/2506.07982。'
  );
  assert.match(linksHtml, /<a class="md-link" href="https:\/\/github\.com\/IBM\/flow-bench" target="_blank" rel="noopener noreferrer"/);
  assert.match(linksHtml, /<a class="md-link" href="https:\/\/github\.com\/org\/repo\/blob\/main\/tasks\.py#L15-L49"[^>]*><span>tasks\.py L15–49<\/span>/);
  assert.match(linksHtml, /<button type="button" class="md-file-link" data-copy="\/Users\/dev\/sop-blueprint\.ts#L123"[^>]*>.*<span><code class="md-inline-code">sop-blueprint\.ts<\/code><\/span><\/button>/);
  assert.match(linksHtml, /<button type="button" class="md-file-link" data-copy="\/Users\/dev\/01 design\.md#L129"/);
  assert.match(linksHtml, /<a class="md-link" href="https:\/\/arxiv\.org\/abs\/2506\.07982"/);
  assert.equal(linksHtml.includes("](https://"), false, "Markdown web links must not leak raw syntax");
  assert.equal(linksHtml.includes("](/Users/"), false, "Markdown local file links must not leak raw syntax");
  // Ensure no nested interactive <button> inside <a> or <button>
  const anchors = linksHtml.match(/<a\b[^>]*>(?:(?!<\/a>)[\s\S])*?<\/a>/g) || [];
  for (const a of anchors) assert.equal(a.includes("<button"), false, "<a> must never wrap a <button>");

  // 2. LaTeX math: \(...\), multi-line \[...\], $$...$$, $...$, and link containing inline math
  const mathMd = [
    "集合 \\(D_{\\text{hidden}}\\) 与指标 \\(s_{ij}\\)，以及链接 [指标 \\(QP\\)](/Users/dev/metrics.md)：",
    "",
    "\\[",
    "QP=\\frac{\\sum_{q\\in Q}\\mathbb{1}[\\mathrm{valid}(q)]}{|Q|}",
    "\\]",
    "",
    "\\[",
    "RA=\\frac{|R_{\\text{effective}}\\cap C|}",
    "{|R_{\\text{effective}}|}",
    "\\]",
    "",
    "$$",
    "pass^3=\\frac{1}{N}\\sum_{i=1}^{N}\\prod_{j=1}^{3}s_{ij}",
    "$$",
    "",
    "价格 $100 与 $200 不应误判为公式，环境变量 $HOME 也不应误判，行内公式 $\\alpha + \\beta = \\gamma$ 应正确渲染。"
  ].join("\n");
  const mathHtml = renderMarkdown(mathMd);
  assert.equal((mathHtml.match(/<div class="md-math-block">/g) || []).length, 3);
  assert.match(mathHtml, /<mfrac>/);
  assert.match(mathHtml, /<munderover><mo largeop="true" movablelimits="true">∑<\/mo>/);
  assert.match(mathHtml, /<munderover><mo largeop="true" movablelimits="true">∏<\/mo>/);
  assert.match(mathHtml, /𝟙/);
  assert.match(mathHtml, /<mi mathvariant="normal">valid<\/mi>/);
  assert.match(mathHtml, /<mtext>effective<\/mtext>/);
  assert.match(mathHtml, /<mtext>hidden<\/mtext>/);
  assert.match(mathHtml, /<mi>α<\/mi><mo>\+<\/mo><mi>β<\/mi><mo>=<\/mo><mi>γ<\/mi>/);
  assert.match(mathHtml, /价格 \$100 与 \$200 不应误判为公式，环境变量 \$HOME 也不应误判/);
  assert.match(mathHtml, /<button type="button" class="md-file-link" data-copy="\/Users\/dev\/metrics\.md"[^>]*>.*<span class="md-math-inline"><math/);

  // 3. Matrix/cases/sqrt/left-right environments
  const casesMl = renderLatexToMathML("f(x)=\\begin{cases} \\sqrt[3]{x} & x \\ge 0 \\\\ -x & x < 0 \\end{cases}", { display: true });
  assert.match(casesMl, /<mtable>.*<mroot>.*<mo>≥<\/mo>.*<\/mtable>/);

  // 4. Table with inline code pipes, math pipes, and code fence isolation
  const tableAndFence = renderMarkdown([
    "| 字段 | 类型 | 指标 |",
    "|---|---|---|",
    "| `status` | `string | null` | \\(|D \\cap A|\\) |",
    "",
    "```latex",
    "[raw](https://example.com) \\(not_rendered\\)",
    "```"
  ].join("\n"));
  assert.match(tableAndFence, /<td><code class="md-inline-code">string \| null<\/code><\/td>/);
  assert.match(tableAndFence, /<td><span class="md-math-inline"><math[^>]*>.*∩.*<\/math><\/span><\/td>/);
  assert.match(tableAndFence, /<pre>\[raw\]\(https:\/\/example\.com\) \\\(not_rendered\\\)<\/pre>/);

  // 5. XSS safety: javascript:/data: links fail closed and HTML in prose/math is escaped
  const xssHtml = renderMarkdown('[click](javascript:alert(1)) [data](data:text/html,<script>alert(1)</script>) <img src=x onerror=alert(1)> \\(\\text{<script>x</script>}\\)');
  assert.equal(xssHtml.includes("javascript:"), false);
  assert.equal(xssHtml.includes("data:text/html"), false);
  assert.equal(xssHtml.includes("<img"), false);
  assert.equal(xssHtml.includes("<script>"), false);
});

test("Resource governance: on-demand pool reaper, maxClients idle eviction, bounded readLogTail, and orphan log pruning", async () => {
  const repo1 = createTempGitRepo("codex-res-1-", { name: "a.js", content: "export const a = 1;\n" });
  const repo2 = createTempGitRepo("codex-res-2-", { name: "b.js", content: "export const b = 2;\n" });
  const envData = withTempPluginData("codex-res-data-");

  const pool = new WorkspaceAppServerPool({ codexBin: FAKE_CODEX, idleTtlMs: 60_000, maxClients: 1 });
  try {
    // 1. Reaper timer stays null while pool is empty (zero idle wakeups)
    assert.equal(pool.reaperTimer, null);

    const c1 = await pool.getClient(repo1);
    assert.ok(pool.reaperTimer, "Reaper starts once a client enters the pool");
    assert.equal(pool.clients.size, 1);

    // 2. Connecting repo2 with maxClients=1 immediately evicts idle repo1 client
    const c2 = await pool.getClient(repo2);
    assert.equal(pool.clients.size, 1);
    assert.equal(c1.closed, true, "Idle client beyond maxClients must be closed immediately");
    assert.equal(c2.closed, false);

    // Reaping closes idle client and stops reaperTimer
    c2.lastActivityAt = Date.now() - 120_000;
    pool.reapIdleClients();
    assert.equal(pool.clients.size, 0);
    assert.equal(pool.reaperTimer, null, "Reaper stops when pool empties");

    // 3. Bounded readLogTail on a >64KB file returns exact final lines without partial leading line
    const bigLog = getJobLogPath(repo1, "job-big-log");
    fs.mkdirSync(path.dirname(bigLog), { recursive: true });
    const bigLines = [];
    for (let i = 1; i <= 1500; i += 1) {
      bigLines.push(`[2026-12-14T00:00:00.000Z] line-${String(i).padStart(4, "0")} ${"x".repeat(60)}`);
    }
    fs.writeFileSync(bigLog, bigLines.join("\n") + "\n", "utf8");
    const tail = readLogTail(bigLog, 5);
    assert.equal(tail.length, 5);
    assert.ok(tail[0].includes("line-1496"));
    assert.ok(tail[4].includes("line-1500"));

    // 4. Orphan .log files in jobsDir are automatically cleaned up during upsertJob/pruneJobs
    const orphanLog = path.join(resolveJobsDir(repo1), "orphan-stale.log");
    fs.writeFileSync(orphanLog, "stale\n", "utf8");
    assert.equal(fs.existsSync(orphanLog), true);
    upsertJob(repo1, {
      jobId: "job-big-log",
      kind: "task",
      status: "completed",
      workspaceRoot: repo1,
      logPath: bigLog,
      startedAt: new Date().toISOString()
    });
    assert.equal(fs.existsSync(bigLog), true, "Active/kept job log must be preserved");
    assert.equal(fs.existsSync(orphanLog), false, "Orphan log file must be pruned");
  } finally {
    await pool.closeAll();
    fs.rmSync(repo1, { recursive: true, force: true });
    fs.rmSync(repo2, { recursive: true, force: true });
    envData.restore();
  }
});
