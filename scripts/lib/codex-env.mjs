import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { binaryAvailable } from "./process.mjs";
import { formatShellCommand, serializeStreamItems } from "./turn-capture.mjs";

const BUILTIN_PROVIDER_LABELS = new Map([
  ["openai", "OpenAI"],
  ["ollama", "Ollama"],
  ["lmstudio", "LM Studio"]
]);

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    if (process.platform === "win32") {
      return true;
    }
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function compareSemverDesc(a, b) {
  const parse = (ver) =>
    String(ver)
      .replace(/^v/i, "")
      .split(/[.-]/)
      .slice(0, 3)
      .map((part) => Number.parseInt(part, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pb[i] !== pa[i]) {
      return pb[i] - pa[i];
    }
  }
  return String(b).localeCompare(String(a));
}

function collectCandidatePaths() {
  const home = os.homedir();
  const exe = process.platform === "win32" ? "codex.exe" : "codex";
  const candidates = [];

  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    candidates.push(path.join(dir, exe));
    if (process.platform === "win32") {
      candidates.push(path.join(dir, "codex.cmd"));
    }
  }

  const commonDirs = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(home, ".local", "bin"),
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".codex", "packages", "standalone", "current", "bin"),
    path.join(home, ".volta", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".cargo", "bin"),
    "/Applications/Codex.app/Contents/Resources",
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS"
  ];

  for (const dir of commonDirs) {
    candidates.push(path.join(dir, exe));
  }

  if (process.platform === "win32") {
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin", "codex.exe"));
    }
    if (process.env.APPDATA) {
      candidates.push(path.join(process.env.APPDATA, "npm", "codex.cmd"));
    }
  }

  // Probe latest nvm node version if present.
  const nvmDir = path.join(home, ".nvm", "versions", "node");
  if (fs.existsSync(nvmDir)) {
    try {
      const versions = fs.readdirSync(nvmDir).sort(compareSemverDesc);
      for (const ver of versions.slice(0, 5)) {
        candidates.push(path.join(nvmDir, ver, "bin", exe));
      }
    } catch {
      // Ignore unreadable nvm directory.
    }
  }

  return [...new Set(candidates)];
}

export function resolveCodexBinary(overridePath = null) {
  for (const raw of [overridePath, process.env.CODEX_BIN]) {
    const candidate = typeof raw === "string" ? raw.trim() : "";
    if (candidate) {
      const resolved = path.resolve(candidate);
      return isExecutableFile(resolved) ? resolved : candidate;
    }
  }

  for (const candidate of collectCandidatePaths()) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

export function getCodexAvailability(cwd = process.cwd(), options = {}) {
  const binaryPath = resolveCodexBinary(options.codexBin ?? null);
  if (!binaryPath) {
    return {
      available: false,
      binaryPath: null,
      version: null,
      detail: "Codex CLI binary not found in CODEX_BIN, PATH, or common install locations. Install with `npm install -g @openai/codex` or set CODEX_BIN."
    };
  }

  const versionStatus = binaryAvailable(binaryPath, ["--version"], { cwd, env: options.env });
  if (!versionStatus.available) {
    return {
      available: false,
      binaryPath,
      version: null,
      detail: versionStatus.detail
    };
  }

  const appServerStatus = binaryAvailable(binaryPath, ["app-server", "--help"], { cwd, env: options.env });
  if (!appServerStatus.available) {
    return {
      available: false,
      binaryPath,
      version: versionStatus.detail,
      detail: `${versionStatus.detail}; \`codex app-server\` is unavailable: ${appServerStatus.detail}`
    };
  }

  return {
    available: true,
    binaryPath,
    version: versionStatus.detail,
    detail: versionStatus.detail
  };
}

export function buildAppServerAuthStatus(accountResponse, configResponse) {
  const account = accountResponse?.account ?? null;
  const requiresOpenaiAuth =
    typeof accountResponse?.requiresOpenaiAuth === "boolean" ? accountResponse.requiresOpenaiAuth : null;
  const config = configResponse?.config;
  const providerId = typeof config?.model_provider === "string" && config.model_provider.trim()
    ? config.model_provider.trim()
    : null;
  const defaultModel = typeof config?.model === "string" && config.model.trim() ? config.model.trim() : null;
  const defaultReasoningEffort =
    typeof config?.model_reasoning_effort === "string" && config.model_reasoning_effort.trim()
      ? config.model_reasoning_effort.trim()
      : null;
  const defaultServiceTier =
    typeof config?.service_tier === "string" && config.service_tier.trim()
      ? config.service_tier.trim()
      : null;
  const providerLabel = BUILTIN_PROVIDER_LABELS.get(providerId) ?? providerId ?? "The active provider";
  const result = (loggedIn, authMethod, detail, provider = providerId) => ({
    loggedIn,
    authMethod,
    provider,
    defaultModel,
    defaultReasoningEffort,
    defaultServiceTier,
    detail
  });

  if (account?.type === "chatgpt") {
    const email = typeof account.email === "string" && account.email.trim() ? account.email.trim() : null;
    return result(true, "chatgpt", email ? `ChatGPT login active for ${email}` : "ChatGPT login active");
  }
  if (account?.type === "apiKey") {
    return result(true, "apiKey", "API key configured");
  }
  if (account?.type === "amazonBedrock") {
    return result(true, "amazonBedrock", "Amazon Bedrock credentials configured", providerId ?? "amazon-bedrock");
  }
  if (account?.type === "gcp") {
    return result(true, "gcp", "Google Cloud (GCP) credentials configured", providerId ?? "gcp");
  }
  if (requiresOpenaiAuth === false) {
    return result(true, "provider", `${providerLabel} is configured without OpenAI login`);
  }
  return result(false, null, `${providerLabel} requires authentication; run \`codex login\`.`);
}

export function resolveCodexHomeDir(codexConfigPath = undefined) {
  if (codexConfigPath) {
    return path.dirname(codexConfigPath);
  }
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

function readCachedFile(cache, filePath, parse, fallback) {
  try {
    const stat = fs.statSync(filePath);
    if (
      cache.loaded &&
      cache.path === filePath &&
      cache.mtimeMs === stat.mtimeMs &&
      cache.size === stat.size
    ) {
      return cache.value;
    }
    const value = parse(fs.readFileSync(filePath, "utf8"));
    cache.path = filePath;
    cache.mtimeMs = stat.mtimeMs;
    cache.size = stat.size;
    cache.value = value;
    cache.loaded = true;
    return value;
  } catch {
    return typeof fallback === "function" ? fallback() : fallback;
  }
}

const tomlDefaultsCache = { path: "", mtimeMs: 0, size: 0, value: null, loaded: false };

export function readTomlDefaults(
  configPath = process.env.CODEX_CONFIG_PATH ?? path.join(resolveCodexHomeDir(), "config.toml")
) {
  const empty = () => ({ model: null, effort: null, serviceTier: null, modelProvider: null });
  const defaults = readCachedFile(
    tomlDefaultsCache,
    configPath,
    (raw) => {
      const parsed = empty();
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith("[")) {
          break;
        }
        const mModel = trimmed.match(/^model\s*=\s*"([^"]+)"/);
        if (mModel) parsed.model = mModel[1];
        const mEff = trimmed.match(/^model_reasoning_effort\s*=\s*"([^"]+)"/);
        if (mEff) parsed.effort = mEff[1];
        const mTier = trimmed.match(/^service_tier\s*=\s*"([^"]+)"/);
        if (mTier) parsed.serviceTier = mTier[1];
        const mProv = trimmed.match(/^model_provider\s*=\s*"([^"]+)"/);
        if (mProv) parsed.modelProvider = mProv[1];
      }
      return parsed;
    },
    empty
  );
  return { ...defaults };
}

export function readLocalAuthPresence(codexConfigPath = undefined, defaults = {}) {
  const authPath = path.join(resolveCodexHomeDir(codexConfigPath), "auth.json");
  try {
    const stat = fs.statSync(authPath);
    if (stat.isFile() && stat.size > 2) {
      return {
        loggedIn: true,
        authMethod: "local",
        provider: defaults.modelProvider || "openai",
        detail: "local auth.json present"
      };
    }
  } catch {
    // No auth.json on disk.
  }
  if (process.env.OPENAI_API_KEY || (defaults.modelProvider && defaults.modelProvider !== "openai")) {
    return {
      loggedIn: true,
      authMethod: "env",
      provider: defaults.modelProvider || "openai",
      detail: "env/provider configured"
    };
  }
  return null;
}

export function cleanNativeThreadName(raw) {
  const s = String(raw ?? "").trim();
  if (!s) {
    return "";
  }
  return s.replace(/^Codex Bridge Task:\s*/i, "").trim();
}

const sessionIndexCache = { path: "", mtimeMs: 0, size: 0, value: new Map(), loaded: false };

export function readCodexSessionTitles(codexConfigPath = undefined) {
  const indexPath = path.join(resolveCodexHomeDir(codexConfigPath), "session_index.jsonl");
  return readCachedFile(
    sessionIndexCache,
    indexPath,
    (raw) => {
      const titles = new Map();
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          const id = typeof obj?.id === "string" ? obj.id.trim() : "";
          const name = cleanNativeThreadName(obj?.thread_name);
          if (id && name) {
            titles.set(id, name);
          }
        } catch {
          // Skip malformed JSONL line.
        }
      }
      return titles;
    },
    () => new Map()
  );
}

const rolloutPathCache = new Map(); // `${sessionsDir}:${threadId}` -> filePath | null
const rolloutStreamCache = new Map(); // `${filePath}:${turnId}` -> { mtimeMs, size, items }

function findRolloutPathForThread(sessionsDir, threadId, startedAt) {
  const cacheKey = `${sessionsDir}:${threadId}`;
  const cached = rolloutPathCache.get(cacheKey);
  if (cached && fs.existsSync(cached)) {
    return cached;
  }
  const suffix = `-${threadId}.jsonl`;
  const candidateDirs = [];
  const baseMs = startedAt ? Date.parse(startedAt) : Date.now();
  const anchorMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  for (const offsetDays of [0, -1, 1]) {
    const d = new Date(anchorMs + offsetDays * 86_400_000);
    const yyyy = String(d.getFullYear());
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    candidateDirs.push(path.join(sessionsDir, yyyy, mm, dd));
  }
  for (const dir of [...new Set(candidateDirs)]) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name.endsWith(suffix)) {
          const full = path.join(dir, name);
          if (rolloutPathCache.size > 300) rolloutPathCache.clear();
          rolloutPathCache.set(cacheKey, full);
          return full;
        }
      }
    } catch {
      // Directory for that date does not exist.
    }
  }
  return null;
}

function parseRolloutItemCompleted(item) {
  if (!item || typeof item !== "object") return null;
  const type = String(item.type ?? "");
  const id = item.id ?? null;
  if (type === "AgentMessage" || type === "agentMessage") {
    const text = Array.isArray(item.content)
      ? item.content.map((c) => c?.text ?? "").join("")
      : String(item.text ?? "");
    if (!text.trim()) return null;
    return { id, kind: "message", phase: item.phase ?? null, text, status: "completed" };
  }
  if (type === "Reasoning" || type === "reasoning") {
    const summaryArr = Array.isArray(item.summary_text)
      ? item.summary_text
      : Array.isArray(item.summary)
        ? item.summary
        : [];
    const text = summaryArr.map((s) => String(s ?? "").trim()).filter(Boolean).join("\n\n");
    if (!text) return null;
    return { id, kind: "reasoning", phase: null, text, status: "completed" };
  }
  if (type === "Plan" || type === "plan") {
    const text = String(item.text ?? "").trim();
    if (!text) return null;
    return { id, kind: "plan", phase: null, text, status: "completed" };
  }
  if (type === "CommandExecution" || type === "commandExecution") {
    const cmd = formatShellCommand(item.command);
    if (!cmd) return null;
    const exitCode = typeof item.exit_code === "number"
      ? item.exit_code
      : (typeof item.exitCode === "number" ? item.exitCode : null);
    const failed = (exitCode !== null && exitCode !== 0) || item.status === "failed";
    const rawOut = String(item.aggregated_output ?? item.aggregatedOutput ?? "").trim();
    const tail = failed && rawOut ? rawOut.split(/\r?\n/).filter((l) => l.trim()).slice(-6).join("\n").slice(-600) : null;
    return {
      id,
      kind: "command",
      phase: null,
      text: cmd,
      status: failed ? "failed" : "completed",
      exitCode,
      output: tail
    };
  }
  if (type === "FileChange" || type === "fileChange") {
    const files = (item.changes ?? []).map((c) => c?.path).filter(Boolean);
    if (files.length === 0) return null;
    return {
      id,
      kind: "file_change",
      phase: null,
      label: "修改文件",
      text: files.join(", "),
      files,
      status: item.status === "failed" ? "failed" : "completed"
    };
  }
  if (type === "SubAgentActivity" || type === "subAgentActivity") {
    const labelTarget = item.agent_path || item.agentPath || item.agent_nickname || item.agentNickname || item.agent_thread_id || item.agentThreadId || "";
    if (!labelTarget) return null;
    return {
      id,
      kind: "subagent",
      phase: null,
      label: "子代理",
      text: String(labelTarget),
      status: item.kind === "completed" ? "completed" : "running"
    };
  }
  if (type === "WebSearch" || type === "webSearch") {
    const q = String(item.query ?? "").trim();
    if (!q) return null;
    return { id, kind: "tool", phase: null, label: "检索", text: q, status: "completed" };
  }
  if (type === "McpToolCall" || type === "mcpToolCall" || type === "DynamicToolCall" || type === "dynamicToolCall") {
    const name = item.server ? `${item.server}/${item.tool}` : String(item.tool ?? "");
    if (!name) return null;
    return {
      id,
      kind: "tool",
      phase: null,
      label: "工具",
      text: name,
      status: item.status === "failed" ? "failed" : "completed"
    };
  }
  return null;
}

export function readCodexRolloutStreamItems(
  threadId,
  { turnId = null, startedAt = null, codexConfigPath = undefined, isActive = false, finalMessage = "", reviewText = "" } = {}
) {
  if (!threadId || typeof threadId !== "string") {
    return [];
  }
  const sessionsDir = path.join(resolveCodexHomeDir(codexConfigPath), "sessions");
  const rolloutPath = findRolloutPathForThread(sessionsDir, threadId, startedAt);
  if (!rolloutPath) {
    return [];
  }
  try {
    const stat = fs.statSync(rolloutPath);
    const cacheKey = `${rolloutPath}:${turnId || ""}:${isActive ? "1" : "0"}`;
    const hit = rolloutStreamCache.get(cacheKey);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      return hit.items;
    }

    const raw = fs.readFileSync(rolloutPath, "utf8");
    const lines = raw.split(/\r?\n/);
    const byTurn = new Map();
    let lastTurnKey = "__default__";

    for (const line of lines) {
      if (!line || (!line.includes("item_completed") && !line.includes("task_started"))) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj?.type !== "event_msg" || !obj.payload) continue;
      if (obj.payload.type === "task_started") {
        const tid = obj.payload.turn_attribution?.turn_id || obj.payload.turn_id;
        if (tid) lastTurnKey = tid;
        continue;
      }
      if (obj.payload.type !== "item_completed") continue;
      const itemTurnId = obj.payload.turn_id || lastTurnKey;
      if (turnId && itemTurnId !== turnId) continue;
      const parsed = parseRolloutItemCompleted(obj.payload.item);
      if (!parsed) continue;
      if (!byTurn.has(itemTurnId)) byTurn.set(itemTurnId, []);
      const arr = byTurn.get(itemTurnId);
      // Merge subagent updates sharing the same agent path/id without duplicating spam.
      const existingIdx = parsed.id ? arr.findIndex((x) => x.id && x.id === parsed.id) : -1;
      if (existingIdx !== -1) {
        arr[existingIdx] = parsed;
      } else {
        arr.push(parsed);
      }
    }

    const chosen = turnId
      ? (byTurn.get(turnId) ?? [])
      : (byTurn.get(lastTurnKey) ?? [...byTurn.values()].pop() ?? []);
    const items = serializeStreamItems(chosen, { finalMessage, reviewText, isActive });

    if (rolloutStreamCache.size > 120) rolloutStreamCache.clear();
    rolloutStreamCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, items });
    return items;
  } catch {
    return [];
  }
}

export function normalizeModelList(response) {
  const items = Array.isArray(response?.data)
    ? response.data
    : Array.isArray(response?.models)
      ? response.models
      : [];
  const result = [];
  for (const item of items) {
    if (item?.visibility === "hide") {
      continue;
    }
    const id = String(item?.id || item?.slug || item?.model || "").trim();
    if (!id) {
      continue;
    }
    const rawEfforts = Array.isArray(item.supportedReasoningEfforts)
      ? item.supportedReasoningEfforts
      : Array.isArray(item.supported_reasoning_levels)
        ? item.supported_reasoning_levels
        : [];
    const efforts = rawEfforts
      .map((e) => (typeof e === "string" ? e : (e?.reasoningEffort || e?.effort || "")))
      .filter((e) => typeof e === "string" && e.trim());
    result.push({
      id,
      displayName: String(item.displayName || item.display_name || id).trim(),
      defaultReasoningEffort: String(item.defaultReasoningEffort || item.default_reasoning_level || "").trim() || null,
      supportedReasoningEfforts: [...new Set(efforts)]
    });
  }
  return result;
}

const modelsFileCache = { path: "", mtimeMs: 0, size: 0, value: null, loaded: false };

export function readLocalModelsCache(codexConfigPath = undefined) {
  const cachePath = path.join(resolveCodexHomeDir(codexConfigPath), "models_cache.json");
  return readCachedFile(
    modelsFileCache,
    cachePath,
    (raw) => normalizeModelList(JSON.parse(raw)),
    null
  );
}

function normalizeRateWindow(rawWindow) {
  if (!rawWindow || typeof rawWindow !== "object") {
    return null;
  }
  const usedPercent = Number(rawWindow.usedPercent ?? rawWindow.used_percent);
  if (!Number.isFinite(usedPercent)) {
    return null;
  }
  const clampedUsed = Math.max(0, Math.min(100, Math.round(usedPercent)));
  const windowDurationMins = Number(rawWindow.windowDurationMins ?? rawWindow.window_duration_mins);
  const resetsAt = Number(rawWindow.resetsAt ?? rawWindow.resets_at);
  return {
    usedPercent: clampedUsed,
    remainingPercent: Math.max(0, 100 - clampedUsed),
    windowDurationMins: Number.isFinite(windowDurationMins) ? windowDurationMins : null,
    resetsAt: Number.isFinite(resetsAt) ? resetsAt : null
  };
}

export function normalizeRateLimits(response) {
  if (!response || typeof response !== "object") {
    return null;
  }
  const bucket =
    response.rateLimits && typeof response.rateLimits === "object"
      ? response.rateLimits
      : response.rate_limits && typeof response.rate_limits === "object"
        ? response.rate_limits
        : response;
  const primary = normalizeRateWindow(bucket.primary);
  const secondary = normalizeRateWindow(bucket.secondary);
  const rawCredits = bucket.credits && typeof bucket.credits === "object" ? bucket.credits : null;
  const credits = rawCredits
    ? {
        hasCredits: Boolean(rawCredits.hasCredits),
        unlimited: Boolean(rawCredits.unlimited),
        balance: rawCredits.balance != null ? String(rawCredits.balance) : null
      }
    : null;
  const resetCreditsAvailable = Number(response.rateLimitResetCredits?.availableCount);

  if (!primary && !secondary && !credits && !bucket.planType) {
    return null;
  }

  return {
    planType: typeof bucket.planType === "string" ? bucket.planType : null,
    ordinaryUsageAllowed:
      typeof response.ordinaryUsageAllowed === "boolean" ? response.ordinaryUsageAllowed : null,
    spendControlReached:
      typeof bucket.spendControlReached === "boolean" ? bucket.spendControlReached : null,
    primary,
    secondary,
    credits,
    resetCreditsAvailable: Number.isFinite(resetCreditsAvailable) ? resetCreditsAvailable : 0
  };
}

function withTimeout(promise, timeoutMs) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
    })
  ]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}

export async function getCodexModelsAndLimitsFromClient(client, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 3_000;
  const [modelsRes, limitsRes] = await Promise.allSettled([
    withTimeout(client.request("model/list", {}), timeoutMs),
    withTimeout(client.request("account/rateLimits/read", {}), timeoutMs)
  ]);

  const models = modelsRes.status === "fulfilled" ? normalizeModelList(modelsRes.value) : null;
  const rateLimits = limitsRes.status === "fulfilled" ? normalizeRateLimits(limitsRes.value) : null;
  return {
    models,
    rateLimits,
    modelsError: modelsRes.status === "rejected" ? String(modelsRes.reason?.message ?? modelsRes.reason) : null,
    rateLimitsError: limitsRes.status === "rejected" ? String(limitsRes.reason?.message ?? limitsRes.reason) : null
  };
}

export async function getCodexAuthStatusFromClient(client, cwd) {
  try {
    const accountResponse = await client.request("account/read", { refreshToken: false });
    const configResponse = await client.request("config/read", { includeLayers: false, cwd });
    return buildAppServerAuthStatus(accountResponse, configResponse);
  } catch (error) {
    return {
      loggedIn: false,
      authMethod: null,
      provider: null,
      defaultModel: null,
      defaultReasoningEffort: null,
      defaultServiceTier: null,
      detail: error instanceof Error ? error.message : String(error)
    };
  }
}
