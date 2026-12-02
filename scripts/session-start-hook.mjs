#!/usr/bin/env node

import process from "node:process";

import { readHookInput, writeHookOutput } from "./lib/hooks.mjs";
import { getConfig } from "./lib/state-store.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

function main() {
  const input = readHookInput();
  const cwd = input.cwd || input.workspacePaths?.[0] || "";
  if (!cwd) {
    writeHookOutput({});
    return;
  }

  let stopReviewGate = false;
  try {
    const workspaceRoot = resolveWorkspaceRoot(cwd);
    stopReviewGate = Boolean(getConfig(workspaceRoot).stopReviewGate);
  } catch {
    // Non-fatal: workspace may not exist yet.
  }

  if (!stopReviewGate) {
    writeHookOutput({});
    return;
  }

  writeHookOutput({
    injectSteps: [
      {
        systemMessage: {
          systemMessage:
            "[codex-bridge] Stop-time Codex review gate is enabled for this workspace. Use /codex setup to disable it if not needed."
        }
      }
    ]
  });
}

try {
  main();
} catch (err) {
  process.stderr.write(`[codex-bridge] SessionStart hook error: ${err instanceof Error ? err.message : String(err)}\n`);
  writeHookOutput({});
}
