#!/usr/bin/env node

import process from "node:process";

import { readHookInput, writeHookOutput } from "./lib/hooks.mjs";
import { isMainModule } from "./lib/process.mjs";

const SERVER_NAME = "codex-bridge_runtime";
const EAGER_PREFIX = `mcp_${SERVER_NAME}_`;

// Tools that stamp/bind session ownership (always enforce authoritative host conversationId).
const OWNERSHIP_TOOLS = new Set([
  "codex_run",
  "codex_task_start",
  "codex_review",
  "codex_thread_fork",
  "codex_transfer"
]);

function resolveCodexToolCall(toolCall) {
  const name = String(toolCall?.name ?? "");
  const args = toolCall?.args && typeof toolCall.args === "object" && !Array.isArray(toolCall.args)
    ? toolCall.args
    : {};

  if (name.startsWith(EAGER_PREFIX)) {
    return {
      toolName: name.slice(EAGER_PREFIX.length),
      toolArgs: args,
      isLazy: false
    };
  }

  if (name === "call_mcp_tool" && args.ServerName === SERVER_NAME && typeof args.ToolName === "string") {
    const inner = args.Arguments && typeof args.Arguments === "object" && !Array.isArray(args.Arguments)
      ? args.Arguments
      : {};
    return {
      toolName: args.ToolName,
      toolArgs: inner,
      isLazy: true
    };
  }

  return null;
}

export function computePreToolUseDecision(input = {}) {
  const resolved = resolveCodexToolCall(input.toolCall);
  if (!resolved) {
    return null;
  }

  const { toolName, toolArgs, isLazy } = resolved;
  const conversationId = String(input.conversationId ?? "").trim();
  const transcriptPath = String(input.transcriptPath ?? "").trim();
  const patch = {};

  if (OWNERSHIP_TOOLS.has(toolName)) {
    if (conversationId && toolArgs.conversationId !== conversationId) {
      patch.conversationId = conversationId;
    }
    if (toolName === "codex_transfer" && transcriptPath) {
      const existingTranscript = typeof toolArgs.transcriptPath === "string" ? toolArgs.transcriptPath.trim() : "";
      if (!existingTranscript) {
        patch.transcriptPath = transcriptPath;
      }
    }
  } else if (toolName === "codex_status") {
    const hasExplicitJob = typeof toolArgs.jobId === "string" && toolArgs.jobId.trim().length > 0;
    const hasExplicitConv = typeof toolArgs.conversationId === "string" && toolArgs.conversationId.trim().length > 0;
    if (conversationId && !hasExplicitJob && !hasExplicitConv) {
      patch.conversationId = conversationId;
    }
  }

  if (Object.keys(patch).length === 0) {
    return null;
  }

  return {
    decision: "allow",
    overwrite: isLazy ? { Arguments: { ...toolArgs, ...patch } } : patch
  };
}

function main() {
  const input = readHookInput();
  const decision = computePreToolUseDecision(input);
  // Emit nothing (exit 0) to abstain when not overwriting, avoiding auto-approving
  // unrelated call_mcp_tool servers or non-scoped tools under permission prompts.
  if (decision) {
    writeHookOutput(decision);
  }
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`[codex-bridge] PreToolUse hook error: ${err instanceof Error ? err.message : String(err)}\n`);
    // Fail open by abstaining (empty stdout, exit 0) rather than force-allowing.
  }
}
