#!/usr/bin/env node

import process from "node:process";

import { readHookInput, writeHookOutput } from "./lib/hooks.mjs";
import { getConfig } from "./lib/state-store.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

function main() {
  const input = readHookInput();
  const conversationId = String(input.conversationId ?? "").trim();
  const transcriptPath = String(input.transcriptPath ?? "").trim();
  const cwd = input.cwd || input.workspacePaths?.[0] || process.cwd();

  const lines = [];
  const metaParts = [];
  if (conversationId) {
    metaParts.push(`conversationId=${conversationId}`);
  }
  if (transcriptPath) {
    metaParts.push(`transcriptPath=${transcriptPath}`);
  }
  if (metaParts.length > 0) {
    lines.push(`[codex-bridge] ${metaParts.join(" ")}`);
  }

  try {
    const workspaceRoot = resolveWorkspaceRoot(cwd);
    const config = getConfig(workspaceRoot);
    if (config.stopReviewGate) {
      lines.push(
        "[codex-bridge] Stop-time Codex review gate is enabled for this workspace. Use /codex setup to disable it if not needed."
      );
    }
  } catch {
    // Non-fatal: workspace may not exist yet.
  }

  if (lines.length === 0) {
    writeHookOutput({});
    return;
  }

  writeHookOutput({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: lines.join("\n")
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
