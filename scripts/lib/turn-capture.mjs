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
const MAX_STREAM_ITEMS = 80;
const MAX_STREAM_TOTAL_CHARS = 64 * 1024;
const MAX_CMD_OUTPUT_TAIL_CHARS = 600;

export function formatShellCommand(rawCommand, maxLen = 220) {
  let text = "";
  if (Array.isArray(rawCommand)) {
    if (
      rawCommand.length >= 3 &&
      /(?:^|\/)(?:z?sh|bash)$/.test(String(rawCommand[0] ?? "")) &&
      (rawCommand[1] === "-lc" || rawCommand[1] === "-c")
    ) {
      text = rawCommand.slice(2).join(" ");
    } else {
      text = rawCommand.join(" ");
    }
  } else {
    text = String(rawCommand ?? "");
  }
  text = text.trim();
  const shellPrefix = text.match(/^(?:\/(?:usr\/)?bin\/)?(?:z?sh|bash)\s+-(?:l?c)\s+([\s\S]+)$/);
  if (shellPrefix) {
    text = shellPrefix[1].trim();
    if (
      (text.startsWith("'") && text.endsWith("'")) ||
      (text.startsWith('"') && text.endsWith('"'))
    ) {
      text = text.slice(1, -1);
    }
  }
  text = text.replace(/\r?\n+/g, " ; ").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}

export function trimCommandFailureTail(output) {
  const s = String(output ?? "").trim();
  if (!s) return null;
  const lines = s.split(/\r?\n/).filter((l) => l.trim());
  const tail = lines.slice(-6).join("\n");
  return tail.length <= MAX_CMD_OUTPUT_TAIL_CHARS ? tail : tail.slice(-MAX_CMD_OUTPUT_TAIL_CHARS);
}

function isPrimaryThread(state, threadId) {
  return !threadId || threadId === state.threadId || threadId === state.rootThreadId;
}

function upsertStreamItem(state, id, kind, patch = {}) {
  if (!state || !id) {
    return null;
  }
  let entry = state.streamItems.find((it) => it.id === id);
  if (!entry) {
    entry = {
      id,
      kind,
      phase: patch.phase ?? null,
      text: patch.text ?? "",
      status: patch.status ?? "streaming",
      exitCode: patch.exitCode ?? null,
      output: patch.output ?? null,
      files: patch.files ?? null,
      label: patch.label ?? null,
      _parts: kind === "reasoning" ? [] : null
    };
    state.streamItems.push(entry);
    if (state.streamItems.length > MAX_STREAM_ITEMS) {
      state.streamItems.splice(0, state.streamItems.length - MAX_STREAM_ITEMS);
    }
  } else {
    if (patch.phase !== undefined) entry.phase = patch.phase;
    if (patch.text !== undefined) entry.text = patch.text;
    if (patch.status !== undefined) entry.status = patch.status;
    if (patch.exitCode !== undefined) entry.exitCode = patch.exitCode;
    if (patch.output !== undefined) entry.output = patch.output;
    if (patch.files !== undefined) entry.files = patch.files;
    if (patch.label !== undefined) entry.label = patch.label;
  }
  return entry;
}

function removeEmptyStreamItem(state, id) {
  const idx = state.streamItems.findIndex((it) => it.id === id);
  if (idx !== -1 && !String(state.streamItems[idx].text ?? "").trim()) {
    state.streamItems.splice(idx, 1);
  }
}

function finalizeStreamItems(state) {
  for (let i = state.streamItems.length - 1; i >= 0; i -= 1) {
    const it = state.streamItems[i];
    const hasFiles = Array.isArray(it.files) && it.files.length > 0;
    if (!String(it.text ?? "").trim() && !hasFiles) {
      state.streamItems.splice(i, 1);
    } else if (it.status === "streaming" || it.status === "running") {
      it.status = "completed";
    }
  }
}

export function serializeStreamItems(items, { finalMessage = "", reviewText = "", isActive = false } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }
  const cleaned = [];
  for (const it of items) {
    const text = String(it?.text ?? "");
    const files = Array.isArray(it?.files) && it.files.length > 0 ? it.files.slice(0, 12) : null;
    if (!text.trim() && !files) continue;
    const status =
      (it.status === "streaming" || it.status === "running") && !isActive
        ? "completed"
        : (it.status || "completed");
    const rec = {
      id: it.id ?? null,
      kind: it.kind || "message",
      phase: it.phase ?? null,
      text,
      status
    };
    if (typeof it.exitCode === "number") rec.exitCode = it.exitCode;
    if (typeof it.output === "string" && it.output.trim()) rec.output = it.output;
    if (files) rec.files = files;
    if (typeof it.label === "string" && it.label.trim()) rec.label = it.label;
    cleaned.push(rec);
  }
  if (cleaned.length === 0) {
    return [];
  }
  // Avoid duplicating storage in state.json when a finished job only emitted one message identical to finalMessage/reviewText.
  if (!isActive && cleaned.length === 1 && cleaned[0].kind === "message") {
    const primaryText = String(reviewText || finalMessage || "").trim();
    if (primaryText && cleaned[0].text.trim() === primaryText) {
      return [];
    }
  }
  // Enforce a total char budget from newest backwards so the latest/final output stays intact.
  const kept = [];
  let remaining = MAX_STREAM_TOTAL_CHARS;
  for (let i = cleaned.length - 1; i >= 0 && kept.length < MAX_STREAM_ITEMS; i -= 1) {
    const entry = cleaned[i];
    const cost = entry.text.length + (entry.output ? entry.output.length : 0);
    if (cost <= remaining) {
      kept.push(entry);
      remaining -= cost;
    } else if (kept.length === 0) {
      kept.push({ ...entry, text: entry.text.slice(-remaining), output: undefined });
      break;
    } else {
      break;
    }
  }
  return kept.reverse();
}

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
  finalizeStreamItems(state);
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
  finalizeStreamItems(state);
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
  finalizeStreamItems(state);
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
    streamItems: [],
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
    if (isPrimaryThread(state, threadId)) {
      if (lifecycle === "started" || item.status === "inProgress") {
        state.pendingCollaborations.add(item.id);
      } else if (lifecycle === "completed") {
        state.pendingCollaborations.delete(item.id);
        scheduleInferredCompletion(state);
      }
      const receivers = item.receiverThreadIds ?? [];
      if (receivers.length === 1) {
        const subKey = `sub:${receivers[0]}`;
        const existing = state.streamItems.find((it) => it.id === subKey);
        const labeled = state.threadLabels.get(receivers[0]) || "";
        const targetText =
          labeled || (existing?.text && existing.text !== receivers[0] ? existing.text : receivers[0]);
        const failed = item.status === "failed";
        const isTerminalTool = item.tool === "close_agent" || item.tool === "wait";
        const st = failed
          ? "failed"
          : lifecycle === "completed" && isTerminalTool
            ? "completed"
            : existing?.status === "completed"
              ? "completed"
              : "running";
        upsertStreamItem(state, subKey, "subagent", { label: "子代理", text: targetText, status: st });
      } else if (receivers.length === 0 || item.tool === "spawn_agent") {
        const targetText =
          receivers.length > 0
            ? receivers.map((id) => labelForThread(state, id) ?? id).join(", ")
            : String(item.tool ?? "subagent");
        const st = lifecycle === "completed" ? (item.status === "failed" ? "failed" : "completed") : "running";
        upsertStreamItem(state, item.id || `sub_${state.streamItems.length + 1}`, "subagent", {
          label: "子代理",
          text: targetText,
          status: st
        });
      }
    }
    for (const receiverThreadId of item.receiverThreadIds ?? []) {
      registerThread(state, receiverThreadId);
    }
    return;
  }

  if (item.type === "subAgentActivity") {
    const subThreadId = item.agentThreadId ?? item.subAgentThreadId ?? null;
    const cleanPath = item.agentPath ? String(item.agentPath).replace(/^\/root\//, "") : null;
    if (subThreadId) {
      registerThread(state, subThreadId, {
        threadName: item.name ?? null,
        agentNickname: item.agentNickname ?? cleanPath,
        agentRole: item.agentRole ?? null
      });
    }
    if (isPrimaryThread(state, threadId)) {
      const id = subThreadId ? `sub:${subThreadId}` : (item.id || `sub_${state.streamItems.length + 1}`);
      const targetLabel = cleanPath || item.agentNickname || item.agentRole || item.name || subThreadId || "subagent";
      const st =
        item.kind === "completed"
          ? "completed"
          : item.kind === "failed"
            ? "failed"
            : item.kind
              ? "running"
              : lifecycle === "completed"
                ? "completed"
                : "running";
      upsertStreamItem(state, id, "subagent", { label: "子代理", text: targetLabel, status: st });
    }
    return;
  }

  if (item.type === "commandExecution") {
    if (isPrimaryThread(state, threadId)) {
      const id = item.id || `cmd_${state.streamItems.length + 1}`;
      const cmd = formatShellCommand(item.command) || "Running command";
      if (lifecycle === "started") {
        upsertStreamItem(state, id, "command", { text: cmd, status: "running" });
      } else {
        const exitCode = typeof item.exitCode === "number" ? item.exitCode : null;
        const failed = (exitCode !== null && exitCode !== 0) || item.status === "failed";
        upsertStreamItem(state, id, "command", {
          text: cmd,
          status: failed ? "failed" : "completed",
          exitCode,
          output: failed ? trimCommandFailureTail(item.aggregatedOutput) : null
        });
      }
    }
    return;
  }

  if (item.type === "mcpToolCall" || item.type === "dynamicToolCall" || item.type === "webSearch") {
    if (isPrimaryThread(state, threadId)) {
      const id = item.id || `tool_${state.streamItems.length + 1}`;
      const label = item.type === "webSearch" ? "检索" : "工具";
      const text =
        item.type === "webSearch"
          ? shorten(item.query, 140) || "Web search"
          : item.type === "mcpToolCall"
            ? `${item.server}/${item.tool}`
            : String(item.tool ?? "tool");
      const status =
        lifecycle === "started" ? "running" : item.status === "failed" ? "failed" : "completed";
      upsertStreamItem(state, id, "tool", { label, text, status });
    }
    return;
  }

  if (item.type === "agentMessage") {
    if (isPrimaryThread(state, threadId)) {
      const id = item.id || `msg_${state.streamItems.length + 1}`;
      if (lifecycle === "started") {
        upsertStreamItem(state, id, "message", {
          phase: item.phase ?? null,
          text: typeof item.text === "string" ? item.text : "",
          status: "streaming"
        });
      } else {
        const prev = state.streamItems.find((it) => it.id === id);
        const text = typeof item.text === "string" && item.text ? item.text : (prev?.text ?? "");
        const phase = item.phase ?? prev?.phase ?? null;
        if (text.trim()) {
          upsertStreamItem(state, id, "message", { phase, text, status: "completed" });
        } else {
          removeEmptyStreamItem(state, id);
        }
      }
      if (item.text) {
        state.lastAgentMessage = item.text;
        if (lifecycle === "completed" && item.phase === "final_answer") {
          state.finalAnswerSeen = true;
          scheduleInferredCompletion(state);
        }
      }
    }
    return;
  }

  if (item.type === "reasoning") {
    if (isPrimaryThread(state, threadId)) {
      const id = item.id || `rs_${state.streamItems.length + 1}`;
      const summaryText = Array.isArray(item.summary)
        ? item.summary.map((s) => String(s ?? "").trim()).filter(Boolean).join("\n\n")
        : "";
      if (lifecycle === "started") {
        upsertStreamItem(state, id, "reasoning", { text: summaryText, status: "streaming" });
      } else {
        const prev = state.streamItems.find((it) => it.id === id);
        const text = summaryText || (prev?.text ?? "");
        if (text.trim()) {
          upsertStreamItem(state, id, "reasoning", { text, status: "completed" });
        } else {
          removeEmptyStreamItem(state, id);
        }
      }
    }
    return;
  }

  if (item.type === "plan") {
    if (isPrimaryThread(state, threadId)) {
      const id = item.id || `plan_${state.streamItems.length + 1}`;
      const prev = state.streamItems.find((it) => it.id === id);
      const text = typeof item.text === "string" && item.text ? item.text : (prev?.text ?? "");
      if (lifecycle === "started") {
        upsertStreamItem(state, id, "plan", { text, status: "streaming" });
      } else if (text.trim()) {
        upsertStreamItem(state, id, "plan", { text, status: "completed" });
      } else {
        removeEmptyStreamItem(state, id);
      }
    }
    return;
  }

  if (item.type === "exitedReviewMode") {
    state.reviewText = item.review ?? "";
    return;
  }

  if (item.type === "fileChange") {
    if (lifecycle === "completed") {
      state.fileChanges.push(item);
    }
    if (isPrimaryThread(state, threadId)) {
      const id = item.id || `fc_${state.streamItems.length + 1}`;
      const files = (item.changes ?? []).map((c) => c?.path).filter(Boolean);
      const status = lifecycle === "started" ? "running" : item.status === "failed" ? "failed" : "completed";
      upsertStreamItem(state, id, "file_change", {
        label: "修改文件",
        text: files.join(", ") || `${(item.changes ?? []).length} 个文件`,
        files,
        status
      });
    }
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
        state.onProgress?.({ message: null, phase: state.phase, streamDelta: true });
      } else if (
        isPrimaryThread(state, msgThreadId) &&
        (message.params?.item?.type === "reasoning" || message.params?.item?.type === "plan")
      ) {
        state.onProgress?.({ message: null, phase: state.phase, streamDelta: true });
      }
      break;
    }

    case "item/agentMessage/delta": {
      const delta = typeof message.params?.delta === "string" ? message.params.delta : "";
      const itemId = message.params?.itemId;
      if (delta && itemId && isPrimaryThread(state, msgThreadId)) {
        const entry = upsertStreamItem(state, itemId, "message", { status: "streaming" });
        if (entry) {
          entry.text += delta;
          state.lastAgentMessage = entry.text;
          state.onProgress?.({ message: null, phase: state.phase, streamDelta: true });
        }
      }
      break;
    }

    case "item/reasoning/summaryPartAdded": {
      const itemId = message.params?.itemId;
      const idx = Number.isInteger(message.params?.summaryIndex) ? message.params.summaryIndex : 0;
      if (itemId && isPrimaryThread(state, msgThreadId)) {
        const entry = upsertStreamItem(state, itemId, "reasoning", { status: "streaming" });
        if (entry) {
          if (!Array.isArray(entry._parts)) entry._parts = [];
          if (entry._parts[idx] === undefined) entry._parts[idx] = "";
        }
      }
      break;
    }

    case "item/reasoning/summaryTextDelta": {
      const delta = typeof message.params?.delta === "string" ? message.params.delta : "";
      const itemId = message.params?.itemId;
      const idx = Number.isInteger(message.params?.summaryIndex) ? message.params.summaryIndex : 0;
      if (delta && itemId && isPrimaryThread(state, msgThreadId)) {
        const entry = upsertStreamItem(state, itemId, "reasoning", { status: "streaming" });
        if (entry) {
          if (!Array.isArray(entry._parts)) entry._parts = [];
          entry._parts[idx] = (entry._parts[idx] ?? "") + delta;
          entry.text = entry._parts.map((p) => String(p ?? "").trim()).filter(Boolean).join("\n\n");
          state.onProgress?.({ message: null, phase: state.phase, streamDelta: true });
        }
      }
      break;
    }

    case "item/plan/delta": {
      const delta = typeof message.params?.delta === "string" ? message.params.delta : "";
      const itemId = message.params?.itemId;
      if (delta && itemId && isPrimaryThread(state, msgThreadId)) {
        const entry = upsertStreamItem(state, itemId, "plan", { status: "streaming" });
        if (entry) {
          entry.text += delta;
          state.onProgress?.({ message: null, phase: state.phase, streamDelta: true });
        }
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
      upsertStreamItem(state, `err_${Date.now()}`, "error", {
        label: "错误",
        text: errorSummary,
        status: "failed"
      });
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
