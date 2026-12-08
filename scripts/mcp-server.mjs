#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { CodexJobManager } from "./lib/job-manager.mjs";
import { isMainModule } from "./lib/process.mjs";

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.2.0";
  } catch {
    return "0.2.0";
  }
}

const SERVER_INFO = {
  name: "codex-bridge_runtime",
  version: readPackageVersion()
};

const SUPPORTED_PROTOCOL_VERSION = "2025-03-26";

const EFFORT_SCHEMA = {
  type: "string",
  minLength: 1,
  description:
    "Optional reasoning effort override (e.g. 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'; inherits ~/.codex/config.toml when omitted)."
};

const SERVICE_TIER_SCHEMA = {
  type: "string",
  minLength: 1,
  description: "Optional service tier override (e.g. 'priority', 'default', 'flex'; inherits ~/.codex/config.toml when omitted)."
};

const PROJECT_SCHEMA = {
  type: "string",
  description: "Optional project name or path resolved from active workspaces, codex-bridge history, and ~/.codex/config.toml when `cwd` is omitted."
};

const IMAGES_SCHEMA = {
  type: "array",
  items: { type: "string" },
  description: "Optional local image file paths (.png/.jpg/.jpeg/.webp/.gif, <=20MB each) attached as native localImage inputs."
};

const TOOL_DEFINITIONS = [
  {
    name: "codex_review",
    description:
      "Run a read-only local Codex code review (native standard review or structured adversarial audit) against working-tree changes or a branch diff.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Absolute path inside the target Git repository (or pass `project`)." },
        project: PROJECT_SCHEMA,
        mode: { type: "string", enum: ["standard", "adversarial"], default: "standard" },
        scope: { type: "string", enum: ["auto", "working-tree", "branch"], default: "auto" },
        baseRef: { type: "string", description: "Optional base branch/ref for branch scope reviews." },
        focus: { type: "string", description: "Custom review focus text (requires mode='adversarial')." },
        model: { type: "string" },
        effort: {
          ...EFFORT_SCHEMA,
          description: "Reasoning effort override (applies to mode='adversarial'; standard review/start ignores effort)."
        },
        serviceTier: {
          ...SERVICE_TIER_SCHEMA,
          description: "Service tier override (applies to mode='adversarial')."
        },
        conversationId: { type: "string" }
      }
    }
  },
  {
    name: "codex_run",
    description:
      "Delegate a coding, debugging, or analysis task to local Codex and return the final structured outcome upon completion (persists thread for follow-up).",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        cwd: { type: "string", description: "Absolute working directory path (or pass `project`)." },
        project: PROJECT_SCHEMA,
        prompt: { type: "string", description: "Clear task instructions and verification criteria." },
        images: IMAGES_SCHEMA,
        sandbox: { type: "string", enum: ["read-only", "workspace-write"], default: "workspace-write" },
        threadId: { type: "string", description: "Resume an existing Codex thread ID." },
        resumeLast: { type: "boolean", default: false },
        model: { type: "string" },
        effort: EFFORT_SCHEMA,
        serviceTier: SERVICE_TIER_SCHEMA,
        outputSchema: { type: "object", description: "Optional JSON Schema for structured final output." },
        worktree: { type: "string", enum: ["none", "create"], default: "none" },
        ephemeral: { type: "boolean", default: false },
        conversationId: { type: "string" }
      }
    }
  },
  {
    name: "codex_task_start",
    description:
      "Start an asynchronous Codex task and immediately return jobId and threadId for concurrent orchestration, mid-flight steering, or approval handling.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        cwd: { type: "string", description: "Absolute working directory path (or pass `project`)." },
        project: PROJECT_SCHEMA,
        prompt: { type: "string" },
        images: IMAGES_SCHEMA,
        sandbox: { type: "string", enum: ["read-only", "workspace-write"], default: "workspace-write" },
        approvalPolicy: { type: "string", enum: ["never", "on-request"], default: "never" },
        threadId: { type: "string" },
        resumeLast: { type: "boolean", default: false },
        model: { type: "string" },
        effort: EFFORT_SCHEMA,
        serviceTier: SERVICE_TIER_SCHEMA,
        outputSchema: { type: "object" },
        worktree: { type: "string", enum: ["none", "create"], default: "none" },
        ephemeral: { type: "boolean", default: false },
        conversationId: { type: "string" }
      }
    }
  },
  {
    name: "codex_status",
    description:
      "List active and recent Codex jobs in a workspace, or fetch the full result, changed files, progress timeline, token usage, and optional log tail for a specific jobId.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Absolute workspace path (or pass `project`)." },
        project: PROJECT_SCHEMA,
        jobId: { type: "string", description: "When set, returns detailed results for this job." },
        conversationId: { type: "string" },
        includeCompleted: { type: "boolean", default: true },
        includeRawLogTailLines: { type: "integer", minimum: 0, maximum: 200 }
      }
    }
  },
  {
    name: "codex_wait",
    description:
      "Wait on one or more asynchronous Codex jobs with a bounded timeout (up to 120s), returning early when any/all finish or await input.",
    inputSchema: {
      type: "object",
      required: ["jobIds"],
      properties: {
        cwd: {
          type: "string",
          description: "Absolute workspace path (recommended so persisted jobs are located across restarts)."
        },
        project: PROJECT_SCHEMA,
        jobIds: { type: "array", items: { type: "string" }, minItems: 1 },
        waitMode: { type: "string", enum: ["any", "all"], default: "any" },
        timeoutMs: { type: "integer", minimum: 100, maximum: 120000, default: 60000 }
      }
    }
  },
  {
    name: "codex_steer",
    description:
      "Inject mid-flight guidance into a running Codex turn via turn/steer without restarting the thread.",
    inputSchema: {
      type: "object",
      required: ["guidance"],
      properties: {
        jobId: { type: "string" },
        threadId: { type: "string" },
        guidance: { type: "string" }
      }
    }
  },
  {
    name: "codex_interrupt",
    description:
      "Interrupt a running Codex turn via turn/interrupt and optionally remove a plugin-managed isolated git worktree.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute workspace path (recommended when cancelling or cleaning up a persisted job)."
        },
        project: PROJECT_SCHEMA,
        jobId: { type: "string" },
        threadId: { type: "string" },
        cleanupWorktree: { type: "boolean", default: false }
      }
    }
  },
  {
    name: "codex_setup",
    description:
      "Inspect local Codex CLI availability, version, authentication status, live available models, real-time rate limits, known projects, Sidecar enablement, and configure workspace stop-time review gate settings.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Optional workspace path (required when toggling stop-gate settings unless `project` is passed)." },
        project: PROJECT_SCHEMA,
        enableReviewGate: { type: "boolean" },
        disableReviewGate: { type: "boolean" },
        blockStopWhileJobsRunning: { type: "boolean" },
        strictStopGate: { type: "boolean" }
      }
    }
  },
  {
    name: "codex_respond",
    description:
      "Respond to a pending server-initiated approval or user input request on a job in awaiting_input status.",
    inputSchema: {
      type: "object",
      required: ["jobId", "requestId"],
      properties: {
        jobId: { type: "string" },
        requestId: { type: "string" },
        decision: {
          type: "string",
          description: "Approval decision value (e.g. 'accept', 'acceptForSession', 'decline', 'cancel')."
        },
        answer: {
          type: "string",
          description: "Single-question answer string for tool user-input requests."
        },
        answers: {
          type: "object",
          description: "Map of questionId to answer string(s) or { answers: string[] } for multi-question user-input requests."
        },
        result: { type: "object", description: "Raw JSON-RPC result object overriding decision/answer/answers." }
      }
    }
  },
  {
    name: "codex_thread_fork",
    description:
      "Fork an existing Codex thread into a new branch thread via thread/fork to explore an alternative approach.",
    inputSchema: {
      type: "object",
      required: ["threadId"],
      properties: {
        cwd: { type: "string", description: "Absolute workspace path (or pass `project`)." },
        project: PROJECT_SCHEMA,
        threadId: { type: "string" },
        prompt: { type: "string", description: "Optional prompt to immediately start a turn on the forked thread." },
        images: IMAGES_SCHEMA,
        sandbox: { type: "string", enum: ["read-only", "workspace-write"], default: "workspace-write" },
        model: { type: "string" },
        effort: EFFORT_SCHEMA,
        serviceTier: SERVICE_TIER_SCHEMA,
        worktree: {
          type: "string",
          enum: ["none", "create"],
          default: "none",
          description: "Isolated worktree creation (requires `prompt` so the worktree is tracked by a task job)."
        },
        conversationId: { type: "string" }
      }
    }
  },
  {
    name: "codex_transfer",
    description:
      "Extract a bounded structured handoff from an Antigravity transcript.jsonl into a persisted Codex thread and return `codex resume <threadId>`. `transcriptPath` and `conversationId` are auto-injected by the PreToolUse hook when omitted.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Absolute workspace path (or pass `project`)." },
        project: PROJECT_SCHEMA,
        transcriptPath: {
          type: "string",
          description: "Optional explicit path to an Antigravity transcript.jsonl (auto-injected by PreToolUse or resolved from conversationId when omitted)."
        },
        focus: { type: "string" },
        model: { type: "string" },
        conversationId: { type: "string" }
      }
    }
  }
];

function writeJsonRpc(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  writeJsonRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data = undefined) {
  writeJsonRpc({
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data }
  });
}

function formatToolResult(payload, isError = false) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2)
      }
    ],
    structuredContent: payload,
    isError
  };
}

export function createMcpDispatcher(manager) {
  async function dispatchTool(name, args = {}) {
    switch (name) {
      case "codex_setup":
        return manager.setup(args);
      case "codex_review":
        return manager.runReview(args);
      case "codex_run":
        return manager.runTask(args);
      case "codex_task_start":
        return manager.startTask(args);
      case "codex_status":
        return manager.getStatus(args);
      case "codex_wait":
        return manager.waitForJobs(args);
      case "codex_steer":
        return manager.steerJob(args);
      case "codex_interrupt":
        return manager.interruptJob(args);
      case "codex_respond":
        return manager.respondToJob(args);
      case "codex_thread_fork":
        return manager.forkThread(args);
      case "codex_transfer":
        return manager.transferSession(args);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return;
    }

    const { id, method, params } = msg;

    // Notifications have no id.
    if (id === undefined) {
      return;
    }

    try {
      switch (method) {
        case "initialize": {
          const requestedVersion = params?.protocolVersion ?? SUPPORTED_PROTOCOL_VERSION;
          sendResult(id, {
            protocolVersion: requestedVersion,
            capabilities: {
              tools: { listChanged: false }
            },
            serverInfo: SERVER_INFO
          });
          return;
        }
        case "ping":
          sendResult(id, {});
          return;
        case "tools/list":
          sendResult(id, { tools: TOOL_DEFINITIONS });
          return;
        case "tools/call": {
          const toolName = params?.name;
          const toolArgs = params?.arguments ?? {};
          try {
            const result = await dispatchTool(toolName, toolArgs);
            const isFailedExecution =
              (toolName === "codex_run" || toolName === "codex_review") && result?.status === "failed";
            sendResult(id, formatToolResult(result, isFailedExecution));
          } catch (toolErr) {
            sendResult(
              id,
              formatToolResult(
                {
                  error: toolErr instanceof Error ? toolErr.message : String(toolErr)
                },
                true
              )
            );
          }
          return;
        }
        default:
          sendError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      sendError(id, -32603, err instanceof Error ? err.message : String(err));
    }
  };
}

function startStdioServer() {
  const manager = new CodexJobManager({
    allowedTranscriptRoots: process.env.CODEX_BRIDGE_ALLOWED_TRANSCRIPT_ROOTS
      ? process.env.CODEX_BRIDGE_ALLOWED_TRANSCRIPT_ROOTS.split(path.delimiter).filter(Boolean)
      : []
  });
  const handleMessage = createMcpDispatcher(manager);

  let buffer = "";
  let shuttingDown = false;
  let eofShuttingDown = false;
  const inFlight = new Set();

  function dispatchLine(rawLine) {
    const line = rawLine.trim();
    if (!line) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      process.stderr.write(`[codex-bridge] Malformed JSON-RPC input: ${err.message}\n`);
      return;
    }
    const task = Promise.resolve(handleMessage(parsed))
      .catch((err) => {
        process.stderr.write(
          `[codex-bridge] Unhandled dispatch error: ${err instanceof Error ? err.stack : String(err)}\n`
        );
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  }

  async function shutdown() {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await manager.close().catch(() => {});
    process.stdout.write("", () => {
      process.exit(0);
    });
  }

  async function shutdownOnEof() {
    if (eofShuttingDown || shuttingDown) {
      return;
    }
    eofShuttingDown = true;
    if (buffer.trim()) {
      const trailing = buffer;
      buffer = "";
      dispatchLine(trailing);
    }
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
    await shutdown();
  }

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      dispatchLine(line);
      nl = buffer.indexOf("\n");
    }
  });

  process.stdin.on("end", shutdownOnEof);
  process.stdin.on("close", shutdownOnEof);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (isMainModule(import.meta.url)) {
  startStdioServer();
}
