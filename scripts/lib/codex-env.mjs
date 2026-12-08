import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { binaryAvailable } from "./process.mjs";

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

const tomlDefaultsCache = { path: "", mtimeMs: 0, size: 0, defaults: null };

export function readTomlDefaults(
  configPath = process.env.CODEX_CONFIG_PATH ?? path.join(resolveCodexHomeDir(), "config.toml")
) {
  try {
    const stat = fs.statSync(configPath);
    if (
      tomlDefaultsCache.path === configPath &&
      tomlDefaultsCache.mtimeMs === stat.mtimeMs &&
      tomlDefaultsCache.size === stat.size &&
      tomlDefaultsCache.defaults
    ) {
      return { ...tomlDefaultsCache.defaults };
    }
    const defaults = { model: null, effort: null, serviceTier: null, modelProvider: null };
    const raw = fs.readFileSync(configPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) {
        break;
      }
      const mModel = trimmed.match(/^model\s*=\s*"([^"]+)"/);
      if (mModel) defaults.model = mModel[1];
      const mEff = trimmed.match(/^model_reasoning_effort\s*=\s*"([^"]+)"/);
      if (mEff) defaults.effort = mEff[1];
      const mTier = trimmed.match(/^service_tier\s*=\s*"([^"]+)"/);
      if (mTier) defaults.serviceTier = mTier[1];
      const mProv = trimmed.match(/^model_provider\s*=\s*"([^"]+)"/);
      if (mProv) defaults.modelProvider = mProv[1];
    }
    tomlDefaultsCache.path = configPath;
    tomlDefaultsCache.mtimeMs = stat.mtimeMs;
    tomlDefaultsCache.size = stat.size;
    tomlDefaultsCache.defaults = defaults;
    return { ...defaults };
  } catch {
    return { model: null, effort: null, serviceTier: null, modelProvider: null };
  }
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

const sessionIndexCache = { path: "", mtimeMs: 0, size: 0, titles: new Map() };

export function readCodexSessionTitles(codexConfigPath = undefined) {
  const indexPath = path.join(resolveCodexHomeDir(codexConfigPath), "session_index.jsonl");
  try {
    const stat = fs.statSync(indexPath);
    if (
      sessionIndexCache.path === indexPath &&
      sessionIndexCache.mtimeMs === stat.mtimeMs &&
      sessionIndexCache.size === stat.size
    ) {
      return sessionIndexCache.titles;
    }
    const raw = fs.readFileSync(indexPath, "utf8");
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
    sessionIndexCache.path = indexPath;
    sessionIndexCache.mtimeMs = stat.mtimeMs;
    sessionIndexCache.size = stat.size;
    sessionIndexCache.titles = titles;
    return titles;
  } catch {
    return new Map();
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

const modelsFileCache = { path: "", mtimeMs: 0, size: 0, models: null };

export function readLocalModelsCache(codexConfigPath = undefined) {
  const cachePath = path.join(resolveCodexHomeDir(codexConfigPath), "models_cache.json");
  try {
    const stat = fs.statSync(cachePath);
    if (
      modelsFileCache.path === cachePath &&
      modelsFileCache.mtimeMs === stat.mtimeMs &&
      modelsFileCache.size === stat.size &&
      Array.isArray(modelsFileCache.models)
    ) {
      return modelsFileCache.models;
    }
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    const models = normalizeModelList(parsed);
    modelsFileCache.path = cachePath;
    modelsFileCache.mtimeMs = stat.mtimeMs;
    modelsFileCache.size = stat.size;
    modelsFileCache.models = models;
    return models;
  } catch {
    return null;
  }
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
