function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 3)}...`;
}

function looksLikeVerificationCommand(command) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    String(command ?? "")
  );
}

export function extractThreadId(message) {
  return message?.params?.threadId ?? message?.params?.thread?.id ?? null;
}

export function collectTouchedFiles(fileChanges) {
  const paths = new Set();
  for (const fileChange of fileChanges ?? []) {
    for (const change of fileChange.changes ?? []) {
      if (change?.path) {
        paths.add(change.path);
      }
    }
  }
  return [...paths];
}

function labelForThread(state, threadId) {
  if (!threadId || threadId === state.rootThreadId || threadId === state.threadId) {
    return null;
  }
  return state.threadLabels.get(threadId) ?? threadId;
}

export function registerThread(state, threadId, options = {}) {
  if (!threadId) {
    return;
  }
  const isNew = !state.threadIds.has(threadId);
  state.threadIds.add(threadId);
  const label =
    options.threadName ??
    options.name ??
    options.agentNickname ??
    options.agentRole ??
    state.threadLabels.get(threadId) ??
    null;
  if (label) {
    state.threadLabels.set(threadId, label);
  }
  const explicitName = typeof (options.threadName ?? options.name) === "string"
    ? String(options.threadName ?? options.name).trim()
    : "";
  if (explicitName && (threadId === state.threadId || threadId === state.rootThreadId)) {
    state.threadName = explicitName;
  }
  if (isNew && typeof state.onThreadRegistered === "function") {
    state.onThreadRegistered(threadId);
  }
}

const MAX_RECENT_EVENTS = 30;

function pushRecentEvent(state, event) {
  if (!state || !event || !event.summary) {
    return;
  }
  const entry = {
    id: event.id ?? null,
    at: new Date().toISOString(),
    type: event.type ?? "info",
    summary: shorten(event.summary, 140),
    status: event.status ?? "info",
    phase: event.phase ?? state.phase ?? null
  };
  if (entry.id) {
    const existingIdx = state.recentEvents.findIndex((e) => e.id && e.id === entry.id);
    if (existingIdx !== -1) {
      state.recentEvents[existingIdx] = entry;
      return;
    }
  }
  state.recentEvents.push(entry);
  if (state.recentEvents.length > MAX_RECENT_EVENTS) {
    state.recentEvents.splice(0, state.recentEvents.length - MAX_RECENT_EVENTS);
  }
}

function buildItemEvent(item, lifecycle) {
  if (!item || typeof item !== "object") {
    return null;
  }
  const id = typeof item.id === "string" && item.id ? item.id : null;
  switch (item.type) {
    case "commandExecution": {
      const cmd = shorten(item.command, 110);
      if (lifecycle === "started") {
        return { id, type: "command", summary: cmd || "Running command", status: "running" };
      }
      const exitCode = item.exitCode ?? "?";
      const ok = item.exitCode === 0 || item.status === "completed";
      return {
        id,
        type: "command",
        summary: `${cmd || "Command"} (exit ${exitCode})`,
        status: ok ? "completed" : "failed"
      };
    }
    case "fileChange": {
      const paths = (item.changes ?? []).map((c) => c?.path).filter(Boolean);
      const preview =
        paths.length === 0
          ? `${(item.changes ?? []).length} file(s)`
          : paths.length <= 3
            ? paths.join(", ")
            : `${paths.slice(0, 2).join(", ")} (+${paths.length - 2} more)`;
      return {
        id,
        type: "file_change",
        summary: preview,
        status: lifecycle === "started" ? "running" : item.status === "failed" ? "failed" : "completed"
      };
    }
    case "mcpToolCall":
      return {
        id,
        type: "mcp_tool",
        summary: `${item.server}/${item.tool}`,
        status: lifecycle === "started" ? "running" : item.status === "failed" ? "failed" : "completed"
      };
    case "dynamicToolCall":
      return {
        id,
        type: "tool",
        summary: String(item.tool ?? "tool"),
        status: lifecycle === "started" ? "running" : item.status === "failed" ? "failed" : "completed"
      };
    case "webSearch":
      return {
        id,
        type: "search",
        summary: shorten(item.query, 100) || "Web search",
        status: lifecycle === "started" ? "running" : "completed"
      };
    case "enteredReviewMode":
      return {
        id,
        type: "review",
        summary: `Review started (${shorten(item.review, 72) || "standard"})`,
        status: "running"
      };
    case "exitedReviewMode":
      return {
        id: id ? `${id}:done` : null,
        type: "review",
        summary: "Review completed",
        status: "completed"
      };
    case "agentMessage":
      if (lifecycle === "completed" && item.text) {
        return {
          id,
          type: "message",
          summary: shorten(item.text, 110),
          status: "completed"
        };
      }
      return null;
    default:
      return null;
  }
}

function normalizeTokenUsage(raw) {
  const total = raw?.total && typeof raw.total === "object" ? raw.total : null;
  if (!total) {
    return null;
  }
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const ctx = raw.modelContextWindow != null && Number.isFinite(Number(raw.modelContextWindow))
    ? Number(raw.modelContextWindow)
    : null;
  return {
    inputTokens: num(total.inputTokens),
    cachedInputTokens: num(total.cachedInputTokens),
    outputTokens: num(total.outputTokens),
    reasoningOutputTokens: num(total.reasoningOutputTokens),
    totalTokens: num(total.totalTokens),
    modelContextWindow: ctx
  };
}

function emitProgress(state, message, phase = null, event = null) {
  if (!message) {
    return;
  }
  if (phase) {
    state.phase = phase;
  }
  state.lastEvent = message;
  if (event) {
    pushRecentEvent(state, { ...event, phase: state.phase });
  }
  state.onProgress?.({ message, phase: state.phase, recentEvents: state.recentEvents, tokenUsage: state.tokenUsage });
}

function describeStartedItem(state, item) {
  switch (item?.type) {
    case "enteredReviewMode":
      return { message: `Reviewer started: ${shorten(item.review, 72)}`, phase: "reviewing" };
    case "commandExecution":
      return {
        message: `Running command: ${shorten(item.command, 96)}`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    case "fileChange":
      return { message: `Applying ${(item.changes ?? []).length} file change(s).`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Calling ${item.server}/${item.tool}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Running tool: ${item.tool}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((id) => labelForThread(state, id) ?? id);
      const summary =
        subagents.length > 0
          ? `Starting subagent ${subagents.join(", ")} via ${item.tool}.`
          : `Starting collaboration tool: ${item.tool}.`;
      return { message: summary, phase: "investigating" };
    }
    case "subAgentActivity": {
      const label = item.agentNickname ?? item.agentRole ?? item.agentThreadId ?? "subagent";
      return { message: `Subagent activity (${label}).`, phase: "investigating" };
    }
    case "webSearch":
      return { message: `Searching: ${shorten(item.query, 96)}`, phase: "investigating" };
    default:
      return null;
  }
}

function describeCompletedItem(state, item) {
  switch (item?.type) {
    case "commandExecution": {
      const exitCode = item.exitCode ?? "?";
      return {
        message: `Command ${item.status ?? "completed"}: ${shorten(item.command, 96)} (exit ${exitCode})`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    }
    case "fileChange":
      return { message: `File changes ${item.status ?? "completed"}.`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Tool ${item.server}/${item.tool} ${item.status ?? "completed"}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Tool ${item.tool} ${item.status ?? "completed"}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((id) => labelForThread(state, id) ?? id);
      const summary =
        subagents.length > 0
          ? `Subagent ${subagents.join(", ")} ${item.status ?? "completed"}.`
          : `Collaboration tool ${item.tool} ${item.status ?? "completed"}.`;
      return { message: summary, phase: "investigating" };
    }
    case "exitedReviewMode":
      return { message: "Reviewer finished.", phase: "finalizing" };
    default:
      return null;
  }
}

function clearCompletionTimer(state) {
  if (state.completionTimer) {
    clearTimeout(state.completionTimer);
    state.completionTimer = null;
  }
}

export function completeTurn(state, turn = null, options = {}) {
  if (state.completed) {
    return;
  }
  clearCompletionTimer(state);
  state.completed = true;

  if (turn) {
    state.finalTurn = turn;
    if (!state.turnId && turn.id) {
      state.turnId = turn.id;
    }
    if (turn.status === "completed") {
      state.error = null;
    } else if (turn.status === "failed" && turn.error && !state.error) {
      state.error = turn.error;
    }
  } else if (!state.finalTurn) {
    state.finalTurn = {
      id: state.turnId ?? "inferred-turn",
      status: options.status ?? "completed"
    };
  }

  if (options.inferred) {
    emitProgress(state, "Turn completion inferred after main final answer and subagent drain.", "finalizing");
  }

  state.resolveCompletion(state);
}

export function failTurn(state, error) {
  if (state.completed) {
    return;
  }
  clearCompletionTimer(state);
  state.completed = true;
  state.error = error instanceof Error ? { message: error.message } : error;
  state.finalTurn = { id: state.turnId ?? "failed-turn", status: "failed" };
  emitProgress(state, `Failed: ${error instanceof Error ? error.message : String(error)}`, "failed");
  state.resolveCompletion(state);
}

export function cancelTurn(state, reason = "Interrupted by caller.") {
  if (state.completed) {
    return;
  }
  clearCompletionTimer(state);
  state.completed = true;
  state.finalTurn = { id: state.turnId ?? "cancelled-turn", status: "interrupted" };
  emitProgress(state, reason, "cancelled");
  state.resolveCompletion(state);
}

function scheduleInferredCompletion(state) {
  if (state.completed || state.finalTurn || !state.finalAnswerSeen) {
    return;
  }
  if (state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0) {
    return;
  }

  clearCompletionTimer(state);
  state.completionTimer = setTimeout(() => {
    state.completionTimer = null;
    if (state.completed || state.finalTurn || !state.finalAnswerSeen) {
      return;
    }
    if (state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0) {
      return;
    }
    completeTurn(state, null, { inferred: true });
  }, state.inferredCompletionDelayMs);
  state.completionTimer.unref?.();
}

export function createTurnCaptureState(threadId, options = {}) {
  let resolveCompletion;
  const completion = new Promise((resolve) => {
    resolveCompletion = resolve;
  });

  return {
    threadId,
    rootThreadId: threadId,
    threadName: null,
    threadIds: new Set([threadId]),
    threadLabels: new Map(),
    turnId: null,
    phase: "starting",
    lastEvent: "Initializing turn.",
    completion,
    resolveCompletion,
    finalTurn: null,
    completed: false,
    finalAnswerSeen: false,
    pendingCollaborations: new Set(),
    activeSubagentTurns: new Set(),
    completionTimer: null,
    inferredCompletionDelayMs: options.inferredCompletionDelayMs ?? 1500,
    lastAgentMessage: "",
    reviewText: "",
    error: null,
    fileChanges: [],
    recentEvents: [],
    tokenUsage: null,
    onProgress: options.onProgress ?? null,
    onThreadRegistered: options.onThreadRegistered ?? null
  };
}

function recordItem(state, item, lifecycle, threadId = null) {
  if (!item || typeof item !== "object") {
    return;
  }

  if (item.type === "collabAgentToolCall") {
    if (!threadId || threadId === state.threadId || threadId === state.rootThreadId) {
      if (lifecycle === "started" || item.status === "inProgress") {
        state.pendingCollaborations.add(item.id);
      } else if (lifecycle === "completed") {
        state.pendingCollaborations.delete(item.id);
        scheduleInferredCompletion(state);
      }
    }
    for (const receiverThreadId of item.receiverThreadIds ?? []) {
      registerThread(state, receiverThreadId);
    }
    return;
  }

  if (item.type === "subAgentActivity") {
    const subThreadId = item.agentThreadId ?? item.subAgentThreadId ?? null;
    if (subThreadId) {
      registerThread(state, subThreadId, {
        threadName: item.name ?? null,
        agentNickname: item.agentNickname ?? null,
        agentRole: item.agentRole ?? null
      });
    }
    return;
  }

  if (item.type === "agentMessage") {
    if (item.text && (!threadId || threadId === state.threadId || threadId === state.rootThreadId)) {
      state.lastAgentMessage = item.text;
      if (lifecycle === "completed" && item.phase === "final_answer") {
        state.finalAnswerSeen = true;
        scheduleInferredCompletion(state);
      }
    }
    return;
  }

  if (item.type === "exitedReviewMode") {
    state.reviewText = item.review ?? "";
    return;
  }

  if (item.type === "fileChange" && lifecycle === "completed") {
    state.fileChanges.push(item);
  }
}

export function applyTurnNotification(state, message) {
  if (!message?.method || state.completed) {
    return;
  }

  const msgThreadId = extractThreadId(message);

  switch (message.method) {
    case "thread/started":
      registerThread(state, message.params?.thread?.id, {
        threadName: message.params?.thread?.name,
        agentNickname: message.params?.thread?.agentNickname,
        agentRole: message.params?.thread?.agentRole
      });
      break;

    case "thread/name/updated":
      registerThread(state, message.params?.threadId, {
        threadName: message.params?.threadName ?? null
      });
      if (typeof state.onProgress === "function") {
        state.onProgress({ phase: state.phase, message: "" });
      }
      break;

    case "turn/started":
      registerThread(state, msgThreadId);
      if (msgThreadId && msgThreadId !== state.threadId && msgThreadId !== state.rootThreadId) {
        state.activeSubagentTurns.add(msgThreadId);
      } else if (message.params?.turn?.id && !state.turnId) {
        state.turnId = message.params.turn.id;
      }
      emitProgress(state, `Turn started (${message.params?.turn?.id ?? "unknown"}).`, "starting");
      break;

    case "item/started": {
      recordItem(state, message.params?.item, "started", msgThreadId);
      const update = describeStartedItem(state, message.params?.item);
      const itemEvent = buildItemEvent(message.params?.item, "started");
      if (update) {
        emitProgress(state, update.message, update.phase, itemEvent);
      } else if (itemEvent) {
        pushRecentEvent(state, itemEvent);
      }
      break;
    }

    case "item/completed": {
      recordItem(state, message.params?.item, "completed", msgThreadId);
      const update = describeCompletedItem(state, message.params?.item);
      const itemEvent = buildItemEvent(message.params?.item, "completed");
      if (update) {
        emitProgress(state, update.message, update.phase, itemEvent);
      } else if (itemEvent) {
        pushRecentEvent(state, itemEvent);
      }
      break;
    }

    case "thread/tokenUsage/updated": {
      if (!msgThreadId || msgThreadId === state.threadId || msgThreadId === state.rootThreadId) {
        const usage = normalizeTokenUsage(message.params?.tokenUsage);
        if (usage) {
          state.tokenUsage = usage;
          state.onProgress?.({
            message: null,
            phase: state.phase,
            recentEvents: state.recentEvents,
            tokenUsage: state.tokenUsage
          });
        }
      }
      break;
    }

    case "error": {
      const errorObj = message.params?.error ?? { message: "Unknown Codex app-server error." };
      const errorSummary = errorObj.message ?? JSON.stringify(errorObj);
      if (message.params?.willRetry === true) {
        emitProgress(state, `Retrying after transient error: ${errorSummary}`, state.phase, {
          type: "error",
          summary: `Retrying: ${errorSummary}`,
          status: "retrying"
        });
        break;
      }
      if (msgThreadId && msgThreadId !== state.threadId && msgThreadId !== state.rootThreadId) {
        const label = labelForThread(state, msgThreadId) ?? msgThreadId;
        emitProgress(state, `Subagent ${label} reported error: ${errorSummary}`, state.phase);
        break;
      }
      state.error = errorObj;
      emitProgress(state, `Codex error: ${errorSummary}`, "failed", {
        type: "error",
        summary: errorSummary,
        status: "failed"
      });
      break;
    }

    case "turn/completed": {
      if (msgThreadId && msgThreadId !== state.threadId && msgThreadId !== state.rootThreadId) {
        state.activeSubagentTurns.delete(msgThreadId);
        scheduleInferredCompletion(state);
        break;
      }
      const completedTurn = message.params?.turn ?? { id: state.turnId ?? "turn", status: "completed" };
      emitProgress(
        state,
        `Turn ${completedTurn.status ?? "completed"}.`,
        completedTurn.status === "completed" ? "finalizing" : "failed"
      );
      completeTurn(state, completedTurn);
      break;
    }

    default:
      break;
  }
}
