#!/usr/bin/env node

import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { MuxAppServerClient } from "../../scripts/lib/app-server-mux.mjs";
import {
  getCodexAuthStatusFromClient,
  getCodexAvailability,
  getCodexModelsAndLimitsFromClient,
  resolveCodexBinary
} from "../../scripts/lib/codex-env.mjs";
import { enqueueControlCommand, waitForControlAck } from "../../scripts/lib/control-queue.mjs";
import { CodexJobManager } from "../../scripts/lib/job-manager.mjs";
import { listKnownProjects } from "../../scripts/lib/projects.mjs";
import { isMainModule } from "../../scripts/lib/process.mjs";
import {
  getConfig,
  getJob,
  isJobActive,
  listJobs,
  listJobsByConversation,
  normalizePersistedJob,
  readLogTail,
  setConfig,
  updateThreadNameInWorkspace,
  upsertJob
} from "../../scripts/lib/state-store.mjs";
import { canonicalizePath, resolveWorkspaceRoot } from "../../scripts/lib/workspace.mjs";
import { removeIsolatedWorktree } from "../../scripts/lib/worktree.mjs";

export const CONSOLE_API_VERSION = "2026.12.08-v2";

const HTML_PATH = new URL("./index.html", import.meta.url);
const MAX_DIFF_BYTES = 128 * 1024;
const MAX_UNTRACKED_PREVIEW_BYTES = 16 * 1024;
const PROBE_CACHE_TTL_MS = 300_000;
const WORKING_TREE_CACHE_TTL_MS = 10_000;
const PROJECTS_CACHE_TTL_MS = 5_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_500;

function readHtml() {
  return fs.readFileSync(HTML_PATH, "utf8");
}

function normalizeWorkspaceInput(raw) {
  let s = String(raw ?? "").trim();
  if (!s) {
    return "";
  }
  if (s.startsWith("file://")) {
    try {
      s = decodeURIComponent(new URL(s).pathname);
      if (process.platform === "win32" && /^\/[A-Za-z]:/.test(s)) {
        s = s.slice(1);
      }
    } catch {
      return "";
    }
  }
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    s = path.join(os.homedir(), s.slice(2));
  }
  try {
    const resolved = path.resolve(s);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return resolveWorkspaceRoot(resolved);
    }
  } catch {
    // Ignore non-existent paths.
  }
  return "";
}

const tomlCache = { path: "", mtimeMs: 0, size: 0, defaults: null };

function readTomlDefaults(configPath = process.env.CODEX_CONFIG_PATH ?? path.join(os.homedir(), ".codex", "config.toml")) {
  try {
    const stat = fs.statSync(configPath);
    if (tomlCache.path === configPath && tomlCache.mtimeMs === stat.mtimeMs && tomlCache.size === stat.size && tomlCache.defaults) {
      return { ...tomlCache.defaults };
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
    tomlCache.path = configPath;
    tomlCache.mtimeMs = stat.mtimeMs;
    tomlCache.size = stat.size;
    tomlCache.defaults = defaults;
    return { ...defaults };
  } catch {
    return { model: null, effort: null, serviceTier: null, modelProvider: null };
  }
}

const modelsFileCache = { path: "", mtimeMs: 0, size: 0, models: null };

export function readLocalModelsCache(codexConfigPath = undefined) {
  const codexDir = codexConfigPath
    ? path.dirname(codexConfigPath)
    : (process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  const cachePath = path.join(codexDir, "models_cache.json");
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
    const items = Array.isArray(parsed?.models) ? parsed.models : (Array.isArray(parsed?.data) ? parsed.data : []);
    const models = [];
    for (const item of items) {
      if (item?.visibility === "hide") continue;
      const id = String(item?.slug || item?.id || item?.model || "").trim();
      if (!id) continue;
      const rawEfforts = Array.isArray(item.supported_reasoning_levels)
        ? item.supported_reasoning_levels
        : (Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts : []);
      const efforts = rawEfforts
        .map((e) => (typeof e === "string" ? e : (e?.effort || e?.reasoningEffort || "")))
        .filter((e) => typeof e === "string" && e.trim());
      models.push({
        id,
        displayName: String(item.display_name || item.displayName || id).trim(),
        defaultReasoningEffort: String(item.default_reasoning_level || item.defaultReasoningEffort || "").trim() || null,
        supportedReasoningEfforts: [...new Set(efforts)]
      });
    }
    modelsFileCache.path = cachePath;
    modelsFileCache.mtimeMs = stat.mtimeMs;
    modelsFileCache.size = stat.size;
    modelsFileCache.models = models;
    return models;
  } catch {
    return null;
  }
}

function readLocalAuthPresence(codexConfigPath = undefined, defaults = {}) {
  const codexDir = codexConfigPath
    ? path.dirname(codexConfigPath)
    : (process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  const authPath = path.join(codexDir, "auth.json");
  try {
    const stat = fs.statSync(authPath);
    if (stat.isFile() && stat.size > 2) {
      return { loggedIn: true, authMethod: "local", provider: defaults.modelProvider || "openai", detail: "local auth.json present" };
    }
  } catch {
    // No auth.json on disk.
  }
  if (process.env.OPENAI_API_KEY || (defaults.modelProvider && defaults.modelProvider !== "openai")) {
    return { loggedIn: true, authMethod: "env", provider: defaults.modelProvider || "openai", detail: "env/provider configured" };
  }
  return null;
}

function runGitAsync(cwd, args, maxBuffer = 2 * 1024 * 1024) {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, encoding: "utf8", timeout: 3500, maxBuffer },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, stdout: stdout || "", stderr: stderr || "" });
        } else {
          resolve({ ok: true, stdout: stdout || "" });
        }
      }
    );
  });
}

function hasDotGitMarker(targetDir) {
  try {
    fs.lstatSync(path.join(targetDir, ".git"));
    return true;
  } catch {
    return false;
  }
}

function parsePorcelainPaths(stdout) {
  const filePaths = [];
  for (const rawLine of (stdout || "").split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    let fp = rawLine.slice(3).trim();
    if (fp.includes(" -> ")) fp = fp.split(" -> ").pop().trim();
    if (fp.startsWith('"') && fp.endsWith('"')) {
      try { fp = JSON.parse(fp); } catch {}
    }
    if (fp) filePaths.push(fp);
  }
  return filePaths;
}

function parseNumstatTotals(stdout) {
  let added = 0;
  let deleted = 0;
  for (const line of (stdout || "").split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    if (parts[0] !== "-") added += Number.parseInt(parts[0], 10) || 0;
    if (parts[1] !== "-") deleted += Number.parseInt(parts[1], 10) || 0;
  }
  return { added, deleted };
}

function runGitSync(cwd, args, maxBuffer = 2 * 1024 * 1024) {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 3500,
      maxBuffer,
      stdio: ["ignore", "pipe", "pipe"]
    });
    return { ok: true, stdout: stdout || "" };
  } catch (err) {
    return {
      ok: false,
      stdout: err?.stdout ? String(err.stdout) : "",
      stderr: err?.stderr ? String(err.stderr) : ""
    };
  }
}

function cleanNativeThreadName(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  s = s.replace(/^Codex Bridge Task:\s*/i, "").trim();
  return s;
}

const sessionIndexCache = {
  path: "",
  mtimeMs: 0,
  size: 0,
  titles: new Map()
};

export function readCodexSessionTitles(codexConfigPath = undefined) {
  const codexDir = codexConfigPath
    ? path.dirname(codexConfigPath)
    : (process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  const indexPath = path.join(codexDir, "session_index.jsonl");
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

export function computeWorkingTreeSummary(targetDir) {
  if (!targetDir || !fs.existsSync(targetDir)) {
    return { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
  }
  if (!hasDotGitMarker(targetDir)) {
    const check = runGitSync(targetDir, ["rev-parse", "--is-inside-work-tree"]);
    if (!check.ok || check.stdout.trim() !== "true") {
      return { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
    }
  }
  const stRes = runGitSync(targetDir, ["status", "--porcelain=v1"]);
  if (!stRes.ok) {
    return { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
  }
  const filePaths = parsePorcelainPaths(stRes.stdout);
  let added = 0;
  let deleted = 0;
  if (filePaths.length > 0) {
    let numRes = runGitSync(targetDir, ["diff", "HEAD", "--numstat"]);
    if (!numRes.ok) {
      numRes = runGitSync(targetDir, ["diff", "--numstat"]);
    }
    ({ added, deleted } = parseNumstatTotals(numRes.stdout));
  }
  return {
    isGit: true,
    filesCount: filePaths.length,
    added,
    deleted,
    sampleFiles: filePaths.slice(0, 4)
  };
}

async function computeWorkingTreeSummaryAsync(targetDir) {
  if (!targetDir || !fs.existsSync(targetDir)) {
    return { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
  }
  if (!hasDotGitMarker(targetDir)) {
    const check = await runGitAsync(targetDir, ["rev-parse", "--is-inside-work-tree"]);
    if (!check.ok || check.stdout.trim() !== "true") {
      return { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
    }
  }
  const stRes = await runGitAsync(targetDir, ["status", "--porcelain=v1"]);
  if (!stRes.ok) {
    return { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
  }
  const filePaths = parsePorcelainPaths(stRes.stdout);
  let added = 0;
  let deleted = 0;
  if (filePaths.length > 0) {
    let numRes = await runGitAsync(targetDir, ["diff", "HEAD", "--numstat"]);
    if (!numRes.ok) {
      numRes = await runGitAsync(targetDir, ["diff", "--numstat"]);
    }
    ({ added, deleted } = parseNumstatTotals(numRes.stdout));
  }
  return {
    isGit: true,
    filesCount: filePaths.length,
    added,
    deleted,
    sampleFiles: filePaths.slice(0, 4)
  };
}

export function computeGitDiffSummary(targetDir) {
  if (!targetDir || !fs.existsSync(targetDir)) {
    return { ok: false, isGit: false, error: "Target directory not found.", summary: { files: 0, added: 0, deleted: 0 }, files: [] };
  }

  const check = runGitSync(targetDir, ["rev-parse", "--is-inside-work-tree"]);
  if (!check.ok || check.stdout.trim() !== "true") {
    return { ok: true, isGit: false, summary: { files: 0, added: 0, deleted: 0 }, files: [], truncated: false };
  }

  const hasHead = runGitSync(targetDir, ["rev-parse", "--verify", "HEAD"]).ok;
  const stRes = runGitSync(targetDir, ["status", "--porcelain=v1", "-uall"]);
  const statusMap = new Map();
  for (const rawLine of (stRes.stdout || "").split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const xy = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    if (filePath.includes(" -> ")) filePath = filePath.split(" -> ").pop().trim();
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      try {
        filePath = JSON.parse(filePath);
      } catch {
        // Keep raw path.
      }
    }
    if (!filePath) continue;
    if (xy === "??") statusMap.set(filePath, "?");
    else if (xy.includes("D")) statusMap.set(filePath, "D");
    else if (xy.includes("A")) statusMap.set(filePath, "A");
    else if (xy.includes("R")) statusMap.set(filePath, "R");
    else statusMap.set(filePath, "M");
  }

  const numRes = runGitSync(targetDir, hasHead ? ["diff", "HEAD", "--numstat"] : ["diff", "--numstat"]);
  const statsMap = new Map();
  for (const line of (numRes.stdout || "").split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const binary = parts[0] === "-" && parts[1] === "-";
    const added = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const deleted = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    const fp = parts.slice(2).join("\t");
    statsMap.set(fp, { added, deleted, binary });
  }

  const diffRes = runGitSync(
    targetDir,
    hasHead ? ["diff", "HEAD", "--unified=3", "--no-color"] : ["diff", "--unified=3", "--no-color"],
    4 * 1024 * 1024
  );
  const patchMap = new Map();
  if (diffRes.stdout) {
    for (const chunk of diffRes.stdout.split(/(?=^diff --git )/m)) {
      if (!chunk.startsWith("diff --git ")) continue;
      const firstLine = chunk.split(/\r?\n/, 1)[0] || "";
      const match = firstLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (match?.[2]) {
        patchMap.set(match[2], chunk.trimEnd());
      }
    }
  }

  const allPaths = [...new Set([...statusMap.keys(), ...statsMap.keys(), ...patchMap.keys()])];
  const files = [];
  let totalAdded = 0;
  let totalDeleted = 0;
  let usedBytes = 0;
  let truncated = false;

  for (const fp of allPaths) {
    const status = statusMap.get(fp) || "M";
    const stat = statsMap.get(fp) || { added: 0, deleted: 0, binary: false };
    let added = stat.added;
    let deleted = stat.deleted;
    let patch = patchMap.get(fp) || "";
    const binary = Boolean(stat.binary);

    if (!patch && status === "?") {
      try {
        const abs = path.join(targetDir, fp);
        const fstat = fs.statSync(abs);
        if (fstat.isFile() && fstat.size <= MAX_UNTRACKED_PREVIEW_BYTES) {
          const buf = fs.readFileSync(abs);
          if (!buf.includes(0)) {
            const lines = buf.toString("utf8").split(/\r?\n/);
            added = lines.length;
            deleted = 0;
            patch = `@@ -0,0 +1,${lines.length} @@ (new file)\n${lines.map((l) => `+${l}`).join("\n")}`;
          } else {
            patch = "(binary new file)";
          }
        } else if (fstat.isFile()) {
          patch = `(new file, ${Math.round(fstat.size / 1024)} KB, preview omitted)`;
        }
      } catch {
        // Skip unreadable untracked file.
      }
    }

    totalAdded += added;
    totalDeleted += deleted;

    let fileTruncated = false;
    if (patch) {
      const remaining = MAX_DIFF_BYTES - usedBytes;
      if (remaining <= 0) {
        patch = "";
        fileTruncated = true;
        truncated = true;
      } else if (Buffer.byteLength(patch, "utf8") > remaining) {
        patch = `${patch.slice(0, Math.max(512, Math.floor(remaining * 0.85)))}\n... (truncated)`;
        fileTruncated = true;
        truncated = true;
        usedBytes = MAX_DIFF_BYTES;
      } else {
        usedBytes += Buffer.byteLength(patch, "utf8");
      }
    }

    files.push({
      path: fp,
      status,
      added,
      deleted,
      binary,
      patch,
      truncated: fileTruncated
    });
  }

  return {
    ok: true,
    isGit: true,
    targetDir,
    summary: { files: files.length, added: totalAdded, deleted: totalDeleted },
    files,
    truncated
  };
}

export function createConsoleApi(options = {}) {
  const codexBin = options.codexBin ?? null;
  const codexConfigPath = options.codexConfigPath ?? undefined;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const probeEnv = options.env ?? process.env;

  let jobManager = options.jobManager ?? null;
  const ownsJobManager = !options.jobManager;

  function getJobManager() {
    if (!jobManager) {
      jobManager = new CodexJobManager({
        codexBin,
        codexConfigPath,
        env: probeEnv
      });
    }
    return jobManager;
  }

  async function close() {
    if (ownsJobManager && jobManager) {
      await jobManager.close();
      jobManager = null;
    }
  }

  let probeCache = {
    checkedAt: 0,
    available: null,
    binaryPath: null,
    version: null,
    auth: null,
    models: null,
    rateLimits: null
  };
  let inflightProbe = null;

  async function probeCodex(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && probeCache.checkedAt > 0 && now - probeCache.checkedAt < PROBE_CACHE_TTL_MS) {
      return probeCache;
    }
    if (inflightProbe) {
      return inflightProbe;
    }

    inflightProbe = (async () => {
      const availability = getCodexAvailability(os.homedir(), { codexBin, env: probeEnv });
      if (!availability.available) {
        probeCache = {
          checkedAt: Date.now(),
          available: false,
          binaryPath: null,
          version: null,
          auth: { loggedIn: false, authMethod: null, provider: null, detail: availability.detail },
          models: null,
          rateLimits: null
        };
        return probeCache;
      }

      let client = null;
      try {
        client = await MuxAppServerClient.connect(os.homedir(), {
          codexBin: availability.binaryPath,
          env: probeEnv
        });
        const auth = await getCodexAuthStatusFromClient(client, os.homedir());
        const extras = await getCodexModelsAndLimitsFromClient(client, { timeoutMs: probeTimeoutMs });
        probeCache = {
          checkedAt: Date.now(),
          available: true,
          binaryPath: availability.binaryPath,
          version: availability.version,
          auth,
          models: extras.models ?? probeCache.models,
          rateLimits: extras.rateLimits ?? probeCache.rateLimits
        };
      } catch (err) {
        probeCache = {
          checkedAt: Date.now(),
          available: true,
          binaryPath: availability.binaryPath,
          version: availability.version,
          auth: {
            loggedIn: false,
            authMethod: null,
            provider: null,
            detail: err instanceof Error ? err.message : String(err)
          },
          models: probeCache.models,
          rateLimits: probeCache.rateLimits
        };
      } finally {
        if (client) {
          await client.close().catch(() => {});
        }
      }
      return probeCache;
    })().finally(() => {
      inflightProbe = null;
    });

    return inflightProbe;
  }

  function enrichJobRecord(rawJob, { nowMs, sessionTitles, conversationId, primaryWorkspaceRoot }) {
    const j = normalizePersistedJob(rawJob);
    const startMs = j.startedAt ? Date.parse(j.startedAt) : nowMs;
    const endMs = j.completedAt ? Date.parse(j.completedAt) : nowMs;
    const elapsedMs =
      typeof j.elapsedMs === "number" && Number.isFinite(j.elapsedMs) && j.completedAt
        ? j.elapsedMs
        : Math.max(0, endMs - startMs);
    const worktreeExists = Boolean(j.worktreePath && fs.existsSync(j.worktreePath));
    const nativeName = cleanNativeThreadName(j.threadName) || (j.threadId ? sessionTitles.get(j.threadId) || "" : "");
    const jobWs = j.workspaceRoot || primaryWorkspaceRoot || "";
    const isCrossProject = Boolean(
      primaryWorkspaceRoot &&
        jobWs &&
        canonicalizePath(jobWs) !== canonicalizePath(primaryWorkspaceRoot)
    );
    return {
      ...j,
      workspaceRoot: jobWs || null,
      workspaceName: j.workspaceName || (jobWs ? path.basename(jobWs) || jobWs : null),
      threadName: nativeName || null,
      elapsedMs,
      worktreeExists,
      isCurrentConversation: Boolean(conversationId && j.conversationId === conversationId),
      isCrossProject
    };
  }

  let cachedBinaryPath = undefined;
  function getBinaryFast() {
    if (cachedBinaryPath === undefined) {
      cachedBinaryPath = resolveCodexBinary(codexBin);
    }
    return cachedBinaryPath;
  }

  const workingTreeCache = new Map(); // workspaceRoot -> { checkedAt, summary }
  const inflightWorkingTree = new Map(); // workspaceRoot -> Promise
  const projectsCache = { key: "", checkedAt: 0, projects: null };

  function getProjectsFast(hostWs, forceRefresh = false) {
    const now = Date.now();
    const key = hostWs || "";
    if (!forceRefresh && projectsCache.projects && projectsCache.key === key && now - projectsCache.checkedAt < PROJECTS_CACHE_TTL_MS) {
      return projectsCache.projects.map((p) => ({ ...p }));
    }
    const projects = listKnownProjects({
      workspacePaths: hostWs ? [hostWs] : [],
      configPath: codexConfigPath
    });
    projectsCache.key = key;
    projectsCache.checkedAt = now;
    projectsCache.projects = projects;
    return projects.map((p) => ({ ...p }));
  }

  function refreshWorkingTreeInBackground(workspaceRoot) {
    if (!workspaceRoot || inflightWorkingTree.has(workspaceRoot)) {
      return;
    }
    const p = computeWorkingTreeSummaryAsync(workspaceRoot)
      .then((summary) => {
        workingTreeCache.set(workspaceRoot, { checkedAt: Date.now(), summary });
      })
      .catch(() => {})
      .finally(() => {
        inflightWorkingTree.delete(workspaceRoot);
      });
    inflightWorkingTree.set(workspaceRoot, p);
  }

  function getWorkingTreeForStatus(workspaceRoot, { fast = false, forceRefresh = false } = {}) {
    const cached = workingTreeCache.get(workspaceRoot);
    const fresh = cached && !forceRefresh && Date.now() - cached.checkedAt < WORKING_TREE_CACHE_TTL_MS;
    if (fresh) {
      return cached.summary;
    }
    if (fast) {
      refreshWorkingTreeInBackground(workspaceRoot);
      if (cached) {
        return cached.summary;
      }
      const isGit = hasDotGitMarker(workspaceRoot);
      return { isGit, pending: isGit, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
    }
    const summary = computeWorkingTreeSummary(workspaceRoot);
    workingTreeCache.set(workspaceRoot, { checkedAt: Date.now(), summary });
    return summary;
  }

  async function getStatus(params = {}) {
    const requestedWs = normalizeWorkspaceInput(params.workspace);
    const hostWs = normalizeWorkspaceInput(params.hostWorkspace);
    const conversationId = typeof params.conversationId === "string" ? params.conversationId.trim() : "";
    const fast = params.fast === "1" || params.fast === "true" || params.fast === true;
    const forceRefresh = params.refresh === "1" || params.refresh === "true" || params.refresh === true;

    const projects = getProjectsFast(hostWs, forceRefresh);
    if (requestedWs && !projects.some((p) => canonicalizePath(p.path) === canonicalizePath(requestedWs))) {
      projects.unshift({
        name: path.basename(requestedWs) || requestedWs,
        path: requestedWs,
        source: "workspace",
        lastUsedAt: null,
        jobCount: listJobs(requestedWs).length
      });
    }

    const nowMs = Date.now();
    const sessionTitles = readCodexSessionTitles(codexConfigPath);
    const rawConvJobs = conversationId ? listJobsByConversation(conversationId) : [];

    // Do NOT auto-grab unrelated projects[0] when opened without workspace and without conversation jobs.
    const inferredConvWs = rawConvJobs[0]?.workspaceRoot ? normalizeWorkspaceInput(rawConvJobs[0].workspaceRoot) : "";
    const workspaceRoot = requestedWs || hostWs || inferredConvWs || "";
    const primaryWsForCrossCheck = hostWs || workspaceRoot || "";

    const conversationJobs = rawConvJobs.map((j) =>
      enrichJobRecord(j, {
        nowMs,
        sessionTitles,
        conversationId,
        primaryWorkspaceRoot: primaryWsForCrossCheck
      })
    );
    const conversationActiveCount = conversationJobs.filter(
      (j) => j.status === "running" || j.status === "awaiting_input"
    ).length;

    // Zero-process status path: NEVER spawn codex app-server inside getStatus().
    const tomlDefs = readTomlDefaults(codexConfigPath);
    const defaults = {
      model: tomlDefs.model,
      effort: tomlDefs.effort,
      serviceTier: tomlDefs.serviceTier
    };
    const binaryPath = getBinaryFast();
    const available = probeCache.available !== null ? probeCache.available : Boolean(binaryPath);
    const auth = probeCache.auth ?? readLocalAuthPresence(codexConfigPath, tomlDefs);

    if (probeCache.auth) {
      if (!defaults.model && probeCache.auth.defaultModel) defaults.model = probeCache.auth.defaultModel;
      if (!defaults.effort && probeCache.auth.defaultReasoningEffort) defaults.effort = probeCache.auth.defaultReasoningEffort;
      if (!defaults.serviceTier && probeCache.auth.defaultServiceTier) defaults.serviceTier = probeCache.auth.defaultServiceTier;
    }

    if (!workspaceRoot) {
      return {
        serverVersion: CONSOLE_API_VERSION,
        now: Math.floor(nowMs / 1000),
        workspaceRoot: null,
        workspaceName: null,
        config: null,
        defaults,
        projects,
        available,
        version: probeCache.version,
        auth,
        quota: probeCache.rateLimits,
        workingTree: { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] },
        jobs: [],
        conversationJobs,
        conversationActiveCount,
        activeCount: conversationActiveCount,
        sameWorkspaceActiveCount: 0,
        otherConversationWriteConflict: false
      };
    }

    const config = getConfig(workspaceRoot);
    const workingTree = getWorkingTreeForStatus(workspaceRoot, { fast, forceRefresh });
    const rawJobs = listJobs(workspaceRoot).map((j) => normalizePersistedJob(j));
    const jobs = rawJobs
      .sort((a, b) => String(b.updatedAt ?? b.startedAt ?? "").localeCompare(String(a.updatedAt ?? a.startedAt ?? "")))
      .map((j) =>
        enrichJobRecord(
          { ...j, workspaceRoot: j.workspaceRoot || workspaceRoot },
          {
            nowMs,
            sessionTitles,
            conversationId,
            primaryWorkspaceRoot: workspaceRoot
          }
        )
      );

    const activeJobs = jobs.filter((j) => j.status === "running" || j.status === "awaiting_input");
    const sameWorkspaceActiveCount = activeJobs.length;
    const otherConversationWriteConflict = Boolean(
      conversationId &&
        activeJobs.some(
          (j) =>
            j.conversationId &&
            j.conversationId !== conversationId &&
            j.kind === "task" &&
            j.mode === "workspace-write" &&
            !j.worktreePath
        )
    );

    return {
      serverVersion: CONSOLE_API_VERSION,
      now: Math.floor(nowMs / 1000),
      workspaceRoot,
      workspaceName: path.basename(workspaceRoot) || workspaceRoot,
      config,
      defaults,
      projects,
      available,
      version: probeCache.version,
      auth,
      quota: probeCache.rateLimits,
      workingTree,
      jobs,
      conversationJobs,
      conversationActiveCount,
      activeCount: conversationId ? conversationActiveCount : sameWorkspaceActiveCount,
      sameWorkspaceActiveCount,
      otherConversationWriteConflict
    };
  }

  async function getOptions(params = {}) {
    const force = params.refresh === "1" || params.refresh === "true" || params.refresh === true;
    const requestedWs = normalizeWorkspaceInput(params.workspace);
    const projects = getProjectsFast(requestedWs, force);
    const tomlDefs = readTomlDefaults(codexConfigPath);
    const defaults = {
      model: tomlDefs.model,
      effort: tomlDefs.effort,
      serviceTier: tomlDefs.serviceTier
    };

    // Fast zero-process path: read ~/.codex/models_cache.json when not force-refreshing.
    if (!force) {
      const cachedModels = probeCache.models ?? readLocalModelsCache(codexConfigPath);
      if (Array.isArray(cachedModels) && cachedModels.length > 0) {
        const binaryPath = getBinaryFast();
        return {
          ok: true,
          available: probeCache.available !== null ? probeCache.available : Boolean(binaryPath),
          version: probeCache.version,
          auth: probeCache.auth ?? readLocalAuthPresence(codexConfigPath, tomlDefs),
          defaults,
          models: cachedModels,
          projects
        };
      }
    }

    const probed = await probeCodex(force);
    if (probed.auth) {
      if (!defaults.model && probed.auth.defaultModel) defaults.model = probed.auth.defaultModel;
      if (!defaults.effort && probed.auth.defaultReasoningEffort) defaults.effort = probed.auth.defaultReasoningEffort;
      if (!defaults.serviceTier && probed.auth.defaultServiceTier) defaults.serviceTier = probed.auth.defaultServiceTier;
    }
    return {
      ok: true,
      available: probed.available,
      version: probed.version,
      auth: probed.auth,
      defaults,
      models: probed.models ?? readLocalModelsCache(codexConfigPath) ?? [],
      projects
    };
  }

  async function getQuota(params = {}) {
    const force = params.refresh === "1" || params.refresh === "true" || params.refresh === true;
    const probed = await probeCodex(force);
    return {
      ok: Boolean(probed.rateLimits),
      quota: probed.rateLimits,
      auth: probed.auth
    };
  }

  function getDiff(params = {}) {
    const workspaceRoot = normalizeWorkspaceInput(params.workspace);
    if (!workspaceRoot) {
      return { ok: false, isGit: false, error: "Workspace path is required.", summary: { files: 0, added: 0, deleted: 0 }, files: [] };
    }
    const jobId = typeof params.jobId === "string" ? params.jobId.trim() : "";
    if (jobId) {
      const job = getJob(workspaceRoot, jobId);
      if (job?.worktreePath && fs.existsSync(job.worktreePath)) {
        return {
          ...computeGitDiffSummary(job.worktreePath),
          source: "worktree",
          jobId,
          branchName: job.branchName ?? null
        };
      }
    }
    const diff = computeGitDiffSummary(workspaceRoot);
    workingTreeCache.set(workspaceRoot, {
      checkedAt: Date.now(),
      summary: {
        isGit: Boolean(diff.isGit),
        filesCount: (diff.files || []).length,
        added: diff.summary?.added || 0,
        deleted: diff.summary?.deleted || 0,
        sampleFiles: (diff.files || []).slice(0, 4).map((f) => f.path)
      }
    });
    return {
      ...diff,
      source: "workspace"
    };
  }

  function getLog(params = {}) {
    const workspaceRoot = normalizeWorkspaceInput(params.workspace);
    const jobId = typeof params.jobId === "string" ? params.jobId.trim() : "";
    const lines = Math.max(10, Math.min(400, Number(params.lines) || 120));
    if (!workspaceRoot || !jobId) {
      return { ok: false, error: "Both `workspace` and `jobId` are required.", lines: [] };
    }
    const job = getJob(workspaceRoot, jobId);
    if (!job?.logPath) {
      return { ok: false, error: `Job not found: ${jobId}`, lines: [] };
    }
    return {
      ok: true,
      jobId,
      logPath: job.logPath,
      lines: readLogTail(job.logPath, lines)
    };
  }

  async function stopJob(params = {}) {
    const workspaceRoot = normalizeWorkspaceInput(params.workspace);
    const jobId = typeof params.jobId === "string" ? params.jobId.trim() : "";
    if (!workspaceRoot || !jobId) {
      return { ok: false, statusCode: 400, error: "Both `workspace` and `jobId` are required." };
    }
    const raw = getJob(workspaceRoot, jobId);
    if (!raw) {
      return { ok: false, statusCode: 404, error: `Job not found: ${jobId}` };
    }
    const normalized = normalizePersistedJob(raw);
    if (normalized.status === "stale") {
      upsertJob(workspaceRoot, normalized);
      return { ok: true, statusCode: 200, normalizedStale: true, job: normalized };
    }
    if (!isJobActive(raw)) {
      return { ok: false, statusCode: 409, error: `Job ${jobId} is already ${normalized.status}.` };
    }

    if (jobManager?.liveJobs?.has(jobId)) {
      try {
        const result = await jobManager.interruptJob({
          jobId,
          cwd: workspaceRoot,
          cleanupWorktree: Boolean(params.cleanupWorktree)
        });
        return { ok: true, statusCode: 200, result };
      } catch (err) {
        return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const { id } = enqueueControlCommand({
      action: "stop",
      jobId,
      ownerPid: raw.ownerPid ?? null,
      payload: { cleanupWorktree: Boolean(params.cleanupWorktree) }
    });
    const ack = await waitForControlAck(id, options.controlTimeoutMs ?? 4_000);
    return {
      ok: Boolean(ack.ok),
      statusCode: ack.ok ? 200 : ack.timedOut ? 504 : 500,
      result: ack.result ?? null,
      error: ack.error ?? null
    };
  }

  async function steerJob(params = {}) {
    const workspaceRoot = normalizeWorkspaceInput(params.workspace);
    const jobId = typeof params.jobId === "string" ? params.jobId.trim() : "";
    const guidance = typeof params.guidance === "string" ? params.guidance.trim() : "";
    if (!workspaceRoot || !jobId || !guidance) {
      return { ok: false, statusCode: 400, error: "`workspace`, `jobId`, and `guidance` are required." };
    }
    const raw = getJob(workspaceRoot, jobId);
    if (!raw) {
      return { ok: false, statusCode: 404, error: `Job not found: ${jobId}` };
    }
    const normalized = normalizePersistedJob(raw);
    if (normalized.status !== "running") {
      return { ok: false, statusCode: 409, error: `Cannot steer job ${jobId} in status ${normalized.status}.` };
    }

    if (jobManager?.liveJobs?.has(jobId)) {
      try {
        const result = await jobManager.steerJob({ jobId, guidance });
        return { ok: true, statusCode: 200, result };
      } catch (err) {
        return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const { id } = enqueueControlCommand({
      action: "steer",
      jobId,
      ownerPid: raw.ownerPid ?? null,
      payload: { guidance }
    });
    const ack = await waitForControlAck(id, options.controlTimeoutMs ?? 4_000);
    return {
      ok: Boolean(ack.ok),
      statusCode: ack.ok ? 200 : ack.timedOut ? 504 : 500,
      result: ack.result ?? null,
      error: ack.error ?? null
    };
  }

  async function respondJob(params = {}) {
    const workspaceRoot = normalizeWorkspaceInput(params.workspace);
    const jobId = typeof params.jobId === "string" ? params.jobId.trim() : "";
    const requestId = typeof params.requestId === "string" ? params.requestId.trim() : "";
    if (!workspaceRoot || !jobId || !requestId) {
      return { ok: false, statusCode: 400, error: "`workspace`, `jobId`, and `requestId` are required." };
    }
    const raw = getJob(workspaceRoot, jobId);
    if (!raw) {
      return { ok: false, statusCode: 404, error: `Job not found: ${jobId}` };
    }
    const normalized = normalizePersistedJob(raw);
    if (normalized.status !== "awaiting_input") {
      return { ok: false, statusCode: 409, error: `Job ${jobId} is not awaiting input (status=${normalized.status}).` };
    }

    if (jobManager?.liveJobs?.has(jobId)) {
      try {
        const result = await jobManager.respondToJob({
          jobId,
          requestId,
          decision: params.decision,
          answer: params.answer,
          answers: params.answers,
          result: params.result
        });
        return { ok: true, statusCode: 200, result };
      } catch (err) {
        return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const { id } = enqueueControlCommand({
      action: "respond",
      jobId,
      ownerPid: raw.ownerPid ?? null,
      payload: {
        requestId,
        decision: params.decision,
        answer: params.answer,
        answers: params.answers,
        result: params.result
      }
    });
    const ack = await waitForControlAck(id, options.controlTimeoutMs ?? 4_000);
    return {
      ok: Boolean(ack.ok),
      statusCode: ack.ok ? 200 : ack.timedOut ? 504 : 500,
      result: ack.result ?? null,
      error: ack.error ?? null
    };
  }

  function cleanupWorktree(params = {}) {
    const workspaceRoot = normalizeWorkspaceInput(params.workspace);
    const jobId = typeof params.jobId === "string" ? params.jobId.trim() : "";
    if (!workspaceRoot || !jobId) {
      return { ok: false, statusCode: 400, error: "Both `workspace` and `jobId` are required." };
    }
    const raw = getJob(workspaceRoot, jobId);
    if (!raw) {
      return { ok: false, statusCode: 404, error: `Job not found: ${jobId}` };
    }
    const normalized = normalizePersistedJob(raw);
    if (normalized.status === "running" || normalized.status === "awaiting_input") {
      return {
        ok: false,
        statusCode: 409,
        error: `Job ${jobId} is still active (${normalized.status}). Stop the job before cleaning its worktree.`
      };
    }
    if (!normalized.worktreePath) {
      return { ok: true, statusCode: 200, worktreeCleaned: false, detail: "No isolated worktree recorded." };
    }
    const removed = removeIsolatedWorktree(workspaceRoot, normalized.worktreePath, normalized.branchName);
    if (removed.removed) {
      upsertJob(workspaceRoot, {
        ...normalized,
        worktreePath: null,
        branchName: null,
        updatedAt: new Date().toISOString()
      });
    }
    return {
      ok: true,
      statusCode: 200,
      worktreeCleaned: removed.removed,
      detail: removed.detail ?? null
    };
  }

  async function startTaskAction(params = {}) {
    const workspaceRoot = normalizeWorkspaceInput(params.workspace);
    const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
    if (!workspaceRoot || !prompt) {
      return { ok: false, statusCode: 400, error: "`workspace` and `prompt` are required." };
    }
    try {
      const started = await getJobManager().startTask({
        cwd: workspaceRoot,
        prompt,
        threadId: typeof params.threadId === "string" && params.threadId.trim() ? params.threadId.trim() : undefined,
        model: typeof params.model === "string" && params.model.trim() ? params.model.trim() : undefined,
        effort: typeof params.effort === "string" && params.effort.trim() ? params.effort.trim() : undefined,
        serviceTier: typeof params.serviceTier === "string" && params.serviceTier.trim() ? params.serviceTier.trim() : undefined,
        sandbox: params.sandbox === "read-only" ? "read-only" : "workspace-write",
        worktree: params.worktree === "create" ? "create" : undefined,
        conversationId: typeof params.conversationId === "string" && params.conversationId.trim() ? params.conversationId.trim() : undefined
      });
      projectsCache.checkedAt = 0;
      return { ok: true, statusCode: 200, ...started };
    } catch (err) {
      return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function startReviewAction(params = {}) {
    const workspaceRoot = normalizeWorkspaceInput(params.workspace);
    if (!workspaceRoot) {
      return { ok: false, statusCode: 400, error: "`workspace` is required." };
    }
    const mode = params.mode === "adversarial" ? "adversarial" : "standard";
    const focus = typeof params.focus === "string" ? params.focus.trim() : "";
    try {
      const started = await getJobManager().startReview({
        cwd: workspaceRoot,
        mode: focus ? "adversarial" : mode,
        focus: focus || undefined,
        scope: typeof params.scope === "string" && params.scope.trim() ? params.scope.trim() : "auto",
        baseRef: typeof params.baseRef === "string" && params.baseRef.trim() ? params.baseRef.trim() : undefined,
        model: typeof params.model === "string" && params.model.trim() ? params.model.trim() : undefined,
        effort: typeof params.effort === "string" && params.effort.trim() ? params.effort.trim() : undefined,
        serviceTier: typeof params.serviceTier === "string" && params.serviceTier.trim() ? params.serviceTier.trim() : undefined,
        conversationId: typeof params.conversationId === "string" && params.conversationId.trim() ? params.conversationId.trim() : undefined
      });
      projectsCache.checkedAt = 0;
      return { ok: true, statusCode: 200, ...started };
    } catch (err) {
      return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function forkThreadAction(params = {}) {
    const workspaceRoot = normalizeWorkspaceInput(params.workspace);
    const threadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
    const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
    if (!workspaceRoot || !threadId || !prompt) {
      return { ok: false, statusCode: 400, error: "`workspace`, `threadId`, and `prompt` are required." };
    }
    try {
      const forked = await getJobManager().forkThread({
        cwd: workspaceRoot,
        threadId,
        prompt,
        model: typeof params.model === "string" && params.model.trim() ? params.model.trim() : undefined,
        effort: typeof params.effort === "string" && params.effort.trim() ? params.effort.trim() : undefined,
        serviceTier: typeof params.serviceTier === "string" && params.serviceTier.trim() ? params.serviceTier.trim() : undefined,
        conversationId: typeof params.conversationId === "string" && params.conversationId.trim() ? params.conversationId.trim() : undefined
      });
      if (forked?.ok === false) {
        return { ok: false, statusCode: 400, error: forked.detail || "thread/fork unsupported." };
      }
      projectsCache.checkedAt = 0;
      return { ok: true, statusCode: 200, ...forked };
    } catch (err) {
      return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function renameThreadAction(params = {}) {
    const workspaceRoot = normalizeWorkspaceInput(params.workspace);
    const threadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
    const jobId = typeof params.jobId === "string" ? params.jobId.trim() : "";
    const name = typeof params.name === "string" ? params.name.trim().replace(/\s+/g, " ").slice(0, 120) : "";
    if (!workspaceRoot || !name || (!threadId && !jobId)) {
      return {
        ok: false,
        statusCode: 400,
        error: "`workspace`, `name`, and either `threadId` or `jobId` are required."
      };
    }
    // Zero-process fast path: only piggyback codex app-server RPC if a warm client is already alive.
    if (jobManager?.pool?.getAliveClient(workspaceRoot)) {
      try {
        const res = await jobManager.renameThread({
          cwd: workspaceRoot,
          threadId: threadId || undefined,
          jobId: jobId || undefined,
          name
        });
        return { ok: true, statusCode: 200, ...res };
      } catch (err) {
        return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : String(err) };
      }
    }
    try {
      const persistedRes = updateThreadNameInWorkspace(workspaceRoot, {
        threadId: threadId || null,
        jobId: jobId || null,
        threadName: name
      });
      if (persistedRes.updatedCount === 0) {
        return { ok: false, statusCode: 404, error: "No matching job or thread found to rename." };
      }
      return {
        ok: true,
        statusCode: 200,
        workspaceRoot,
        threadId: threadId || null,
        jobId: jobId || null,
        threadName: name,
        syncedToCodex: false,
        updatedCount: persistedRes.updatedCount
      };
    } catch (err) {
      return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : String(err) };
    }
  }

  function updateConfig(params = {}) {
    const workspaceRoot = normalizeWorkspaceInput(params.workspace);
    if (!workspaceRoot) {
      return { ok: false, statusCode: 400, error: "`workspace` is required." };
    }
    const patch = {};
    if (typeof params.stopReviewGate === "boolean") patch.stopReviewGate = params.stopReviewGate;
    if (typeof params.blockStopWhileJobsRunning === "boolean") {
      patch.blockStopWhileJobsRunning = params.blockStopWhileJobsRunning;
    }
    if (typeof params.strictStopGate === "boolean") patch.strictStopGate = params.strictStopGate;
    const normalizeNullableStr = (val) => {
      if (val === null || val === "") return null;
      if (typeof val === "string") {
        const trimmed = val.trim();
        return trimmed || null;
      }
      return undefined;
    };
    if (params.defaultModel !== undefined) {
      const v = normalizeNullableStr(params.defaultModel);
      if (v !== undefined) patch.defaultModel = v;
    }
    if (params.defaultEffort !== undefined) {
      const v = normalizeNullableStr(params.defaultEffort);
      if (v !== undefined) patch.defaultEffort = v;
    }
    if (params.defaultServiceTier !== undefined) {
      const v = normalizeNullableStr(params.defaultServiceTier);
      if (v !== undefined) patch.defaultServiceTier = v;
    }
    if (Object.keys(patch).length === 0) {
      return { ok: false, statusCode: 400, error: "No valid config fields supplied." };
    }
    const config = setConfig(workspaceRoot, patch);
    return { ok: true, statusCode: 200, workspaceRoot: canonicalizePath(workspaceRoot), config };
  }

  return {
    getStatus,
    getOptions,
    getQuota,
    getDiff,
    getLog,
    startTask: startTaskAction,
    startReview: startReviewAction,
    forkThread: forkThreadAction,
    renameThread: renameThreadAction,
    stopJob,
    steerJob,
    respondJob,
    cleanupWorktree,
    updateConfig,
    close
  };
}

export function extractSdkParams(req) {
  const out = {};
  if (typeof req === "string" && req.trim()) {
    try {
      const parsed = JSON.parse(req);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        Object.assign(out, parsed);
      }
    } catch {
      // Ignore malformed string payload.
    }
    return out;
  }
  if (req && typeof req === "object" && !Array.isArray(req)) {
    // sidecar_sdk passes flat query params (GET) or parsed JSON body (POST) directly as `req`.
    for (const [k, v] of Object.entries(req)) {
      if (k !== "query" && k !== "body" && k !== "headers" && k !== "raw" && v !== undefined) {
        out[k] = v;
      }
    }
    if (req.query && typeof req.query === "object") {
      Object.assign(out, req.query);
    }
    if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
      Object.assign(out, req.body);
    } else if (typeof req.body === "string" && req.body.trim()) {
      try {
        const parsed = JSON.parse(req.body);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          Object.assign(out, parsed);
        }
      } catch {
        // Ignore malformed string body.
      }
    }
    if (typeof req.url === "string" && req.url.includes("?")) {
      try {
        const u = new URL(req.url, "http://127.0.0.1");
        for (const [k, v] of u.searchParams.entries()) {
          if (out[k] === undefined) out[k] = v;
        }
      } catch {
        // Ignore invalid URL.
      }
    }
  }
  return out;
}

function readHttpJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= maxBytes) {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

async function start() {
  const api = createConsoleApi();
  const shutdown = () => {
    api.close().catch(() => {}).finally(() => process.exit(0));
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  if (
    process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN &&
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
  ) {
    const { SidecarApp } = await import("sidecar_sdk");
    const app = new SidecarApp();
    app.page("/", () => readHtml());
    app.api("/api/status", async (req) => api.getStatus(extractSdkParams(req)), "GET");
    app.api("/api/options", async (req) => api.getOptions(extractSdkParams(req)), "GET");
    app.api("/api/quota", async (req) => api.getQuota(extractSdkParams(req)), "GET");
    app.api("/api/diff", (req) => api.getDiff(extractSdkParams(req)), "GET");
    app.api("/api/log", (req) => api.getLog(extractSdkParams(req)), "GET");
    app.api("/api/task", async (req) => api.startTask(extractSdkParams(req)), "POST");
    app.api("/api/review", async (req) => api.startReview(extractSdkParams(req)), "POST");
    app.api("/api/fork", async (req) => api.forkThread(extractSdkParams(req)), "POST");
    app.api("/api/rename", async (req) => api.renameThread(extractSdkParams(req)), "POST");
    app.api("/api/stop", async (req) => api.stopJob(extractSdkParams(req)), "POST");
    app.api("/api/steer", async (req) => api.steerJob(extractSdkParams(req)), "POST");
    app.api("/api/respond", async (req) => api.respondJob(extractSdkParams(req)), "POST");
    app.api("/api/worktree/cleanup", (req) => api.cleanupWorktree(extractSdkParams(req)), "POST");
    app.api("/api/config", (req) => api.updateConfig(extractSdkParams(req)), "POST");
    app.api("/healthz", () => ({ ok: true, serverVersion: CONSOLE_API_VERSION }), "GET");
    await app.run();
    return;
  }

  if (process.env.CODEX_CONSOLE_STANDALONE !== "1") {
    process.stderr.write(
      "[codex-console] Antigravity sidecar_sdk environment not detected. Refusing to start unauthenticated standalone HTTP server (set CODEX_CONSOLE_STANDALONE=1 for local debugging).\n"
    );
    process.exit(1);
  }

  const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || 18766);
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = u.pathname;
    const query = Object.fromEntries(u.searchParams.entries());
    const sendJson = (statusCode, payload) => {
      res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(payload));
    };

    try {
      if (pathname === "/healthz") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("ok");
        return;
      }
      if (pathname === "/api/status" && req.method === "GET") {
        return sendJson(200, await api.getStatus(query));
      }
      if (pathname === "/api/options" && req.method === "GET") {
        return sendJson(200, await api.getOptions(query));
      }
      if (pathname === "/api/quota" && req.method === "GET") {
        return sendJson(200, await api.getQuota(query));
      }
      if (pathname === "/api/diff" && req.method === "GET") {
        return sendJson(200, api.getDiff(query));
      }
      if (pathname === "/api/log" && req.method === "GET") {
        return sendJson(200, api.getLog(query));
      }
      if (req.method === "POST" && pathname.startsWith("/api/")) {
        const body = { ...query, ...(await readHttpJsonBody(req)) };
        if (pathname === "/api/task") {
          const out = await api.startTask(body);
          return sendJson(out.statusCode ?? 200, out);
        }
        if (pathname === "/api/review") {
          const out = await api.startReview(body);
          return sendJson(out.statusCode ?? 200, out);
        }
        if (pathname === "/api/fork") {
          const out = await api.forkThread(body);
          return sendJson(out.statusCode ?? 200, out);
        }
        if (pathname === "/api/rename") {
          const out = await api.renameThread(body);
          return sendJson(out.statusCode ?? 200, out);
        }
        if (pathname === "/api/stop") {
          const out = await api.stopJob(body);
          return sendJson(out.statusCode ?? 200, out);
        }
        if (pathname === "/api/steer") {
          const out = await api.steerJob(body);
          return sendJson(out.statusCode ?? 200, out);
        }
        if (pathname === "/api/respond") {
          const out = await api.respondJob(body);
          return sendJson(out.statusCode ?? 200, out);
        }
        if (pathname === "/api/worktree/cleanup") {
          const out = api.cleanupWorktree(body);
          return sendJson(out.statusCode ?? 200, out);
        }
        if (pathname === "/api/config") {
          const out = api.updateConfig(body);
          return sendJson(out.statusCode ?? 200, out);
        }
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(readHtml());
    } catch (err) {
      sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`[codex-console] Standalone server listening on http://127.0.0.1:${port}\n`);
  });
}

if (isMainModule(import.meta.url)) {
  start().catch((err) => {
    process.stderr.write(`[codex-console] Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
