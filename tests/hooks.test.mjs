import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runCommand } from "../scripts/lib/process.mjs";
import { setConfig, upsertJob } from "../scripts/lib/state-store.mjs";
import { computePreToolUseDecision } from "../scripts/pre-tool-use-hook.mjs";
import { parseStopReviewOutput } from "../scripts/stop-review-gate-hook.mjs";
import { createTempGitRepo, getDeadPid, withTempPluginData } from "./test-helpers.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TEST_DIR, "..");
const SESSION_START_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-start-hook.mjs");
const PRE_TOOL_USE_HOOK = path.join(PLUGIN_ROOT, "scripts", "pre-tool-use-hook.mjs");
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

test("SessionStart stays silent by default and only emits stop-gate warning when enabled", () => {
  const repo = createTempGitRepo("codex-agy-hooks-", { name: "main.js", content: "export const v = 1;\n" });
  const envData = withTempPluginData("codex-agy-hookdata-");

  try {
    // 1. Default (stopReviewGate disabled) with populated conversationId & transcriptPath -> returns {}
    const defaultOut = runHook(
      SESSION_START_HOOK,
      {
        conversationId: "conv-default",
        transcriptPath: "/Users/test/.gemini/antigravity/brain/conv-default/.system_generated/logs/transcript_full.jsonl",
        cwd: repo,
        hookEventName: "SessionStart"
      },
      { ...process.env, PLUGIN_DATA: envData.pluginData }
    );
    assert.deepEqual(defaultOut, {});

    // 2. No cwd/workspacePaths -> returns {}
    const noCwdOut = runHook(
      SESSION_START_HOOK,
      {
        conversationId: "conv-nocwd",
        hookEventName: "SessionStart"
      },
      { ...process.env, PLUGIN_DATA: envData.pluginData }
    );
    assert.deepEqual(noCwdOut, {});

    // 3. stopReviewGate enabled -> emits only stop-gate warning, never conversationId/transcriptPath metadata
    setConfig(repo, { stopReviewGate: true });
    const out = runHook(
      SESSION_START_HOOK,
      {
        conversationId: "conv-abc",
        transcriptPath: "/Users/test/.gemini/antigravity/brain/conv-abc/.system_generated/logs/transcript_full.jsonl",
        cwd: repo,
        hookEventName: "SessionStart"
      },
      { ...process.env, PLUGIN_DATA: envData.pluginData }
    );

    const msg = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.match(msg, /Stop-time Codex review gate is enabled/);
    assert.doesNotMatch(msg, /conversationId=/);
    assert.doesNotMatch(msg, /transcriptPath=/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    envData.restore();
  }
});

test("PreToolUse hook injects authoritative conversationId and transcriptPath across eager and lazy MCP calls", () => {
  // Direct unit call also verifies isMainModule guard on pre-tool-use-hook.mjs
  assert.equal(
    computePreToolUseDecision({
      conversationId: "conv-live",
      toolCall: { name: "run_command", args: { CommandLine: "ls" } }
    }),
    null
  );

  // 1. Eager ownership tools inject conversationId when missing
  const eagerRun = runHook(
    PRE_TOOL_USE_HOOK,
    {
      hookEventName: "PreToolUse",
      conversationId: "conv-branch-2",
      transcriptPath: "/Users/test/.gemini/antigravity/brain/conv-branch-2/.system_generated/logs/transcript_full.jsonl",
      toolCall: {
        name: "mcp_codex-bridge_runtime_codex_run",
        args: { cwd: "/repo", prompt: "fix bug" }
      }
    },
    process.env
  );
  assert.deepEqual(eagerRun, {
    decision: "allow",
    overwrite: { conversationId: "conv-branch-2" }
  });

  // 2. /btw stale-ID protection: overrides stale parent conversationId with authoritative host conversationId
  const staleOverride = computePreToolUseDecision({
    conversationId: "conv-branch-2",
    toolCall: {
      name: "mcp_codex-bridge_runtime_codex_review",
      args: { cwd: "/repo", conversationId: "conv-parent-1" }
    }
  });
  assert.deepEqual(staleOverride, {
    decision: "allow",
    overwrite: { conversationId: "conv-branch-2" }
  });

  // 3. No-op when conversationId already matches -> abstains (returns null, empty stdout)
  assert.equal(
    computePreToolUseDecision({
      conversationId: "conv-branch-2",
      toolCall: {
        name: "mcp_codex-bridge_runtime_codex_task_start",
        args: { cwd: "/repo", prompt: "build", conversationId: "conv-branch-2" }
      }
    }),
    null
  );

  // 4. Eager codex_status: injects conversationId only when neither jobId nor conversationId is explicitly passed
  assert.deepEqual(
    computePreToolUseDecision({
      conversationId: "conv-live",
      toolCall: { name: "mcp_codex-bridge_runtime_codex_status", args: { cwd: "/repo" } }
    }),
    { decision: "allow", overwrite: { conversationId: "conv-live" } }
  );
  assert.equal(
    computePreToolUseDecision({
      conversationId: "conv-live",
      toolCall: { name: "mcp_codex-bridge_runtime_codex_status", args: { cwd: "/repo", jobId: "task-123" } }
    }),
    null
  );
  assert.equal(
    computePreToolUseDecision({
      conversationId: "conv-live",
      toolCall: {
        name: "mcp_codex-bridge_runtime_codex_status",
        args: { cwd: "/repo", conversationId: "conv-other" }
      }
    }),
    null
  );

  // 5. Lazy call_mcp_tool for codex_transfer merges into Arguments preserving existing keys
  const lazyTransfer = runHook(
    PRE_TOOL_USE_HOOK,
    {
      hookEventName: "PreToolUse",
      conversationId: "conv-xfer",
      transcriptPath: "/Users/test/.gemini/antigravity/brain/conv-xfer/.system_generated/logs/transcript_full.jsonl",
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "codex-bridge_runtime",
          ToolName: "codex_transfer",
          Arguments: { cwd: "/repo", focus: "auth refactor" }
        }
      }
    },
    process.env
  );
  assert.deepEqual(lazyTransfer, {
    decision: "allow",
    overwrite: {
      Arguments: {
        cwd: "/repo",
        focus: "auth refactor",
        conversationId: "conv-xfer",
        transcriptPath: "/Users/test/.gemini/antigravity/brain/conv-xfer/.system_generated/logs/transcript_full.jsonl"
      }
    }
  });

  // 6. Lazy codex_transfer with explicit --source transcriptPath preserves explicit path while stamping conversationId
  const explicitSourceTransfer = computePreToolUseDecision({
    conversationId: "conv-current",
    transcriptPath: "/Users/test/.gemini/antigravity/brain/conv-current/.system_generated/logs/transcript_full.jsonl",
    toolCall: {
      name: "call_mcp_tool",
      args: {
        ServerName: "codex-bridge_runtime",
        ToolName: "codex_transfer",
        Arguments: {
          cwd: "/repo",
          transcriptPath: "/Users/test/.gemini/antigravity/brain/conv-other/transcript.jsonl"
        }
      }
    }
  });
  assert.deepEqual(explicitSourceTransfer, {
    decision: "allow",
    overwrite: {
      Arguments: {
        cwd: "/repo",
        transcriptPath: "/Users/test/.gemini/antigravity/brain/conv-other/transcript.jsonl",
        conversationId: "conv-current"
      }
    }
  });

  // 7. Lazy call_mcp_tool covers codex_run, codex_status, and codex_thread_fork
  assert.deepEqual(
    computePreToolUseDecision({
      conversationId: "conv-lazy",
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "codex-bridge_runtime",
          ToolName: "codex_run",
          Arguments: { cwd: "/repo", prompt: "fix bug" }
        }
      }
    }),
    {
      decision: "allow",
      overwrite: {
        Arguments: { cwd: "/repo", prompt: "fix bug", conversationId: "conv-lazy" }
      }
    }
  );
  assert.deepEqual(
    computePreToolUseDecision({
      conversationId: "conv-lazy",
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "codex-bridge_runtime",
          ToolName: "codex_status",
          Arguments: { cwd: "/repo" }
        }
      }
    }),
    {
      decision: "allow",
      overwrite: {
        Arguments: { cwd: "/repo", conversationId: "conv-lazy" }
      }
    }
  );
  assert.deepEqual(
    computePreToolUseDecision({
      conversationId: "conv-fork",
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "codex-bridge_runtime",
          ToolName: "codex_thread_fork",
          Arguments: { cwd: "/repo", threadId: "thr_1", prompt: "try option B" }
        }
      }
    }),
    {
      decision: "allow",
      overwrite: {
        Arguments: {
          cwd: "/repo",
          threadId: "thr_1",
          prompt: "try option B",
          conversationId: "conv-fork"
        }
      }
    }
  );

  // 8. Non-scoped codex tools, other MCP servers, and malformed stdin abstain (empty stdout, exit 0)
  // so the hook never auto-approves unrelated call_mcp_tool servers under permission prompts.
  assert.equal(
    computePreToolUseDecision({
      conversationId: "conv-live",
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "codex-bridge_runtime", ToolName: "codex_setup", Arguments: { cwd: "/repo" } }
      }
    }),
    null
  );
  const otherServerRaw = runCommand(process.execPath, [PRE_TOOL_USE_HOOK], {
    cwd: PLUGIN_ROOT,
    env: process.env,
    input: JSON.stringify({
      hookEventName: "PreToolUse",
      conversationId: "conv-live",
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "other_server", ToolName: "send_email", Arguments: { to: "a@b.com" } }
      }
    })
  });
  assert.equal(otherServerRaw.status, 0);
  assert.equal(otherServerRaw.stdout, "");

  const malformedRaw = runCommand(process.execPath, [PRE_TOOL_USE_HOOK], {
    cwd: PLUGIN_ROOT,
    env: process.env,
    input: "{broken json"
  });
  assert.equal(malformedRaw.status, 0);
  assert.equal(malformedRaw.stdout, "");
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
