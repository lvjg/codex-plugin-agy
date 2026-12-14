#!/usr/bin/env node

import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { readHookInput, writeHookOutput } from "./lib/hooks.mjs";
import { isMainModule } from "./lib/process.mjs";
import {
  getLastReviewedDiffHash,
  isJobActive,
  loadStateReadOnly,
  setLastReviewedDiffHash
} from "./lib/state-store.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(SCRIPT_DIR, "..");
const DEFAULT_STOP_REVIEW_TIMEOUT_MS = 90_000;

function getStopReviewTimeoutMs() {
  const raw = Number(process.env.CODEX_STOP_GATE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STOP_REVIEW_TIMEOUT_MS;
}

export function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return {
      ok: false,
      reason: "Stop-time Codex review returned no output."
    };
  }
  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) {
    return { ok: true, reason: firstLine.slice("ALLOW:".length).trim() };
  }
  if (firstLine.startsWith("BLOCK:")) {
    return {
      ok: false,
      reason: firstLine.slice("BLOCK:".length).trim() || text
    };
  }
  return {
    ok: false,
    reason: `Unexpected stop-time review output: ${firstLine}`
  };
}

async function runEphemeralStopReview(workspaceRoot, input, codexBin) {
  const [{ MuxAppServerClient }, { interpolateTemplate, loadPromptTemplate }] = await Promise.all([
    import("./lib/app-server-mux.mjs"),
    import("./lib/prompts.mjs")
  ]);
  const timeoutMs = getStopReviewTimeoutMs();
  let client = null;
  let timeoutTimer = null;

  const handleSignal = (signal) => {
    const active = client;
    client = null;
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (active) {
      active.close().catch(() => {});
    }
    process.stderr.write(`[codex-bridge] Stop review gate interrupted by ${signal}.\n`);
    process.exit(128 + (signal === "SIGINT" ? 2 : 15));
  };

  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);

  try {
    client = await MuxAppServerClient.connect(workspaceRoot, {
      codexBin
    });
    const started = await client.request("thread/start", {
      cwd: workspaceRoot,
      model: null,
      approvalPolicy: "never",
      sandbox: "read-only",
      serviceName: "antigravity_codex_bridge_stop_gate",
      ephemeral: true
    });
    const threadId = started?.thread?.id;
    if (!threadId) {
      throw new Error("codex app-server returned no thread.id for stop-gate review.");
    }

    const template = loadPromptTemplate(PLUGIN_ROOT, "stop-review-gate");
    const lastUserInput = String(input.lastUserInput ?? "").trim();
    const requestBlock = lastUserInput ? `Latest user request:\n${lastUserInput}` : "";
    const prompt = interpolateTemplate(template, {
      USER_REQUEST_BLOCK: requestBlock
    });

    const entry = client.registerCapture(threadId, {
      jobId: "stop-review-gate",
      approvalPolicy: "never"
    });

    await client.request("turn/start", {
      threadId,
      input: [{ type: "text", text: prompt, text_elements: [] }],
      model: null,
      effort: null,
      outputSchema: null
    });

    const state = await Promise.race([
      entry.capture.completion,
      new Promise((_resolve, reject) => {
        timeoutTimer = setTimeout(() => {
          timeoutTimer = null;
          reject(new Error(`Stop-gate review timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timeoutTimer.unref?.();
      })
    ]);
    if (state.error || state.finalTurn?.status === "failed") {
      throw new Error(state.error?.message ?? "Stop-gate review turn failed.");
    }
    return parseStopReviewOutput(state.lastAgentMessage);
  } finally {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
    if (client) {
      const active = client;
      client = null;
      await active.close().catch(() => {});
    }
  }
}

async function main() {
  const input = readHookInput();

  // 1. Short-circuit on any abnormal termination.
  if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") {
    writeHookOutput({});
    return;
  }

  const cwd = input.cwd || input.workspacePaths?.[0] || process.cwd();
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const wsState = loadStateReadOnly(workspaceRoot);
  const config = wsState.config;
  const conversationId = input.conversationId || null;

  // 2. Optionally keep agent alive while jobs strictly belonging to THIS conversation are running.
  if (config.blockStopWhileJobsRunning && conversationId) {
    const activeJob = wsState.jobs.find(
      (job) => job.conversationId === conversationId && isJobActive(job)
    );
    if (activeJob) {
      writeHookOutput({
        decision: "continue",
        reason: `Codex background job ${activeJob.jobId} (${activeJob.status}) for this conversation is still active. Wait for completion or cancel with /codex cancel.`
      });
      return;
    }
  }

  // 3. Opt-in gate disabled -> immediate allow (without loading git/codex-env/app-server modules).
  if (!config.stopReviewGate) {
    writeHookOutput({});
    return;
  }

  // 4. Compute working-tree content fingerprint (handles git repo check & dedup).
  const [{ computeWorkingTreeFingerprint, ensureGitRepository }, { getCodexAvailability }] = await Promise.all([
    import("./lib/git.mjs"),
    import("./lib/codex-env.mjs")
  ]);
  let diffHash = null;
  try {
    ensureGitRepository(workspaceRoot);
    diffHash = computeWorkingTreeFingerprint(workspaceRoot);
  } catch {
    writeHookOutput({});
    return;
  }

  if (!diffHash) {
    writeHookOutput({});
    return;
  }

  if (input.continuationActive && conversationId) {
    const previousHash = getLastReviewedDiffHash(workspaceRoot, conversationId);
    if (previousHash === diffHash) {
      writeHookOutput({});
      return;
    }
  }

  // 5. Verify Codex availability before blocking.
  const codexBin = process.env.CODEX_BIN?.trim() || null;
  const availability = getCodexAvailability(workspaceRoot, { codexBin });
  if (!availability.available) {
    process.stderr.write(`[codex-bridge] Stop review gate skipped: ${availability.detail}\n`);
    writeHookOutput(
      config.strictStopGate
        ? {
            decision: "continue",
            reason: `Codex stop-time review gate failed: ${availability.detail}`
          }
        : {}
    );
    return;
  }

  try {
    const verdict = await runEphemeralStopReview(workspaceRoot, input, codexBin);
    if (conversationId) {
      setLastReviewedDiffHash(workspaceRoot, conversationId, diffHash);
    }
    if (verdict.ok) {
      writeHookOutput({});
      return;
    }
    writeHookOutput({
      decision: "continue",
      reason: `Codex stop-time review found issues to address before stopping: ${verdict.reason}`
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[codex-bridge] Stop review gate error: ${detail}\n`);
    writeHookOutput(
      config.strictStopGate
        ? {
            decision: "continue",
            reason: `Codex stop-time review gate failed in strict mode: ${detail}`
          }
        : {}
    );
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[codex-bridge] Fatal stop hook error: ${err instanceof Error ? err.message : String(err)}\n`);
    writeHookOutput({});
  });
}
