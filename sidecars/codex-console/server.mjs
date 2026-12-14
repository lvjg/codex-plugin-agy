#!/usr/bin/env node

import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { MuxAppServerClient } from "../../scripts/lib/app-server-mux.mjs";
import {
  cleanNativeThreadName,
  getCodexAuthStatusFromClient,
  getCodexAvailability,
  getCodexModelsAndLimitsFromClient,
  readCodexRolloutStreamItems,
  readCodexSessionTitles,
  readLocalAuthPresence,
  readLocalModelsCache,
  readTomlDefaults,
  resolveCodexBinary
} from "../../scripts/lib/codex-env.mjs";
import { enqueueControlCommand, waitForControlAck } from "../../scripts/lib/control-queue.mjs";
import {
  computeGitDiffSummary,
  computeWorkingTreeSummary,
  computeWorkingTreeSummaryAsync
} from "../../scripts/lib/git.mjs";
import { CodexJobManager } from "../../scripts/lib/job-manager.mjs";
import { isMainModule } from "../../scripts/lib/process.mjs";
import { listKnownProjects } from "../../scripts/lib/projects.mjs";
import {
  computeJobElapsedMs,
  getJob,
  isJobActive,
  listJobsByConversation,
  loadStateReadOnly,
  normalizePersistedJob,
  setConfig,
  updateThreadNameInWorkspace,
  upsertJob
} from "../../scripts/lib/state-store.mjs";
import {
  canonicalizePath,
  hasDotGitMarker,
  resolveExistingWorkspaceRoot
} from "../../scripts/lib/workspace.mjs";
import { removeIsolatedWorktree } from "../../scripts/lib/worktree.mjs";

export const CONSOLE_API_VERSION = "2026.12.08-v2";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const PROBE_CACHE_TTL_MS = 300_000;
const WORKING_TREE_CACHE_TTL_MS = 10_000;
const MAX_WORKING_TREE_CACHE = 30;
const PROJECTS_CACHE_TTL_MS = 5_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_500;
const SIDECAR_POOL_IDLE_TTL_MS = 15_000;

const STATIC_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "application/javascript; charset=utf-8"]
};

const staticCache = new Map();
const UI_REV_CACHE_TTL_MS = 2_000;
let uiRevisionCache = { checkedAt: 0, revision: "" };

function getUiRevision() {
  const now = Date.now();
  if (uiRevisionCache.revision && now - uiRevisionCache.checkedAt < UI_REV_CACHE_TTL_MS) {
    return uiRevisionCache.revision;
  }
  const parts = [];
  for (const [file] of Object.values(STATIC_FILES)) {
    try {
      parts.push(String(Math.trunc(fs.statSync(path.join(PUBLIC_DIR, file)).mtimeMs)));
    } catch {
      parts.push("0");
    }
  }
  uiRevisionCache = { checkedAt: now, revision: parts.join("-") };
  return uiRevisionCache.revision;
}

function readPublicCached(filename) {
  const fp = path.join(PUBLIC_DIR, filename);
  const mtimeMs = fs.statSync(fp).mtimeMs;
  const cached = staticCache.get(filename);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.body;
  }
  const body = fs.readFileSync(fp, "utf8");
  staticCache.set(filename, { mtimeMs, body });
  return body;
}

function trimmedStr(val) {
  return typeof val === "string" ? val.trim() : "";
}

function optionalStr(val) {
  const s = trimmedStr(val);
  return s || undefined;
}

function isTruthyFlag(val) {
  return val === "1" || val === "true" || val === true;
}

function normalizeNullableStr(val) {
  if (val === null || val === "") {
    return null;
  }
  if (typeof val === "string") {
    return val.trim() || null;
  }
  return undefined;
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
        env: probeEnv,
        idleTtlMs: options.idleTtlMs ?? SIDECAR_POOL_IDLE_TTL_MS,
        maxClients: options.maxClients ?? 1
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

  let cachedBinaryPath = undefined;
  function getBinaryFast() {
    if (cachedBinaryPath === undefined) {
      cachedBinaryPath = resolveCodexBinary(codexBin);
    }
    return cachedBinaryPath;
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

  function cacheWorkingTree(workspaceRoot, summary) {
    workingTreeCache.delete(workspaceRoot);
    workingTreeCache.set(workspaceRoot, { checkedAt: Date.now(), summary });
    while (workingTreeCache.size > MAX_WORKING_TREE_CACHE) {
      workingTreeCache.delete(workingTreeCache.keys().next().value);
    }
  }

  function refreshWorkingTreeInBackground(workspaceRoot) {
    if (!workspaceRoot || inflightWorkingTree.has(workspaceRoot)) {
      return;
    }
    const p = computeWorkingTreeSummaryAsync(workspaceRoot)
      .then((summary) => {
        cacheWorkingTree(workspaceRoot, summary);
      })
      .catch(() => {})
      .finally(() => {
        inflightWorkingTree.delete(workspaceRoot);
      });
    inflightWorkingTree.set(workspaceRoot, p);
  }

  function getWorkingTreeForStatus(workspaceRoot, { fast = false, forceRefresh = false } = {}) {
    const cached = workingTreeCache.get(workspaceRoot);
    if (cached && !forceRefresh && Date.now() - cached.checkedAt < WORKING_TREE_CACHE_TTL_MS) {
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
    cacheWorkingTree(workspaceRoot, summary);
    return summary;
  }

  const isActiveStatus = (status) => status === "running" || status === "awaiting_input";

  function compactStructuredReview(rev) {
    if (!rev || typeof rev !== "object") return rev ?? null;
    return {
      verdict: rev.verdict ?? null,
      summary: rev.summary ?? null,
      findings: Array.isArray(rev.findings) ? rev.findings.map((f) => ({ severity: f?.severity ?? "low" })) : []
    };
  }

  function firstLineSnippet(raw, maxLen = 180) {
    const s = String(raw ?? "").trim();
    if (!s) return "";
    const line = s.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith("```")) || s;
    return line.trim().slice(0, maxLen);
  }

  function enrichJobRecord(
    rawJob,
    {
      nowMs,
      sessionTitles,
      conversationId,
      primaryWorkspaceRoot,
      primaryCanonical,
      expandedJobIds,
      slimCollapsed = false
    }
  ) {
    const j = normalizePersistedJob(rawJob);
    const jobWs = j.workspaceRoot || primaryWorkspaceRoot || "";
    const nativeName = cleanNativeThreadName(j.threadName) || (j.threadId ? sessionTitles.get(j.threadId) || "" : "");
    const isActive = isActiveStatus(j.status);
    const isExpanded = Boolean(expandedJobIds && expandedJobIds.has(j.jobId));
    const includeDetail = !slimCollapsed || isActive || isExpanded;
    const isRetryable = j.status === "failed" || j.status === "cancelled" || j.status === "stale";

    let streamItems = [];
    if (includeDetail) {
      const persistedStream = Array.isArray(j.streamItems) ? j.streamItems : [];
      const readNative = () =>
        readCodexRolloutStreamItems(j.threadId, {
          turnId: j.turnId ?? null,
          startedAt: j.startedAt ?? null,
          codexConfigPath,
          isActive,
          finalMessage: j.finalMessage ?? "",
          reviewText: j.reviewText ?? ""
        });
      if (!isActive && isExpanded && j.threadId && !j.ephemeral) {
        // Prefer Codex's own native history (rollout JSONL -> thread_history_1.sqlite) as the source of truth.
        const nativeItems = readNative();
        streamItems = nativeItems.length > 0 ? nativeItems : persistedStream;
      } else {
        streamItems =
          persistedStream.length > 0 || !j.threadId || (!isActive && !isExpanded) ? persistedStream : readNative();
      }
    }

    const hasOwnHeadline = Boolean(nativeName || (j.title && j.title.trim()) || j.structuredReview?.summary);
    const finalMessage = includeDetail
      ? (j.finalMessage ?? null)
      : (!hasOwnHeadline && !j.reviewText ? firstLineSnippet(j.finalMessage) || null : null);
    const reviewText = includeDetail
      ? (j.reviewText ?? null)
      : (!hasOwnHeadline ? firstLineSnippet(j.reviewText) || null : null);
    const structuredReview = includeDetail
      ? (j.structuredReview ?? null)
      : compactStructuredReview(j.structuredReview);
    const detailOmitted =
      !includeDetail &&
      Boolean(
        j.threadId ||
          (Array.isArray(j.streamItems) && j.streamItems.length > 0) ||
          j.finalMessage ||
          j.reviewText ||
          (j.structuredReview && Array.isArray(j.structuredReview.findings) && j.structuredReview.findings.length > 0) ||
          (isRetryable && (j.prompt || j.focus))
      );

    const isCrossProject = Boolean(
      primaryCanonical &&
        jobWs &&
        jobWs !== primaryWorkspaceRoot &&
        jobWs !== primaryCanonical &&
        canonicalizePath(jobWs) !== primaryCanonical
    );

    const out = {
      ...j,
      streamItems,
      recentEvents: isActive && streamItems.length === 0 ? (j.recentEvents ?? []) : undefined,
      prompt: includeDetail && isRetryable ? (j.prompt ?? null) : undefined,
      focus: includeDetail && isRetryable ? (j.focus ?? null) : undefined,
      structuredOutput: undefined,
      logPath: undefined,
      finalMessage,
      reviewText,
      structuredReview,
      workspaceRoot: jobWs || null,
      workspaceName: j.workspaceName || (jobWs ? path.basename(jobWs) || jobWs : null),
      threadName: nativeName || null,
      elapsedMs: computeJobElapsedMs(j, nowMs),
      worktreeExists: Boolean(j.worktreePath && fs.existsSync(j.worktreePath)),
      isCurrentConversation: Boolean(conversationId && j.conversationId === conversationId),
      isCrossProject
    };
    if (detailOmitted) {
      out.detailOmitted = true;
    }
    return out;
  }

  function summarizeJobForVersion(j) {
    const items = Array.isArray(j.streamItems) ? j.streamItems : [];
    let streamChars = 0;
    let streamStates = "";
    for (const it of items) {
      streamChars += (it.text ? it.text.length : 0) + (it.output ? it.output.length : 0);
      streamStates += `${it.status?.[0] || ""}${it.exitCode ?? ""},`;
    }
    const lastIt = items.length > 0 ? items[items.length - 1] : null;
    const rev = Array.isArray(j.recentEvents) ? j.recentEvents : [];
    const lastEv = rev.length > 0 ? rev[rev.length - 1] : null;
    return [
      j.jobId,
      j.status,
      j.updatedAt || "",
      j.threadName || "",
      j.title || "",
      j.lastEvent || "",
      j.error || "",
      j.worktreeExists ? 1 : 0,
      j.pendingRequest?.requestId || "",
      j.tokenUsage?.totalTokens || 0,
      j.filesChanged?.length || 0,
      j.structuredReview?.findings?.length ?? -1,
      j.finalMessage ? j.finalMessage.length : 0,
      j.reviewText ? j.reviewText.length : 0,
      j.detailOmitted ? 1 : 0,
      items.length,
      streamChars,
      streamStates,
      lastIt ? `${lastIt.id || ""}:${lastIt.kind}:${(lastIt.text || "").slice(-24)}` : "",
      rev.length,
      lastEv ? `${lastEv.id || ""}:${lastEv.status}:${lastEv.summary || ""}` : ""
    ].join("|");
  }

  function computeStatusVersion({
    uiRevision,
    scope,
    conversationId,
    workspaceRoot,
    expandedKey,
    defaults,
    available,
    version,
    auth,
    quota,
    config,
    workingTree,
    projects,
    conversationActiveCount,
    sameWorkspaceActiveCount,
    otherConversationWriteConflict,
    conversationJobs,
    jobs
  }) {
    const h = createHash("sha1");
    h.update(CONSOLE_API_VERSION);
    h.update("\n");
    h.update(
      JSON.stringify({
        uiRevision,
        scope,
        conversationId,
        workspaceRoot: workspaceRoot || "",
        expandedKey,
        defaults,
        available,
        version,
        auth,
        quota,
        config,
        workingTree,
        projects: projects.map((p) => `${p.path}:${p.source}:${p.jobCount || 0}`),
        conversationActiveCount,
        sameWorkspaceActiveCount,
        otherConversationWriteConflict
      })
    );
    for (const j of conversationJobs) {
      h.update("\nC:");
      h.update(summarizeJobForVersion(j));
    }
    for (const j of jobs) {
      h.update("\nW:");
      h.update(summarizeJobForVersion(j));
    }
    return h.digest("hex").slice(0, 16);
  }

  function resolveMergedDefaults(tomlDefs, authOverride) {
    const defaults = {
      model: tomlDefs.model,
      effort: tomlDefs.effort,
      serviceTier: tomlDefs.serviceTier
    };
    if (authOverride) {
      if (!defaults.model && authOverride.defaultModel) defaults.model = authOverride.defaultModel;
      if (!defaults.effort && authOverride.defaultReasoningEffort) defaults.effort = authOverride.defaultReasoningEffort;
      if (!defaults.serviceTier && authOverride.defaultServiceTier) defaults.serviceTier = authOverride.defaultServiceTier;
    }
    return defaults;
  }

  async function getStatus(params = {}) {
    const requestedWs = resolveExistingWorkspaceRoot(params.workspace);
    const hostWs = resolveExistingWorkspaceRoot(params.hostWorkspace);
    const conversationId = trimmedStr(params.conversationId);
    const fast = isTruthyFlag(params.fast);
    const forceRefresh = isTruthyFlag(params.refresh);
    const rawScope = trimmedStr(params.scope);
    const scope = rawScope === "session" || rawScope === "project" ? rawScope : "";
    const slimCollapsed = scope !== "";
    const sinceVersion = trimmedStr(params.sinceVersion);
    const expandedJobIds = new Set(
      trimmedStr(params.expand)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 10)
    );
    const expandedKey = [...expandedJobIds].sort().join(",");

    const projects = getProjectsFast(hostWs, forceRefresh);
    if (requestedWs && !projects.some((p) => p.path === requestedWs || canonicalizePath(p.path) === requestedWs)) {
      projects.unshift({
        name: path.basename(requestedWs) || requestedWs,
        path: requestedWs,
        source: "workspace",
        lastUsedAt: null,
        jobCount: loadStateReadOnly(requestedWs).jobs.length
      });
    }

    const nowMs = Date.now();
    const sessionTitles = readCodexSessionTitles(codexConfigPath);
    const rawConvJobs = conversationId ? listJobsByConversation(conversationId) : [];

    // Stay clean when opened with no workspace and no conversation jobs (never auto-grab projects[0]).
    const inferredConvWs = rawConvJobs[0]?.workspaceRoot ? resolveExistingWorkspaceRoot(rawConvJobs[0].workspaceRoot) : "";
    const workspaceRoot = requestedWs || hostWs || inferredConvWs || "";
    const primaryWsForCrossCheck = hostWs || workspaceRoot || "";
    const primaryConvCanonical = primaryWsForCrossCheck ? canonicalizePath(primaryWsForCrossCheck) : "";

    const conversationJobs =
      scope === "project"
        ? []
        : rawConvJobs.map((j) =>
            enrichJobRecord(j, {
              nowMs,
              sessionTitles,
              conversationId,
              primaryWorkspaceRoot: primaryWsForCrossCheck,
              primaryCanonical: primaryConvCanonical,
              expandedJobIds,
              slimCollapsed
            })
          );
    const conversationActiveCount = rawConvJobs.filter((j) => isActiveStatus(j.status)).length;

    // Zero-process status path: never spawn codex app-server inside getStatus().
    const uiRevision = getUiRevision();
    const tomlDefs = readTomlDefaults(codexConfigPath);
    const defaults = resolveMergedDefaults(tomlDefs, probeCache.auth);
    const available = probeCache.available !== null ? probeCache.available : Boolean(getBinaryFast());
    const auth = probeCache.auth ?? readLocalAuthPresence(codexConfigPath, tomlDefs);

    let config = null;
    let workingTree = { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
    let jobs = [];
    let sameWorkspaceActiveCount = 0;
    let otherConversationWriteConflict = false;

    if (workspaceRoot) {
      const wsState = loadStateReadOnly(workspaceRoot);
      config = wsState.config;
      workingTree = getWorkingTreeForStatus(workspaceRoot, { fast, forceRefresh });
      const normalizedWsJobs = wsState.jobs.map((j) => normalizePersistedJob(j));
      const activeWsJobs = normalizedWsJobs.filter((j) => isActiveStatus(j.status));
      sameWorkspaceActiveCount = activeWsJobs.length;
      otherConversationWriteConflict = Boolean(
        conversationId &&
          activeWsJobs.some(
            (j) =>
              j.conversationId &&
              j.conversationId !== conversationId &&
              j.kind === "task" &&
              j.mode === "workspace-write" &&
              !j.worktreePath
          )
      );
      if (scope !== "session") {
        const wsCanonical = canonicalizePath(workspaceRoot);
        jobs = normalizedWsJobs
          .sort((a, b) => String(b.updatedAt ?? b.startedAt ?? "").localeCompare(String(a.updatedAt ?? a.startedAt ?? "")))
          .map((j) =>
            enrichJobRecord(
              { ...j, workspaceRoot: j.workspaceRoot || workspaceRoot },
              {
                nowMs,
                sessionTitles,
                conversationId,
                primaryWorkspaceRoot: workspaceRoot,
                primaryCanonical: wsCanonical,
                expandedJobIds,
                slimCollapsed
              }
            )
          );
      }
    }

    const statusVersion = computeStatusVersion({
      uiRevision,
      scope,
      conversationId,
      workspaceRoot,
      expandedKey,
      defaults,
      available,
      version: probeCache.version,
      auth,
      quota: probeCache.rateLimits,
      config,
      workingTree,
      projects,
      conversationActiveCount,
      sameWorkspaceActiveCount,
      otherConversationWriteConflict,
      conversationJobs,
      jobs
    });

    if (sinceVersion && !forceRefresh && sinceVersion === statusVersion) {
      return { unchanged: true, statusVersion, uiRevision };
    }

    return {
      serverVersion: CONSOLE_API_VERSION,
      uiRevision,
      statusVersion,
      now: Math.floor(nowMs / 1000),
      defaults,
      projects,
      available,
      version: probeCache.version,
      auth,
      quota: probeCache.rateLimits,
      conversationJobs,
      conversationActiveCount,
      workspaceRoot: workspaceRoot || null,
      workspaceName: workspaceRoot ? (path.basename(workspaceRoot) || workspaceRoot) : null,
      config,
      workingTree,
      jobs,
      activeCount: workspaceRoot && !conversationId ? sameWorkspaceActiveCount : conversationActiveCount,
      sameWorkspaceActiveCount,
      otherConversationWriteConflict
    };
  }

  async function getOptions(params = {}) {
    const force = isTruthyFlag(params.refresh);
    const requestedWs = resolveExistingWorkspaceRoot(params.workspace);
    const projects = getProjectsFast(requestedWs, force);
    const tomlDefs = readTomlDefaults(codexConfigPath);

    // Fast zero-process path: read ~/.codex/models_cache.json when not force-refreshing.
    if (!force) {
      const cachedModels = probeCache.models ?? readLocalModelsCache(codexConfigPath);
      if (Array.isArray(cachedModels) && cachedModels.length > 0) {
        return {
          ok: true,
          available: probeCache.available !== null ? probeCache.available : Boolean(getBinaryFast()),
          version: probeCache.version,
          auth: probeCache.auth ?? readLocalAuthPresence(codexConfigPath, tomlDefs),
          defaults: resolveMergedDefaults(tomlDefs, probeCache.auth),
          models: cachedModels,
          projects
        };
      }
    }

    const probed = await probeCodex(force);
    return {
      ok: true,
      available: probed.available,
      version: probed.version,
      auth: probed.auth,
      defaults: resolveMergedDefaults(tomlDefs, probed.auth),
      models: probed.models ?? readLocalModelsCache(codexConfigPath) ?? [],
      projects
    };
  }

  async function getQuota(params = {}) {
    const probed = await probeCodex(isTruthyFlag(params.refresh));
    return {
      ok: Boolean(probed.rateLimits),
      quota: probed.rateLimits,
      auth: probed.auth
    };
  }

  function getDiff(params = {}) {
    const workspaceRoot = resolveExistingWorkspaceRoot(params.workspace);
    if (!workspaceRoot) {
      return { ok: false, isGit: false, error: "Workspace path is required.", summary: { files: 0, added: 0, deleted: 0 }, files: [] };
    }
    const jobId = trimmedStr(params.jobId);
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
    return { ...diff, source: "workspace" };
  }

  async function dispatchControlAction({ jobId, ownerPid, action, payload, liveHandler }) {
    if (jobManager?.liveJobs?.has(jobId)) {
      try {
        const result = await liveHandler(jobManager);
        return { ok: true, statusCode: 200, result };
      } catch (err) {
        return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : String(err) };
      }
    }
    const { id } = enqueueControlCommand({ action, jobId, ownerPid: ownerPid ?? null, payload });
    const ack = await waitForControlAck(id, options.controlTimeoutMs ?? 4_000);
    return {
      ok: Boolean(ack.ok),
      statusCode: ack.ok ? 200 : ack.timedOut ? 504 : 500,
      result: ack.result ?? null,
      error: ack.error ?? null
    };
  }

  async function stopJob(params = {}) {
    const workspaceRoot = resolveExistingWorkspaceRoot(params.workspace);
    const jobId = trimmedStr(params.jobId);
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
    const cleanupWorktree = Boolean(params.cleanupWorktree);
    return dispatchControlAction({
      jobId,
      ownerPid: raw.ownerPid,
      action: "stop",
      payload: { cleanupWorktree },
      liveHandler: (mgr) => mgr.interruptJob({ jobId, cwd: workspaceRoot, cleanupWorktree })
    });
  }

  async function steerJob(params = {}) {
    const workspaceRoot = resolveExistingWorkspaceRoot(params.workspace);
    const jobId = trimmedStr(params.jobId);
    const guidance = trimmedStr(params.guidance);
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
    return dispatchControlAction({
      jobId,
      ownerPid: raw.ownerPid,
      action: "steer",
      payload: { guidance },
      liveHandler: (mgr) => mgr.steerJob({ jobId, guidance })
    });
  }

  async function respondJob(params = {}) {
    const workspaceRoot = resolveExistingWorkspaceRoot(params.workspace);
    const jobId = trimmedStr(params.jobId);
    const requestId = trimmedStr(params.requestId);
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
    const payload = {
      requestId,
      decision: params.decision,
      answer: params.answer,
      answers: params.answers,
      result: params.result
    };
    return dispatchControlAction({
      jobId,
      ownerPid: raw.ownerPid,
      action: "respond",
      payload,
      liveHandler: (mgr) => mgr.respondToJob({ jobId, ...payload })
    });
  }

  function cleanupWorktree(params = {}) {
    const workspaceRoot = resolveExistingWorkspaceRoot(params.workspace);
    const jobId = trimmedStr(params.jobId);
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
      workingTreeCache.delete(workspaceRoot);
    }
    return { ok: true, statusCode: 200, worktreeCleaned: removed.removed, detail: removed.detail ?? null };
  }

  async function startTaskAction(params = {}) {
    const workspaceRoot = resolveExistingWorkspaceRoot(params.workspace);
    const prompt = trimmedStr(params.prompt);
    if (!workspaceRoot || !prompt) {
      return { ok: false, statusCode: 400, error: "`workspace` and `prompt` are required." };
    }
    try {
      const started = await getJobManager().startTask({
        cwd: workspaceRoot,
        prompt,
        threadId: optionalStr(params.threadId),
        model: optionalStr(params.model),
        effort: optionalStr(params.effort),
        serviceTier: optionalStr(params.serviceTier),
        sandbox: params.sandbox === "read-only" ? "read-only" : "workspace-write",
        worktree: params.worktree === "create" ? "create" : undefined,
        conversationId: optionalStr(params.conversationId)
      });
      projectsCache.checkedAt = 0;
      return { ok: true, statusCode: 200, ...started };
    } catch (err) {
      return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function startReviewAction(params = {}) {
    const workspaceRoot = resolveExistingWorkspaceRoot(params.workspace);
    if (!workspaceRoot) {
      return { ok: false, statusCode: 400, error: "`workspace` is required." };
    }
    const mode = params.mode === "adversarial" ? "adversarial" : "standard";
    const focus = trimmedStr(params.focus);
    try {
      const started = await getJobManager().startReview({
        cwd: workspaceRoot,
        mode: focus ? "adversarial" : mode,
        focus: focus || undefined,
        scope: optionalStr(params.scope) ?? "auto",
        baseRef: optionalStr(params.baseRef),
        model: optionalStr(params.model),
        effort: optionalStr(params.effort),
        serviceTier: optionalStr(params.serviceTier),
        conversationId: optionalStr(params.conversationId)
      });
      projectsCache.checkedAt = 0;
      return { ok: true, statusCode: 200, ...started };
    } catch (err) {
      return { ok: false, statusCode: 500, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function forkThreadAction(params = {}) {
    const workspaceRoot = resolveExistingWorkspaceRoot(params.workspace);
    const threadId = trimmedStr(params.threadId);
    const prompt = trimmedStr(params.prompt);
    if (!workspaceRoot || !threadId || !prompt) {
      return { ok: false, statusCode: 400, error: "`workspace`, `threadId`, and `prompt` are required." };
    }
    try {
      const forked = await getJobManager().forkThread({
        cwd: workspaceRoot,
        threadId,
        prompt,
        model: optionalStr(params.model),
        effort: optionalStr(params.effort),
        serviceTier: optionalStr(params.serviceTier),
        conversationId: optionalStr(params.conversationId)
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
    const workspaceRoot = resolveExistingWorkspaceRoot(params.workspace);
    const threadId = trimmedStr(params.threadId);
    const jobId = trimmedStr(params.jobId);
    const name = trimmedStr(params.name).replace(/\s+/g, " ").slice(0, 120);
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
    const workspaceRoot = resolveExistingWorkspaceRoot(params.workspace);
    if (!workspaceRoot) {
      return { ok: false, statusCode: 400, error: "`workspace` is required." };
    }
    const patch = {};
    for (const key of ["stopReviewGate", "blockStopWhileJobsRunning", "strictStopGate"]) {
      if (typeof params[key] === "boolean") patch[key] = params[key];
    }
    for (const key of ["defaultModel", "defaultEffort", "defaultServiceTier"]) {
      if (params[key] !== undefined) {
        const v = normalizeNullableStr(params[key]);
        if (v !== undefined) patch[key] = v;
      }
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

function assignJsonObject(target, raw) {
  if (typeof raw !== "string" || !raw.trim()) return;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      Object.assign(target, parsed);
    }
  } catch {
    // Ignore malformed JSON string payload.
  }
}

export function extractSdkParams(req) {
  const out = {};
  if (typeof req === "string") {
    assignJsonObject(out, req);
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
    } else if (typeof req.body === "string") {
      assignJsonObject(out, req.body);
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
      if (size <= maxBytes) chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function buildApiRoutes(api) {
  return [
    ["GET", "/api/status", (p) => api.getStatus(p)],
    ["GET", "/api/options", (p) => api.getOptions(p)],
    ["GET", "/api/quota", (p) => api.getQuota(p)],
    ["GET", "/api/diff", (p) => api.getDiff(p)],
    ["POST", "/api/task", (p) => api.startTask(p)],
    ["POST", "/api/review", (p) => api.startReview(p)],
    ["POST", "/api/fork", (p) => api.forkThread(p)],
    ["POST", "/api/rename", (p) => api.renameThread(p)],
    ["POST", "/api/stop", (p) => api.stopJob(p)],
    ["POST", "/api/steer", (p) => api.steerJob(p)],
    ["POST", "/api/respond", (p) => api.respondJob(p)],
    ["POST", "/api/worktree/cleanup", (p) => api.cleanupWorktree(p)],
    ["POST", "/api/config", (p) => api.updateConfig(p)],
    ["GET", "/healthz", () => ({ ok: true, serverVersion: CONSOLE_API_VERSION })]
  ];
}

async function start() {
  const api = createConsoleApi();
  const routes = buildApiRoutes(api);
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
    const { SidecarApp, Response } = await import("sidecar_sdk");
    const app = new SidecarApp();
    for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
      app.page(route, () => new Response(readPublicCached(file), {
        contentType,
        headers: { "Cache-Control": "no-store" }
      }));
    }
    for (const [method, route, handler] of routes) {
      app.api(route, async (req) => handler(extractSdkParams(req)), method);
    }
    await app.run();
    return;
  }

  if (process.env.CODEX_CONSOLE_STANDALONE !== "1") {
    process.stderr.write(
      "[codex-console] Antigravity sidecar_sdk environment not detected. Refusing to start unauthenticated standalone HTTP server (set CODEX_CONSOLE_STANDALONE=1 for local debugging).\n"
    );
    process.exit(1);
  }

  const routeIndex = new Map(routes.map(([method, route, handler]) => [`${method} ${route}`, handler]));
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
      const apiHandler = routeIndex.get(`${req.method} ${pathname}`);
      if (apiHandler) {
        const params = req.method === "POST" ? { ...query, ...(await readHttpJsonBody(req)) } : query;
        const out = await apiHandler(params);
        return sendJson(out?.statusCode ?? 200, out);
      }

      if (pathname === "/preload.js" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
        res.end("/* standalone mode: no host preload */\n");
        return;
      }

      const staticEntry = STATIC_FILES[pathname] ?? STATIC_FILES["/"];
      res.writeHead(200, { "Content-Type": staticEntry[1], "Cache-Control": "no-store" });
      res.end(readPublicCached(staticEntry[0]));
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
