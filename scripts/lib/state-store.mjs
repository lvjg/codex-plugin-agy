import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { isProcessAlive } from "./process.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const MAX_JOBS = 50;
const MAX_DIFF_HASH_ENTRIES = 100;
const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 10_000;
const CORRUPT_LOCK_GRACE_MS = 2_000;
const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
const MAX_PARSED_STATE_CACHE = 60;
const MAX_LOG_TAIL_READ_BYTES = 64 * 1024;
const PARSED_STATE_CACHE = new Map(); // stateFile -> { ino, mtimeMs, size, parsed }

function readCachedStateJson(stateFile) {
  const stat = fs.statSync(stateFile);
  const hit = PARSED_STATE_CACHE.get(stateFile);
  if (hit && hit.ino === stat.ino && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    PARSED_STATE_CACHE.delete(stateFile);
    PARSED_STATE_CACHE.set(stateFile, hit);
    return { parsed: hit.parsed, stat };
  }
  const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  PARSED_STATE_CACHE.delete(stateFile);
  PARSED_STATE_CACHE.set(stateFile, { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, parsed });
  while (PARSED_STATE_CACHE.size > MAX_PARSED_STATE_CACHE) {
    PARSED_STATE_CACHE.delete(PARSED_STATE_CACHE.keys().next().value);
  }
  return { parsed, stat };
}

function nowIso() {
  return new Date().toISOString();
}

function sleepSync(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, Math.max(1, ms));
}

function getDefaultFallbackRoot() {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : null;
  const rawUser = uid ?? os.userInfo?.().username ?? process.env.USER ?? process.env.USERNAME ?? "user";
  const safeUser = String(rawUser).replace(/[^a-zA-Z0-9._-]+/g, "_") || "user";
  return path.join(os.tmpdir(), `codex-bridge-agy-${safeUser}`);
}

function derivePluginDataFromSidecarEnv() {
  const execDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR?.trim();
  if (!execDataDir) {
    return null;
  }
  const resolved = path.resolve(execDataDir);
  const marker = `${path.sep}sidecar_data${path.sep}`;
  const idx = resolved.lastIndexOf(marker);
  if (idx > 0) {
    const appDataDir = resolved.slice(0, idx);
    return path.join(appDataDir, "plugin_data", "codex-bridge");
  }
  return null;
}

export function getPluginDataRoot() {
  const envDir = process.env.PLUGIN_DATA?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  const derived = derivePluginDataFromSidecarEnv();
  if (derived) {
    return derived;
  }
  return getDefaultFallbackRoot();
}

function ensurePluginDataRootDir() {
  const isFallback = !process.env.PLUGIN_DATA?.trim() && !derivePluginDataFromSidecarEnv();
  const root = getPluginDataRoot();
  fs.mkdirSync(root, { recursive: true, mode: isFallback ? 0o700 : 0o755 });
  if (isFallback && process.platform !== "win32") {
    try {
      fs.chmodSync(root, 0o700);
    } catch {
      // Best-effort permission hardening on fallback tmp directory.
    }
  }
  return root;
}

export function isJobOwnerDead(job) {
  if (!job || !Number.isInteger(job.ownerPid) || job.ownerPid <= 0) {
    return false;
  }
  return !isProcessAlive(job.ownerPid);
}

export function isJobActive(job) {
  return (
    (job?.status === "running" || job?.status === "awaiting_input") &&
    !isJobOwnerDead(job)
  );
}

export function computeJobElapsedMs(job, nowMs = Date.now()) {
  if (typeof job?.elapsedMs === "number" && Number.isFinite(job.elapsedMs) && job.completedAt) {
    return Math.max(0, job.elapsedMs);
  }
  const startMs = job?.startedAt ? Date.parse(job.startedAt) : nowMs;
  const endMs = job?.completedAt ? Date.parse(job.completedAt) : nowMs;
  return Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0;
}

export function normalizePersistedJob(job) {
  if (!job) {
    return null;
  }
  if ((job.status === "running" || job.status === "awaiting_input") && isJobOwnerDead(job)) {
    return {
      ...job,
      status: "stale",
      phase: "stale",
      pendingRequest: null,
      error: job.error ?? `Owner process (pid ${job.ownerPid}) is no longer running.`
    };
  }
  return job;
}

export function resolveControlDir() {
  return path.join(getPluginDataRoot(), "control");
}

export function listTrackedWorkspaceRoots() {
  const stateRoot = path.join(getPluginDataRoot(), "state");
  let entries;
  try {
    entries = fs.readdirSync(stateRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const results = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const stateFile = path.join(stateRoot, entry.name, "state.json");
    try {
      const { parsed, stat } = readCachedStateJson(stateFile);
      const jobs = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
      const workspaceRoot =
        (typeof parsed?.workspaceRoot === "string" && parsed.workspaceRoot.trim()) ||
        jobs.find((j) => typeof j?.workspaceRoot === "string" && j.workspaceRoot.trim())?.workspaceRoot ||
        null;
      if (!workspaceRoot) {
        continue;
      }
      const newestJobAt = jobs[0]?.updatedAt ?? jobs[0]?.startedAt ?? null;
      results.push({
        workspaceRoot,
        updatedAt: newestJobAt ?? stat.mtime.toISOString(),
        jobCount: jobs.length,
        stateFile
      });
    } catch {
      // Ignore unreadable or corrupt state files during discovery.
    }
  }
  return results.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
}

export function getWorkspaceKey(cwd) {
  const root = resolveWorkspaceRoot(cwd);
  const slugSource = path.basename(root) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 16);
  return { workspaceRoot: root, slug, hash, key: `${slug}-${hash}` };
}

export function resolveStateDir(cwd) {
  const { key } = getWorkspaceKey(cwd);
  return path.join(getPluginDataRoot(), "state", key);
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), "state.json");
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), "jobs");
}

export function resolveWorktreesDir(cwd) {
  const { hash } = getWorkspaceKey(cwd);
  return path.join(getPluginDataRoot(), "worktrees", hash);
}

export function getJobLogPath(cwd, jobId) {
  const safeId = String(jobId).replace(/[^a-zA-Z0-9._-]+/g, "_");
  return path.join(resolveJobsDir(cwd), `${safeId}.log`);
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {
      stopReviewGate: false,
      blockStopWhileJobsRunning: false,
      strictStopGate: false,
      defaultModel: null,
      defaultEffort: null,
      defaultServiceTier: null
    },
    lastReviewedDiffHash: {},
    jobs: []
  };
}

export function ensureStateDir(cwd) {
  ensurePluginDataRootDir();
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true });
}

function backupCorruptStateFile(stateFile, err) {
  const backupPath = `${stateFile}.corrupt.${Date.now()}`;
  try {
    fs.renameSync(stateFile, backupPath);
  } catch {
    try {
      fs.copyFileSync(stateFile, backupPath);
    } catch {
      // Best-effort preservation of corrupt state file.
    }
  }
  process.stderr.write(
    `[codex-bridge] Corrupt state file backed up to ${backupPath}: ${err instanceof Error ? err.message : String(err)}\n`
  );
}

export function loadState(cwd) {
  const stateFile = resolveStateFile(cwd);
  let raw;
  try {
    raw = fs.readFileSync(stateFile, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return defaultState();
    }
    throw err;
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SyntaxError("State JSON root must be an object.");
    }
    return normalizeLoadedState(parsed);
  } catch (err) {
    backupCorruptStateFile(stateFile, err);
    return defaultState();
  }
}

function normalizeLoadedState(parsed) {
  return {
    ...defaultState(),
    ...parsed,
    config: {
      ...defaultState().config,
      ...(parsed.config ?? {})
    },
    lastReviewedDiffHash:
      parsed.lastReviewedDiffHash && typeof parsed.lastReviewedDiffHash === "object"
        ? parsed.lastReviewedDiffHash
        : {},
    jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
  };
}

export function loadStateReadOnly(cwd) {
  const stateFile = resolveStateFile(cwd);
  try {
    const { parsed } = readCachedStateJson(stateFile);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return defaultState();
    }
    return normalizeLoadedState(parsed);
  } catch {
    return defaultState();
  }
}

function isLockStale(lockPath) {
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch (err) {
    return err?.code === "ENOENT";
  }

  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs > STALE_LOCK_MS) {
    return true;
  }

  try {
    const content = fs.readFileSync(lockPath, "utf8").trim();
    if (!content) {
      return ageMs > CORRUPT_LOCK_GRACE_MS;
    }
    const parsed = JSON.parse(content);
    if (Number.isInteger(parsed?.pid) && parsed.pid > 0) {
      return !isProcessAlive(parsed.pid);
    }
    return ageMs > CORRUPT_LOCK_GRACE_MS;
  } catch {
    return ageMs > CORRUPT_LOCK_GRACE_MS;
  }
}

function withStateLock(cwd, fn) {
  ensureStateDir(cwd);
  const lockPath = path.join(resolveStateDir(cwd), ".state.lock");
  const token = randomBytes(8).toString("hex");
  const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  let acquired = false;
  let backoffMs = 5;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, payload, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw err;
      }
      if (isLockStale(lockPath)) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Another process may have already broken or released the lock.
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring state lock: ${lockPath}`);
      }
      sleepSync(backoffMs);
      backoffMs = Math.min(25, backoffMs + 5);
    }
  }

  try {
    return fn();
  } finally {
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (current?.token === token) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Lock already removed or unreadable.
    }
  }
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temporary file cleanup errors.
    }
    throw err;
  }
}

function isStrictlyInsideDir(parentDir, targetPath) {
  try {
    const stat = fs.lstatSync(targetPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return false;
    }
    const realParent = fs.realpathSync(parentDir);
    const realTarget = fs.realpathSync(targetPath);
    const rel = path.relative(realParent, realTarget);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function pruneJobs(jobs, cwd) {
  const active = [];
  const inactive = [];
  for (const job of jobs) {
    if (isJobActive(job)) {
      active.push(job);
    } else {
      inactive.push(job);
    }
  }

  inactive.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
  const inactiveBudget = Math.max(0, MAX_JOBS - active.length);
  const keptInactive = inactive.slice(0, inactiveBudget);
  const dropped = inactive.slice(inactiveBudget);

  const jobsDir = resolveJobsDir(cwd);
  const kept = [...active, ...keptInactive];
  const keptLogNames = new Set(
    kept
      .map((j) => {
        const p = j?.logPath || (j?.jobId ? getJobLogPath(cwd, j.jobId) : null);
        return p ? path.basename(p) : null;
      })
      .filter(Boolean)
  );
  for (const job of dropped) {
    const candidate = job?.logPath || (job?.jobId ? getJobLogPath(cwd, job.jobId) : null);
    if (candidate && isStrictlyInsideDir(jobsDir, candidate)) {
      try {
        fs.unlinkSync(candidate);
      } catch {
        // Ignore stale log cleanup errors.
      }
    }
  }
  try {
    for (const name of fs.readdirSync(jobsDir)) {
      if (!name.endsWith(".log") || keptLogNames.has(name)) {
        continue;
      }
      const orphan = path.join(jobsDir, name);
      if (isStrictlyInsideDir(jobsDir, orphan)) {
        try {
          fs.unlinkSync(orphan);
        } catch {
          // Ignore orphan log cleanup errors.
        }
      }
    }
  } catch {
    // Ignore missing or unreadable jobsDir.
  }

  return kept.sort((a, b) =>
    String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""))
  );
}

function pruneDiffHashes(map) {
  const entries = Object.entries(map ?? {});
  if (entries.length <= MAX_DIFF_HASH_ENTRIES) {
    return map ?? {};
  }
  const sorted = entries.sort((a, b) => String(b[1]?.updatedAt ?? "").localeCompare(String(a[1]?.updatedAt ?? "")));
  return Object.fromEntries(sorted.slice(0, MAX_DIFF_HASH_ENTRIES));
}

function saveStateUnlocked(cwd, nextState) {
  ensureStateDir(cwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const normalized = {
    ...defaultState(),
    ...nextState,
    version: STATE_VERSION,
    workspaceRoot,
    config: {
      ...defaultState().config,
      ...(nextState.config ?? {})
    },
    lastReviewedDiffHash: pruneDiffHashes(nextState.lastReviewedDiffHash),
    jobs: pruneJobs(Array.isArray(nextState.jobs) ? nextState.jobs : [], cwd)
  };
  atomicWriteJson(resolveStateFile(cwd), normalized);
  PARSED_STATE_CACHE.delete(resolveStateFile(cwd));
  return normalized;
}

export function saveState(cwd, nextState) {
  return withStateLock(cwd, () => saveStateUnlocked(cwd, nextState));
}

export function getConfig(cwd) {
  return loadState(cwd).config;
}

export function setConfig(cwd, patch) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    const next = saveStateUnlocked(cwd, {
      ...state,
      config: {
        ...state.config,
        ...patch
      }
    });
    return next.config;
  });
}

export function upsertJob(cwd, jobRecord) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    const timestamp = nowIso();
    const idx = state.jobs.findIndex((j) => j.jobId === jobRecord.jobId);
    const merged = {
      ...(idx >= 0 ? state.jobs[idx] : { createdAt: timestamp }),
      ...jobRecord,
      updatedAt: timestamp
    };
    const jobs = [...state.jobs];
    if (idx >= 0) {
      jobs[idx] = merged;
    } else {
      jobs.unshift(merged);
    }
    saveStateUnlocked(cwd, { ...state, jobs });
    return merged;
  });
}

export function listJobs(cwd) {
  return loadState(cwd).jobs;
}

export function listJobsByConversation(conversationId) {
  const targetConv = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!targetConv) {
    return [];
  }
  const tracked = listTrackedWorkspaceRoots();
  const seen = new Set();
  const matches = [];
  for (const entry of tracked) {
    let parsed;
    try {
      ({ parsed } = readCachedStateJson(entry.stateFile));
    } catch {
      continue;
    }
    const jobs = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
    for (const rawJob of jobs) {
      if (!rawJob || rawJob.conversationId !== targetConv) {
        continue;
      }
      if (rawJob.jobId && seen.has(rawJob.jobId)) {
        continue;
      }
      if (rawJob.jobId) {
        seen.add(rawJob.jobId);
      }
      const normalized = normalizePersistedJob(rawJob);
      const wsRoot = normalized.workspaceRoot || entry.workspaceRoot;
      matches.push({
        ...normalized,
        workspaceRoot: wsRoot,
        workspaceName: path.basename(wsRoot) || wsRoot
      });
    }
  }
  return matches.sort((a, b) =>
    String(b.updatedAt ?? b.startedAt ?? "").localeCompare(String(a.updatedAt ?? a.startedAt ?? ""))
  );
}

export function updateThreadNameInWorkspace(cwd, { threadId = null, jobId = null, threadName }) {
  const cleanName = typeof threadName === "string" ? threadName.trim() : "";
  if (!cleanName || (!threadId && !jobId)) {
    return { updatedCount: 0, matchedJobIds: [] };
  }
  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    let updatedCount = 0;
    const matchedJobIds = [];
    const jobs = state.jobs.map((job) => {
      const hitByThread = Boolean(threadId && job.threadId === threadId);
      const hitByJob = Boolean(jobId && job.jobId === jobId);
      if (!hitByThread && !hitByJob) {
        return job;
      }
      updatedCount += 1;
      matchedJobIds.push(job.jobId);
      return {
        ...job,
        threadName: cleanName
      };
    });
    if (updatedCount > 0) {
      saveStateUnlocked(cwd, { ...state, jobs });
    }
    return { updatedCount, matchedJobIds };
  });
}

export function getJob(cwd, jobId) {
  return loadState(cwd).jobs.find((j) => j.jobId === jobId) ?? null;
}

export function getLastReviewedDiffHash(cwd, conversationId) {
  if (!conversationId) {
    return null;
  }
  const state = loadState(cwd);
  const entry = state.lastReviewedDiffHash[conversationId];
  return typeof entry === "string" ? entry : entry?.hash ?? null;
}

export function setLastReviewedDiffHash(cwd, conversationId, hash) {
  if (!conversationId || !hash) {
    return;
  }
  withStateLock(cwd, () => {
    const state = loadState(cwd);
    saveStateUnlocked(cwd, {
      ...state,
      lastReviewedDiffHash: {
        ...state.lastReviewedDiffHash,
        [conversationId]: { hash, updatedAt: nowIso() }
      }
    });
  });
}

export function appendJobLog(logPath, line) {
  if (!logPath) {
    return;
  }
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const stamped = `[${nowIso()}] ${String(line).replace(/\r?\n$/, "")}\n`;
  fs.appendFileSync(logPath, stamped, "utf8");
}

export function readLogTail(logPath, maxLines = 40) {
  if (!logPath) {
    return [];
  }
  let stat;
  try {
    stat = fs.statSync(logPath);
  } catch {
    return [];
  }
  if (!stat.isFile() || stat.size === 0) {
    return [];
  }
  const limit = Math.max(1, Math.min(200, Number(maxLines) || 40));
  const readBytes = Math.min(stat.size, MAX_LOG_TAIL_READ_BYTES);
  const startOffset = stat.size - readBytes;
  const fd = fs.openSync(logPath, "r");
  let content = "";
  try {
    const buf = Buffer.allocUnsafe(readBytes);
    let offset = 0;
    while (offset < readBytes) {
      const n = fs.readSync(fd, buf, offset, readBytes - offset, startOffset + offset);
      if (n <= 0) break;
      offset += n;
    }
    content = buf.subarray(0, offset).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  const lines = content.split(/\r?\n/).filter(Boolean);
  if (startOffset > 0 && lines.length > limit) {
    lines.shift(); // Drop potentially truncated leading line when reading mid-file.
  }
  return lines.slice(-limit);
}

export function generateJobId(prefix = "codex") {
  const stamp = Date.now().toString(36);
  const rand = randomBytes(3).toString("hex");
  return `${prefix}-${stamp}-${rand}`;
}
