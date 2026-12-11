#!/usr/bin/env node

import process from "node:process";

const args = process.argv.slice(2);

if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.99.0-fake\n");
  process.exit(0);
}

if (args[0] === "app-server" && args[1] === "--help") {
  process.stdout.write("Fake Codex app-server\n");
  process.exit(0);
}

if (args[0] !== "app-server") {
  process.stderr.write(`Unsupported fake codex args: ${args.join(" ")}\n`);
  process.exit(1);
}

let seq = 1;
const threads = new Map();
const activeTimers = new Map();
const pendingApprovals = new Map();
const steeredPrompts = new Map();

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  send({ id, result });
}

function sendError(id, code, message) {
  send({ id, error: { code, message } });
}

function buildAccountPayload() {
  if (process.env.FAKE_CODEX_UNAUTH === "1") {
    return { account: null, requiresOpenaiAuth: true };
  }
  const accountType = process.env.FAKE_CODEX_ACCOUNT_TYPE;
  if (accountType === "amazonBedrock") {
    return { account: { type: "amazonBedrock" }, requiresOpenaiAuth: true };
  }
  if (accountType === "gcp") {
    return { account: { type: "gcp" }, requiresOpenaiAuth: true };
  }
  if (accountType === "apiKey") {
    return { account: { type: "apiKey" }, requiresOpenaiAuth: true };
  }
  return {
    account: { type: "chatgpt", email: "dev@example.com" },
    requiresOpenaiAuth: true
  };
}

function handleRequest(msg) {
  const { id, method, params = {} } = msg;

  switch (method) {
    case "initialize":
      sendResult(id, { serverInfo: { name: "fake-codex", version: "0.99.0" } });
      return;

    case "account/read":
      sendResult(id, buildAccountPayload());
      return;

    case "config/read":
      sendResult(id, {
        config: {
          model_provider: process.env.FAKE_CODEX_OMIT_PROVIDER === "1" ? null : "openai",
          model: "gpt-5.4",
          model_reasoning_effort: "medium",
          service_tier: "priority"
        }
      });
      return;

    case "model/list":
      if (process.env.FAKE_CODEX_NO_MODELS === "1") {
        sendError(id, -32601, "Method not found: model/list");
        return;
      }
      if (process.env.FAKE_CODEX_SLOW_SETUP_RPC === "1") {
        return; // Intentionally never respond to test timeout degradation.
      }
      sendResult(id, {
        data: [
          {
            id: "gpt-6.2-sol",
            model: "gpt-6.2-sol",
            displayName: "GPT-6.2-Sol",
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [
              { reasoningEffort: "low" },
              { reasoningEffort: "medium" },
              { reasoningEffort: "high" },
              { reasoningEffort: "xhigh" },
              { reasoningEffort: "max" },
              { reasoningEffort: "ultra" }
            ]
          },
          {
            id: "gpt-6.1-terra",
            model: "gpt-6.1-terra",
            displayName: "GPT-6.1 Terra",
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: ["low", "medium", "high"]
          }
        ]
      });
      return;

    case "account/rateLimits/read":
      if (process.env.FAKE_CODEX_NO_RATE_LIMITS === "1") {
        sendError(id, -32601, "Method not found: account/rateLimits/read");
        return;
      }
      if (process.env.FAKE_CODEX_SLOW_SETUP_RPC === "1") {
        return; // Intentionally never respond to test timeout degradation.
      }
      sendResult(id, {
        ordinaryUsageAllowed: true,
        rateLimits: {
          planType: "prolite",
          spendControlReached: false,
          primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1796892629 },
          secondary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1796800000 },
          credits: { hasCredits: true, unlimited: false, balance: "1234.50" }
        },
        rateLimitResetCredits: { availableCount: 2 }
      });
      return;

    case "thread/start": {
      const threadId = `thr_${seq++}`;
      threads.set(threadId, {
        id: threadId,
        cwd: params.cwd,
        sandbox: params.sandbox,
        ephemeral: params.ephemeral,
        model: params.model ?? null,
        resumedModel: undefined,
        forkModel: undefined,
        name: null
      });
      if (process.env.FAKE_CODEX_EMIT_THREAD_STARTED === "1") {
        send({
          method: "thread/started",
          params: { thread: { id: threadId, parentThreadId: null } }
        });
      }
      sendResult(id, { thread: { id: threadId } });
      return;
    }

    case "thread/resume": {
      const threadId = params.threadId;
      const existing = threads.get(threadId);
      if (!existing) {
        threads.set(threadId, {
          id: threadId,
          cwd: params.cwd,
          sandbox: params.sandbox,
          model: params.model ?? null,
          resumedModel: params.model ?? null,
          forkModel: undefined
        });
      } else {
        existing.resumedModel = params.model ?? null;
      }
      sendResult(id, { thread: { id: threadId } });
      return;
    }

    case "thread/name/set": {
      const t = threads.get(params.threadId);
      if (t?.ephemeral) {
        sendError(id, -32600, `ephemeral thread does not support metadata updates: ${params.threadId}`);
        return;
      }
      if (t) {
        t.name = params.name;
      }
      sendResult(id, {});
      return;
    }

    case "thread/list":
      sendResult(id, { data: [...threads.values()] });
      return;

    case "thread/fork": {
      if (process.env.FAKE_CODEX_NO_FORK === "1") {
        sendError(id, -32601, "Method not found: thread/fork");
        return;
      }
      const newId = `thr_fork_${seq++}`;
      threads.set(newId, {
        id: newId,
        cwd: params.cwd,
        forkedFrom: params.threadId,
        model: params.model ?? null,
        forkModel: params.model ?? null,
        resumedModel: undefined
      });
      if (process.env.FAKE_CODEX_EMIT_THREAD_STARTED === "1") {
        send({
          method: "thread/started",
          params: { thread: { id: newId, parentThreadId: null } }
        });
      }
      sendResult(id, { thread: { id: newId } });
      return;
    }

    case "review/start": {
      const turnId = `turn_${seq++}`;
      const reviewThreadId = params.delivery === "detached" ? `thr_rev_${seq++}` : params.threadId;
      const sourceThread = threads.get(params.threadId);
      const modelLabel = sourceThread?.model === undefined ? "null" : String(sourceThread.model);
      const branchPart = params.target?.branch ? ` branch=${params.target.branch}` : "";
      const emitReview = () => {
        const lines = [
          { method: "turn/started", params: { threadId: reviewThreadId, turn: { id: turnId } } },
          {
            method: "item/started",
            params: { threadId: reviewThreadId, item: { id: "rev1", type: "enteredReviewMode", review: "standard" } }
          },
          {
            method: "item/completed",
            params: {
              threadId: reviewThreadId,
              item: {
                id: "rev1",
                type: "exitedReviewMode",
                review: `Standard review ok for target=${params.target?.type ?? "unknown"} delivery=${params.delivery ?? "none"}${branchPart} model=${modelLabel}`
              }
            }
          },
          {
            method: "turn/completed",
            params: { threadId: reviewThreadId, turn: { id: turnId, status: "completed" } }
          }
        ];
        return lines.map((m) => JSON.stringify(m)).join("\n") + "\n";
      };

      if (process.env.FAKE_CODEX_SYNC_REVIEW_BURST === "1") {
        // Emit response and all detached reviewThreadId notifications in ONE single write chunk.
        process.stdout.write(`${JSON.stringify({ id, result: { turn: { id: turnId }, reviewThreadId } })}\n${emitReview()}`);
        return;
      }

      sendResult(id, { turn: { id: turnId }, reviewThreadId });
      setTimeout(() => {
        process.stdout.write(emitReview());
      }, 25);
      return;
    }

    case "turn/start": {
      const threadId = params.threadId;
      const turnId = `turn_${seq++}`;
      const prompt = params.input?.[0]?.text ?? "";
      if (prompt.includes("[FAIL_TURN_START]")) {
        sendError(id, -32000, "Simulated turn/start failure");
        return;
      }
      sendResult(id, { turn: { id: turnId } });

      send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });

      if (prompt.includes("[STREAM_DEMO]")) {
        const rsId = `rs_${seq++}`;
        const commId = `msg_${seq++}`;
        const ansId = `msg_${seq++}`;
        send({ method: "item/started", params: { threadId, item: { id: rsId, type: "reasoning", summary: [] } } });
        send({ method: "item/reasoning/summaryPartAdded", params: { threadId, turnId, itemId: rsId, summaryIndex: 0 } });
        send({ method: "item/reasoning/summaryTextDelta", params: { threadId, turnId, itemId: rsId, summaryIndex: 0, delta: "Checking files " } });
        send({ method: "item/reasoning/summaryTextDelta", params: { threadId, turnId, itemId: rsId, summaryIndex: 0, delta: "and tests." } });
        send({ method: "item/completed", params: { threadId, item: { id: rsId, type: "reasoning", summary: ["Checking files and tests."] } } });

        send({ method: "item/started", params: { threadId, item: { id: commId, type: "agentMessage", phase: "commentary", text: "" } } });
        send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: commId, delta: "Inspecting " } });
        send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: commId, delta: "the streaming pipeline..." } });
        send({ method: "item/completed", params: { threadId, item: { id: commId, type: "agentMessage", phase: "commentary", text: "Inspecting the streaming pipeline..." } } });

        const cmdId = `exec_${seq++}`;
        send({ method: "item/started", params: { threadId, item: { id: cmdId, type: "commandExecution", command: "/bin/zsh -lc 'npm test'" } } });
        send({ method: "item/completed", params: { threadId, item: { id: cmdId, type: "commandExecution", command: "/bin/zsh -lc 'npm test'", exitCode: 0, status: "completed" } } });

        send({ method: "item/started", params: { threadId, item: { id: ansId, type: "agentMessage", phase: "final_answer", text: "" } } });
        send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: ansId, delta: "Streaming " } });

        const finishStream = () => {
          send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: ansId, delta: "complete!" } });
          send({ method: "item/completed", params: { threadId, item: { id: ansId, type: "agentMessage", phase: "final_answer", text: "Streaming complete!" } } });
          send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
        };
        const timer = setTimeout(finishStream, 550);
        activeTimers.set(threadId, { timer, turnId, finish: finishStream, finishOnSteer: false });
        return;
      }

      if (prompt.includes("[CRASH]")) {
        setTimeout(() => process.exit(42), 20);
        return;
      }

      if (process.env.FAKE_CODEX_STOP_FAIL === "1" || prompt.includes("[TURN_ERROR_ONLY]")) {
        setTimeout(() => {
          send({
            method: "turn/completed",
            params: {
              threadId,
              turn: {
                id: turnId,
                status: "failed",
                error: { message: "Turn failed cleanly from turn.error" }
              }
            }
          });
        }, 20);
        return;
      }

      if (prompt.includes("[APPROVAL_RESOLVED_BY_SERVER]")) {
        const reqId = `srv_${seq++}`;
        const pendingRecord = { threadId, turnId, kind: "approval", resolveTimer: null };
        pendingApprovals.set(reqId, pendingRecord);
        setTimeout(() => {
          send({
            id: reqId,
            method: "item/commandExecution/requestApproval",
            params: { threadId, turnId, command: "npm test" }
          });
          pendingRecord.resolveTimer = setTimeout(() => {
            if (!pendingApprovals.has(reqId)) {
              return;
            }
            pendingApprovals.delete(reqId);
            send({
              method: "serverRequest/resolved",
              params: { requestId: reqId }
            });
            setTimeout(() => {
              send({
                method: "item/completed",
                params: {
                  threadId,
                  item: { id: `msg_${seq++}`, type: "agentMessage", phase: "final_answer", text: "RESOLVED_EXTERNALLY" }
                }
              });
              send({
                method: "turn/completed",
                params: { threadId, turn: { id: turnId, status: "completed" } }
              });
            }, 25);
          }, 250);
        }, 15);
        return;
      }

      if (prompt.includes("[USER_INPUT_SINGLE]")) {
        const reqId = `srv_${seq++}`;
        pendingApprovals.set(reqId, { threadId, turnId, kind: "userInput" });
        setTimeout(() => {
          send({
            id: reqId,
            method: "item/tool/requestUserInput",
            params: {
              threadId,
              turnId,
              questions: [{ id: "q1", question: "Target environment?" }]
            }
          });
        }, 15);
        return;
      }

      if (prompt.includes("[USER_INPUT_MULTI]")) {
        const reqId = `srv_${seq++}`;
        pendingApprovals.set(reqId, { threadId, turnId, kind: "userInput" });
        setTimeout(() => {
          send({
            id: reqId,
            method: "item/tool/requestUserInput",
            params: {
              threadId,
              turnId,
              questions: [
                { id: "q1", question: "Target environment?" },
                { id: "q2", question: "Execution flags?" }
              ]
            }
          });
        }, 15);
        return;
      }

      if (prompt.includes("[APPROVAL]")) {
        const reqId = `srv_${seq++}`;
        pendingApprovals.set(reqId, { threadId, turnId, kind: "approval" });
        setTimeout(() => {
          send({
            id: reqId,
            method: "item/commandExecution/requestApproval",
            params: { threadId, turnId, command: "npm test" }
          });
        }, 20);
        return;
      }

      const waitForSteer = prompt.includes("[WAIT_FOR_STEER]");
      const slowMatch = prompt.match(/\[SLOW:(\d+)\]/);
      const delayMs = waitForSteer ? 5_000 : slowMatch ? Number(slowMatch[1]) : 35;

      const finish = () => {
        activeTimers.delete(threadId);
        const steerText = steeredPrompts.get(threadId);

        if (prompt.includes("[WILL_RETRY_ERROR]")) {
          send({
            method: "error",
            params: {
              threadId,
              turnId,
              willRetry: true,
              error: { message: "429 transient rate limit" }
            }
          });
        }

        if (prompt.includes("[SUBAGENT_ERROR]")) {
          const childThreadId = `thr_suberr_${seq++}`;
          const childTurnId = `turn_suberr_${seq++}`;
          send({
            method: "thread/started",
            params: { thread: { id: childThreadId, parentThreadId: threadId, agentNickname: "helper" } }
          });
          send({ method: "turn/started", params: { threadId: childThreadId, turn: { id: childTurnId } } });
          send({
            method: "error",
            params: {
              threadId: childThreadId,
              turnId: childTurnId,
              willRetry: false,
              error: { message: "Subagent error should not fail parent" }
            }
          });
          send({
            method: "item/completed",
            params: {
              threadId: childThreadId,
              item: { id: `fc_${seq++}`, type: "fileChange", status: "completed", changes: [{ path: "src/subagent.js" }] }
            }
          });
          send({
            method: "turn/completed",
            params: { threadId: childThreadId, turn: { id: childTurnId, status: "completed" } }
          });
        }

        if (prompt.includes("[COLLAB]")) {
          const childThreadId = `thr_child_${seq++}`;
          const childTurnId = `turn_child_${seq++}`;
          send({
            method: "item/started",
            params: {
              threadId,
              item: { id: "collab1", type: "collabAgentToolCall", tool: "spawn_agent", status: "inProgress", receiverThreadIds: [childThreadId] }
            }
          });
          send({ method: "turn/started", params: { threadId: childThreadId, turn: { id: childTurnId } } });
          send({
            method: "item/completed",
            params: {
              threadId: childThreadId,
              item: { id: "fc1", type: "fileChange", status: "completed", changes: [{ path: "src/child.js" }] }
            }
          });
          send({ method: "turn/completed", params: { threadId: childThreadId, turn: { id: childTurnId, status: "completed" } } });
          send({
            method: "item/completed",
            params: {
              threadId,
              item: { id: "collab1", type: "collabAgentToolCall", tool: "spawn_agent", status: "completed", receiverThreadIds: [childThreadId] }
            }
          });
        }

        let answer = `DONE:${threadId}:${prompt.slice(0, 80)}${steerText ? ` | STEERED:${steerText}` : ""}`;
        const adversarialPayload = {
          verdict: "needs-attention",
          summary: `Found one high-severity guard gap. (model=${String(params.model ?? null)}, effort=${String(params.effort ?? null)})`,
          findings: [
            {
              severity: "high",
              title: "Missing input validation",
              body: "Unchecked parameter can throw at runtime.",
              file: "src/app.js",
              line_start: 1,
              line_end: 5,
              confidence: 0.92,
              recommendation: "Validate before use."
            }
          ],
          next_steps: ["Add guard and unit test."]
        };

        if (prompt.includes("[ECHO_PARAMS]")) {
          const t = threads.get(threadId) ?? {};
          const images = (params.input ?? [])
            .filter((item) => item?.type === "localImage")
            .map((item) => item.path);
          answer = JSON.stringify({
            threadModel: t.model ?? null,
            resumedModel: t.resumedModel ?? null,
            forkModel: t.forkModel ?? null,
            turnModel: params.model ?? null,
            turnEffort: params.effort ?? null,
            turnServiceTier: params.serviceTier ?? null,
            images,
            hasOutputSchema: Boolean(params.outputSchema)
          });
        } else if (prompt.includes("[INVALID_JSON]")) {
          answer = "Not valid JSON output from model.";
        } else if (prompt.includes("[FENCED_JSON]")) {
          const payload =
            prompt.includes("[ADVERSARIAL]") || params.outputSchema?.properties?.verdict
              ? adversarialPayload
              : { ok: true, source: "fenced", model: params.model ?? null, effort: params.effort ?? null };
          answer = `Here is the structured response:\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
        } else if (prompt.includes("[ADVERSARIAL]") || params.outputSchema) {
          answer = JSON.stringify(adversarialPayload);
        } else if (process.env.FAKE_CODEX_STOP_VERDICT === "BLOCK" || prompt.includes("[STOP_BLOCK]")) {
          answer = "BLOCK: Missing null check on auth token.";
        } else if (process.env.FAKE_CODEX_STOP_VERDICT === "ALLOW" || prompt.includes("[STOP_ALLOW]")) {
          answer = "ALLOW: Changes look safe.";
        }

        send({
          method: "thread/tokenUsage/updated",
          params: {
            threadId,
            turnId,
            tokenUsage: {
              total: {
                inputTokens: 1200,
                cachedInputTokens: 400,
                outputTokens: 300,
                reasoningOutputTokens: 120,
                totalTokens: 1500
              },
              last: {
                inputTokens: 1200,
                cachedInputTokens: 400,
                outputTokens: 300,
                reasoningOutputTokens: 120,
                totalTokens: 1500
              },
              modelContextWindow: 258400
            }
          }
        });

        send({
          method: "item/completed",
          params: {
            threadId,
            item: { id: `msg_${seq++}`, type: "agentMessage", phase: "final_answer", text: answer }
          }
        });

        if (!prompt.includes("[INFER_COMPLETE]")) {
          send({
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } }
          });
        }
      };

      const timer = setTimeout(finish, delayMs);
      activeTimers.set(threadId, { timer, turnId, finish, finishOnSteer: waitForSteer });
      return;
    }

    case "turn/steer": {
      if (process.env.FAKE_CODEX_NO_STEER === "1") {
        sendError(id, -32601, "Method not found: turn/steer");
        return;
      }
      if (!params.expectedTurnId) {
        sendError(id, -32602, "Missing required field: expectedTurnId");
        return;
      }
      steeredPrompts.set(params.threadId, params.input?.[0]?.text ?? "");
      sendResult(id, { turnId: params.expectedTurnId });
      const active = activeTimers.get(params.threadId);
      if (active?.finishOnSteer) {
        clearTimeout(active.timer);
        active.timer = setTimeout(active.finish, 15);
      }
      return;
    }

    case "turn/interrupt": {
      const active = activeTimers.get(params.threadId);
      if (active) {
        clearTimeout(active.timer);
        activeTimers.delete(params.threadId);
      }
      sendResult(id, {});
      send({
        method: "turn/completed",
        params: { threadId: params.threadId, turn: { id: params.turnId ?? "turn", status: "interrupted" } }
      });
      return;
    }

    default:
      sendError(id, -32601, `Unknown method: ${method}`);
  }
}

function handleClientResponse(msg) {
  const pending = pendingApprovals.get(msg.id);
  if (!pending) {
    return;
  }
  if (pending.resolveTimer) {
    clearTimeout(pending.resolveTimer);
  }
  pendingApprovals.delete(msg.id);
  const text =
    pending.kind === "userInput"
      ? `USER_INPUT_RESPONSE:${JSON.stringify(msg.result ?? {})}`
      : `APPROVED:${msg.result?.decision ?? "unknown"}`;
  send({
    method: "item/completed",
    params: {
      threadId: pending.threadId,
      item: { id: `msg_${seq++}`, type: "agentMessage", phase: "final_answer", text }
    }
  });
  send({
    method: "turn/completed",
    params: { threadId: pending.threadId, turn: { id: pending.turnId, status: "completed" } }
  });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl = buf.indexOf("\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (msg.method && msg.id !== undefined) {
        handleRequest(msg);
      } else if (msg.id !== undefined && !msg.method) {
        handleClientResponse(msg);
      }
    }
    nl = buf.indexOf("\n");
  }
});

process.stdin.on("end", () => process.exit(0));
