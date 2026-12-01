import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runCommand } from "../scripts/lib/process.mjs";
import { setConfig, upsertJob } from "../scripts/lib/state-store.mjs";
import { parseStopReviewOutput } from "../scripts/stop-review-gate-hook.mjs";
import { createTempGitRepo, getDeadPid, withTempPluginData } from "./test-helpers.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TEST_DIR, "..");
const SESSION_START_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-start-hook.mjs");
const STOP_HOOK = path.join(PLUGIN_ROOT, "scripts", "stop-review-gate-hook.mjs");
const FAKE_CODEX = path.join(TEST_DIR, "fake-codex.mjs");

function runHook(scriptPath, payload, env) {
  const res = runCommand(process.execPath, [scriptPath], {
    cwd: PLUGIN_ROOT,
    env,
    input: JSON.stringify(payload)
  });
  assert.equal(res.status, 0, `Hook failed: ${res.stderr}`);
  return JSON.parse(res.stdout.trim() || "{}");
}

test("parseStopReviewOutput direct import verifies isMainModule guard and edge cases", () => {
  assert.deepEqual(parseStopReviewOutput("ALLOW: Everything looks good."), {
    ok: true,
    reason: "Everything looks good."
  });
  assert.deepEqual(parseStopReviewOutput("BLOCK: Missing error handling.\nDetails on line 2."), {
    ok: false,
    reason: "Missing error handling."
  });
  assert.deepEqual(parseStopReviewOutput("BLOCK:"), {
    ok: false,
    reason: "BLOCK:"
  });
  assert.deepEqual(parseStopReviewOutput("   \n  "), {
    ok: false,
    reason: "Stop-time Codex review returned no output."
  });
  assert.deepEqual(parseStopReviewOutput("MAYBE: unclear"), {
    ok: false,
    reason: "Unexpected stop-time review output: MAYBE: unclear"
  });
});

test("SessionStart injects non-empty metadata, active stop-gate warning, and omits empty fields", () => {
  const repo = createTempGitRepo("codex-agy-hooks-", { name: "main.js", content: "export const v = 1;\n" });
  const envData = withTempPluginData("codex-agy-hookdata-");

  try {
    // 1. Empty conversationId and transcriptPath with gate off -> returns {} and never emits "=unknown"
    const emptyOut = runHook(
      SESSION_START_HOOK,
      {
        conversationId: "",
        transcriptPath: "   ",
        cwd: repo,
        hookEventName: "SessionStart"
      },
      { ...process.env, PLUGIN_DATA: envData.pluginData }
    );
    assert.deepEqual(emptyOut, {});

    // 2. Only conversationId provided -> omits transcriptPath
    const onlyConv = runHook(
      SESSION_START_HOOK,
      {
        conversationId: "conv-only",
        cwd: repo,
        hookEventName: "SessionStart"
      },
      { ...process.env, PLUGIN_DATA: envData.pluginData }
    );
    const onlyConvMsg = onlyConv.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(onlyConvMsg, /conversationId=conv-only/);
    assert.doesNotMatch(onlyConvMsg, /transcriptPath=/);
    assert.doesNotMatch(onlyConvMsg, /unknown/);

    // 3. Only transcriptPath provided -> omits conversationId
    const onlyTranscript = runHook(
      SESSION_START_HOOK,
      {
        transcriptPath: "/tmp/transcript.jsonl",
        cwd: repo,
        hookEventName: "SessionStart"
      },
      { ...process.env, PLUGIN_DATA: envData.pluginData }
    );
    const onlyTranscriptMsg = onlyTranscript.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(onlyTranscriptMsg, /transcriptPath=\/tmp\/transcript\.jsonl/);
    assert.doesNotMatch(onlyTranscriptMsg, /conversationId=/);

    // 4. Both provided + stopReviewGate enabled -> injects full line + warning
    setConfig(repo, { stopReviewGate: true });
    const out = runHook(
      SESSION_START_HOOK,
      {
        conversationId: "conv-abc",
        transcriptPath: "/Users/test/.gemini/antigravity/brain/conv-abc/transcript.jsonl",
        cwd: repo,
        hookEventName: "SessionStart"
      },
      { ...process.env, PLUGIN_DATA: envData.pluginData }
    );

    const msg = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(msg, /conversationId=conv-abc/);
    assert.match(msg, /transcriptPath=\/Users\/test\/\.gemini\/antigravity\/brain\/conv-abc\/transcript\.jsonl/);
    assert.match(msg, /Stop-time Codex review gate is enabled/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    envData.restore();
  }
});

test("Stop hook respects terminationReason, conversation isolation, content-hash dedup, and BLOCK/ALLOW", () => {
  const repo = createTempGitRepo("codex-agy-hooks-", { name: "main.js", content: "export const v = 1;\n" });
  const envData = withTempPluginData("codex-agy-hookdata-");

  const baseEnv = {
    ...process.env,
    PLUGIN_DATA: envData.pluginData,
    CODEX_BIN: FAKE_CODEX
  };

  try {
    // Dirty working tree
    fs.writeFileSync(path.join(repo, "main.js"), "export const v = 2;\n", "utf8");
    setConfig(repo, { stopReviewGate: true, blockStopWhileJobsRunning: true });

    // 1. Abnormal termination -> immediate allow
    const canceled = runHook(
      STOP_HOOK,
      { cwd: repo, conversationId: "conv-1", terminationReason: "USER_CANCELED", continuationActive: false },
      { ...baseEnv, FAKE_CODEX_STOP_VERDICT: "BLOCK" }
    );
    assert.deepEqual(canceled, {});

    // 2. Running job in conv-OTHER must NOT block conv-1 (strict conversation isolation)
    upsertJob(repo, {
      jobId: "task-other",
      kind: "task",
      status: "running",
      ownerPid: process.pid,
      conversationId: "conv-OTHER",
      workspaceRoot: repo
    });
    const isolated = runHook(
      STOP_HOOK,
      { cwd: repo, conversationId: "conv-1", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      { ...baseEnv, FAKE_CODEX_STOP_VERDICT: "ALLOW" }
    );
    assert.deepEqual(isolated, {});

    // 3. BLOCK verdict stops termination and records diff hash
    const blocked = runHook(
      STOP_HOOK,
      { cwd: repo, conversationId: "conv-2", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      { ...baseEnv, FAKE_CODEX_STOP_VERDICT: "BLOCK" }
    );
    assert.equal(blocked.decision, "continue");
    assert.match(blocked.reason, /Missing null check/);

    // 4. continuationActive=true with UNCHANGED diff -> deduplicated, allows stop (prevents infinite loop)
    const deduped = runHook(
      STOP_HOOK,
      { cwd: repo, conversationId: "conv-2", terminationReason: "NO_TOOL_CALL", continuationActive: true },
      { ...baseEnv, FAKE_CODEX_STOP_VERDICT: "BLOCK" }
    );
    assert.deepEqual(deduped, {});

    // 5. Edit SAME file again -> content hash changes, so continuationActive=true DOES re-review!
    fs.writeFileSync(path.join(repo, "main.js"), "export const v = 3;\n", "utf8");
    const reReviewed = runHook(
      STOP_HOOK,
      { cwd: repo, conversationId: "conv-2", terminationReason: "NO_TOOL_CALL", continuationActive: true },
      { ...baseEnv, FAKE_CODEX_STOP_VERDICT: "BLOCK" }
    );
    assert.equal(reReviewed.decision, "continue");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    envData.restore();
  }
});

test("Stop hook covers default disabled gate, clean/non-git skip, blockStopWhileJobsRunning live vs dead PID, and strictStopGate", () => {
  const repo = createTempGitRepo("codex-agy-hooks-extra-", { name: "main.js", content: "export const v = 1;\n" });
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-agy-nongit-"));
  const envData = withTempPluginData("codex-agy-hookdata-extra-");

  const baseEnv = {
    ...process.env,
    PLUGIN_DATA: envData.pluginData,
    CODEX_BIN: FAKE_CODEX
  };

  try {
    // 1. Default stopReviewGate is false -> dirty tree allows stop immediately
    fs.writeFileSync(path.join(repo, "main.js"), "export const v = 2;\n", "utf8");
    const defaultOff = runHook(
      STOP_HOOK,
      { cwd: repo, conversationId: "conv-default", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      { ...baseEnv, FAKE_CODEX_STOP_VERDICT: "BLOCK" }
    );
    assert.deepEqual(defaultOff, {});

    // 2. blockStopWhileJobsRunning: true blocks live same-conversation job, ignores dead-PID stale job
    setConfig(repo, { stopReviewGate: false, blockStopWhileJobsRunning: true });
    const deadPid = getDeadPid();
    upsertJob(repo, {
      jobId: "task-stale-dead",
      kind: "task",
      status: "running",
      ownerPid: deadPid,
      conversationId: "conv-jobs",
      workspaceRoot: repo
    });
    const staleIgnored = runHook(
      STOP_HOOK,
      { cwd: repo, conversationId: "conv-jobs", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      baseEnv
    );
    assert.deepEqual(staleIgnored, {});

    upsertJob(repo, {
      jobId: "task-live-active",
      kind: "task",
      status: "running",
      ownerPid: process.pid,
      conversationId: "conv-jobs",
      workspaceRoot: repo
    });
    const liveBlocked = runHook(
      STOP_HOOK,
      { cwd: repo, conversationId: "conv-jobs", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      baseEnv
    );
    assert.equal(liveBlocked.decision, "continue");
    assert.match(liveBlocked.reason, /task-live-active/);
    assert.match(liveBlocked.reason, /still active/);

    // 3. Clean-tree skip when stopReviewGate: true
    fs.writeFileSync(path.join(repo, "main.js"), "export const v = 1;\n", "utf8");
    setConfig(repo, { stopReviewGate: true, blockStopWhileJobsRunning: false });
    const cleanSkip = runHook(
      STOP_HOOK,
      { cwd: repo, conversationId: "conv-clean", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      { ...baseEnv, FAKE_CODEX_STOP_VERDICT: "BLOCK" }
    );
    assert.deepEqual(cleanSkip, {});

    // 4. Non-git directory skip even when stopReviewGate: true
    setConfig(nonGitDir, { stopReviewGate: true, strictStopGate: true });
    const nonGitSkip = runHook(
      STOP_HOOK,
      { cwd: nonGitDir, conversationId: "conv-nongit", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      { ...baseEnv, FAKE_CODEX_STOP_VERDICT: "BLOCK" }
    );
    assert.deepEqual(nonGitSkip, {});

    // 5. strictStopGate: false vs true when Codex binary is unavailable or turn fails
    fs.writeFileSync(path.join(repo, "main.js"), "export const v = 99;\n", "utf8");

    setConfig(repo, { stopReviewGate: true, strictStopGate: false });
    const failOpenMissingBin = runHook(
      STOP_HOOK,
      { cwd: repo, conversationId: "conv-strict", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      { ...baseEnv, CODEX_BIN: "/nonexistent/codex-missing-bin" }
    );
    assert.deepEqual(failOpenMissingBin, {});

    const failOpenTurnErr = runHook(
      STOP_HOOK,
      { cwd: repo, conversationId: "conv-strict", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      { ...baseEnv, FAKE_CODEX_STOP_FAIL: "1" }
    );
    assert.deepEqual(failOpenTurnErr, {});

    setConfig(repo, { stopReviewGate: true, strictStopGate: true });
    const failClosedMissingBin = runHook(
      STOP_HOOK,
      { cwd: repo, conversationId: "conv-strict", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      { ...baseEnv, CODEX_BIN: "/nonexistent/codex-missing-bin" }
    );
    assert.equal(failClosedMissingBin.decision, "continue");
    assert.match(failClosedMissingBin.reason, /Stop-time|stop-time review gate failed/i);

    const failClosedTurnErr = runHook(
      STOP_HOOK,
      { cwd: repo, conversationId: "conv-strict", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      { ...baseEnv, FAKE_CODEX_STOP_FAIL: "1" }
    );
    assert.equal(failClosedTurnErr.decision, "continue");
    assert.match(failClosedTurnErr.reason, /strict mode/i);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(nonGitDir, { recursive: true, force: true });
    envData.restore();
  }
});
