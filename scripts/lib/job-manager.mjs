import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { extractAntigravityHandoff } from "./agy-session-transfer.mjs";
import { WorkspaceAppServerPool } from "./app-server-mux.mjs";
import {
  getCodexAuthStatusFromClient,
  getCodexAvailability,
  getCodexModelsAndLimitsFromClient,
  hasNativeCodexHistory
} from "./codex-env.mjs";
import { consumeControlCommands } from "./control-queue.mjs";
import { buildNativeReviewTarget, collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./git.mjs";
import { isSidecarEnabled, listKnownProjects, resolveProjectCwd } from "./projects.mjs";
import { interpolateTemplate, loadPromptTemplate, readJsonSchema } from "./prompts.mjs";
import {
  appendJobLog,
  computeJobElapsedMs,
  generateJobId,
  getConfig,
  getJob,
  getJobLogPath,
  isJobOwnerDead,
  listJobs,
  normalizePersistedJob,
  readLogTail,
  setConfig,
  updateThreadNameInWorkspace,
  upsertJob
} from "./state-store.mjs";
import { cancelTurn, collectTouchedFiles, serializeStreamItems } from "./turn-capture.mjs";
import { truncateUtf8Bytes } from "./utf8.mjs";
import { canonicalizePath, resolveWorkspaceRoot } from "./workspace.mjs";
import { createIsolatedWorktree, removeIsolatedWorktree } from "./worktree.mjs";

const SERVICE_NAME = "antigravity_codex_bridge";
const MAX_RETURN_MESSAGE_BYTES = 16 * 1024;
const RETURN_TRUNCATION_NOTICE = "\n\n[Output truncated at 16KB. Read full output from logPath.]";
const MAX_WAIT_TIMEOUT_MS = 120_000;
const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
const DEFAULT_INFERRED_COMPLETION_DELAY_MS = 1_500;
const MAX_KNOWN_JOB_WORKSPACES = 200;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const ALLOWED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = path.resolve(LIB_DIR, "../..");

export function validateImagePaths(images) {
  if (images === undefined || images === null) {
    return [];
  }
  if (!Array.isArray(images)) {
    throw new Error("`images` must be an array of local image file paths.");
  }
  const validated = [];
  for (const raw of images) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new Error("Each entry in `images` must be a non-empty file path string.");
    }
    const resolved = path.resolve(raw.trim());
    const ext = path.extname(resolved).toLowerCase();
    if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      throw new Error(
        `Unsupported image format "${ext || "(none)"}" for ${resolved}. Supported formats: ${[...ALLOWED_IMAGE_EXTENSIONS].join(", ")}.`
      );
    }
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`Image file not found: ${resolved}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Image path must be a regular file: ${resolved}`);
    }
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new Error(`Image file exceeds 20MB limit (${Math.round(stat.size / (1024 * 1024))}MB): ${resolved}`);
    }
    validated.push(resolved);
  }
  return validated;
}

function buildTurnInput(prompt, images = []) {
  const items = [{ type: "text", text: String(prompt), text_elements: [] }];
  for (const imgPath of images) {
    items.push({ type: "localImage", path: imgPath });
  }
  return items;
}

function buildJobTitle(text, maxLen = 96) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const firstLine = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, "").replace(/^[-*]\s*/, "").replace(/`/g, "").trim())
    .find((l) => l && !l.startsWith("```"));
  const clean = (firstLine || raw).replace(/\s+/g, " ").trim();
  if (!clean) return null;
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function resolveEffectiveExecParams(workspaceRoot, args = {}) {
  const cfg = workspaceRoot ? getConfig(workspaceRoot) : null;
  const pick = (explicit, fallback) => {
    if (typeof explicit === "string" && explicit.trim()) {
      return explicit.trim();
    }
    if (explicit === null) {
      return null;
    }
    if (typeof fallback === "string" && fallback.trim()) {
      return fallback.trim();
    }
    return null;
  };
  return {
    model: pick(args.model, cfg?.defaultModel),
    effort: pick(args.effort, cfg?.defaultEffort),
    serviceTier: pick(args.serviceTier, cfg?.defaultServiceTier)
  };
}

function truncateReturnText(text, maxBytes = MAX_RETURN_MESSAGE_BYTES) {
  return truncateUtf8Bytes(text, maxBytes, RETURN_TRUNCATION_NOTICE);
}

function assertThreadIdle(client, threadId) {
  if (threadId && client.hasActiveCapture(threadId)) {
    throw new Error(
      `Thread ${threadId} already has an active turn. Wait for it to finish, steer it with \`codex_steer\`, or fork it with \`codex_thread_fork\`.`
    );
  }
}

function isUnsupportedMethodError(error) {
  const code = error?.rpcCode ?? error?.data?.code;
  const msg = String(error?.message ?? error ?? "");
  return (
    code === -32601 ||
    /method not found|unknown method|unknown variant|unsupported/i.test(msg)
  );
}

function parseJsonSafe(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        return null;
      }
    }
    return null;
  }
}

function normalizeUserInputAnswerMap(rawMap) {
  const normalized = {};
  for (const [questionId, value] of Object.entries(rawMap)) {
    if (value && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.answers)) {
      normalized[questionId] = { answers: value.answers.map(String) };
    } else if (Array.isArray(value)) {
      normalized[questionId] = { answers: value.map(String) };
    } else {
      normalized[questionId] = { answers: [String(value)] };
    }
  }
  return { answers: normalized };
}

function buildServerRequestResult(args, pending) {
  if (args.result !== undefined && args.result !== null) {
    return args.result;
  }
  if (args.decision !== undefined) {
    return { decision: args.decision };
  }
  if (args.answers !== undefined && typeof args.answers === "object" && args.answers !== null && !Array.isArray(args.answers)) {
    return normalizeUserInputAnswerMap(args.answers);
  }
  if (args.answer !== undefined) {
    if (typeof args.answer === "object" && args.answer !== null && !Array.isArray(args.answer)) {
      return normalizeUserInputAnswerMap(args.answer);
    }
    const questions = Array.isArray(pending?.params?.questions) ? pending.params.questions : [];
    if (questions.length > 1) {
      const ids = questions.map((q) => q?.id).filter(Boolean).join(", ");
      throw new Error(
        `This user-input request has ${questions.length} questions (${ids}). Pass \`answers\` as an object keyed by question ID.`
      );
    }
    const questionId = questions[0]?.id ?? "default";
    const values = Array.isArray(args.answer) ? args.answer.map(String) : [String(args.answer)];
    return {
      answers: {
        [questionId]: { answers: values }
      }
    };
  }
  return {};
}

export class CodexJobManager {
  constructor(options = {}) {
    this.pluginRoot = options.pluginRoot ?? process.env.PLUGIN_ROOT ?? DEFAULT_PLUGIN_ROOT;
    this.codexBin = options.codexBin ?? null;
    this.codexConfigPath = options.codexConfigPath ?? undefined;
    this.agyConfigPath = options.agyConfigPath ?? undefined;
    this.allowedTranscriptRoots = options.allowedTranscriptRoots ?? [];
    this.inferredCompletionDelayMs = options.inferredCompletionDelayMs ?? DEFAULT_INFERRED_COMPLETION_DELAY_MS;
    this.setupRpcTimeoutMs = options.setupRpcTimeoutMs ?? 3_000;

    this.liveJobs = new Map(); // jobId -> LiveJob
    this.threadToJobId = new Map(); // threadId -> jobId
    this.jobWorkspaceRoots = new Map(); // bounded LRU jobId -> workspaceRoot
    this.waiters = new Set(); // Set<() => void>
    this.controlTimer = null;
    this.controlPolling = false;

    this.pool = new WorkspaceAppServerPool({
      codexBin: this.codexBin,
      env: options.env ?? process.env,
      idleTtlMs: options.idleTtlMs,
      maxClients: options.maxClients,
      onServerRequest: (req) => this.#handleIncomingServerRequest(req),
      onServerRequestResolved: (req) => this.#handleServerRequestResolved(req)
    });
  }

  #resolveTargetCwd(args = {}, { allowEmpty = false } = {}) {
    const resolved = resolveProjectCwd({
      cwd: args.cwd,
      project: args.project,
      configPath: this.codexConfigPath
    });
    if (resolved) {
      return resolved;
    }
    return allowEmpty ? null : path.resolve(process.cwd());
  }

  #rememberJobWorkspace(jobId, workspaceRoot) {
    if (!jobId || !workspaceRoot) {
      return;
    }
    this.jobWorkspaceRoots.delete(jobId);
    this.jobWorkspaceRoots.set(jobId, workspaceRoot);
    while (this.jobWorkspaceRoots.size > MAX_KNOWN_JOB_WORKSPACES) {
      const oldestKey = this.jobWorkspaceRoots.keys().next().value;
      this.jobWorkspaceRoots.delete(oldestKey);
    }
  }

  #resolveWorkspaceForJob(jobId, explicitCwd = null) {
    if (explicitCwd) {
      return resolveWorkspaceRoot(path.resolve(explicitCwd));
    }
    if (jobId && this.liveJobs.has(jobId)) {
      return this.liveJobs.get(jobId).workspaceRoot;
    }
    if (jobId && this.jobWorkspaceRoots.has(jobId)) {
      return this.jobWorkspaceRoots.get(jobId);
    }
    return resolveWorkspaceRoot(process.cwd());
  }

  #notifyWaiters() {
    for (const wake of [...this.waiters]) {
      wake();
    }
  }

  #ensureControlPoller() {
    if (this.controlTimer || this.liveJobs.size === 0) {
      return;
    }
    this.controlTimer = setInterval(() => {
      if (this.controlPolling || this.liveJobs.size === 0) {
        return;
      }
      this.controlPolling = true;
      consumeControlCommands(new Set(this.liveJobs.keys()), (cmd) => this.#dispatchControlCommand(cmd))
        .catch(() => {})
        .finally(() => {
          this.controlPolling = false;
          if (this.liveJobs.size === 0) {
            this.#stopControlPoller();
          }
        });
    }, 250);
    this.controlTimer.unref?.();
  }

  #stopControlPoller() {
    if (this.controlTimer) {
      clearInterval(this.controlTimer);
      this.controlTimer = null;
    }
  }

  async #dispatchControlCommand(cmd) {
    switch (cmd.action) {
      case "stop":
        return this.interruptJob({
          jobId: cmd.jobId,
          cleanupWorktree: Boolean(cmd.payload?.cleanupWorktree)
        });
      case "steer":
        return this.steerJob({
          jobId: cmd.jobId,
          guidance: cmd.payload?.guidance
        });
      case "respond":
        return this.respondToJob({
          jobId: cmd.jobId,
          requestId: cmd.payload?.requestId,
          decision: cmd.payload?.decision,
          answer: cmd.payload?.answer,
          answers: cmd.payload?.answers,
          result: cmd.payload?.result
        });
      default:
        throw new Error(`Unsupported control command action: ${cmd.action}`);
    }
  }

  #evictLiveJob(live) {
    if (!live) {
      return;
    }
    if (live._persistTimer) {
      clearTimeout(live._persistTimer);
      live._persistTimer = null;
    }
    this.liveJobs.delete(live.jobId);
    for (const [tid, jid] of this.threadToJobId.entries()) {
      if (jid === live.jobId) {
        this.threadToJobId.delete(tid);
      }
    }
    if (this.liveJobs.size === 0) {
      this.#stopControlPoller();
    }
  }

  #finishLiveJob(live) {
    const persisted = upsertJob(live.workspaceRoot, this.#serializeJobRecord(live));
    this.#evictLiveJob(live);
    this.#notifyWaiters();
    return persisted;
  }

  #recordStartedTurnId(live, entry, turnRes) {
    live.turnId = turnRes?.turn?.id ?? entry.capture.turnId ?? null;
    if (live.turnId && !entry.capture.turnId) {
      entry.capture.turnId = live.turnId;
    }
  }

  #failLiveJobStart(live, entry, err, beforePersist = null) {
    live.status = "failed";
    live.error = err instanceof Error ? err.message : String(err);
    live.completedAt = new Date().toISOString();
    live.updatedAt = live.completedAt;
    entry.cleanup();
    beforePersist?.();
    this.#finishLiveJob(live);
  }

  #handleIncomingServerRequest(req) {
    const live = req.jobId ? this.liveJobs.get(req.jobId) : null;
    if (!live) {
      return;
    }
    live.status = "awaiting_input";
    live.updatedAt = new Date().toISOString();
    live.pendingRequest = {
      requestId: req.requestId,
      method: req.method,
      params: req.params,
      threadId: req.threadId,
      createdAt: req.createdAt
    };
    appendJobLog(live.logPath, `Awaiting host response for ${req.method} (${req.requestId})`);
    upsertJob(live.workspaceRoot, this.#serializeJobRecord(live));
    this.#notifyWaiters();
  }

  #handleServerRequestResolved(req) {
    const live = req.jobId ? this.liveJobs.get(req.jobId) : null;
    if (!live) {
      return;
    }
    if (live.pendingRequest && live.pendingRequest.requestId === req.requestId) {
      live.pendingRequest = null;
      if (live.status === "awaiting_input") {
        live.status = "running";
      }
      live.updatedAt = new Date().toISOString();
      appendJobLog(live.logPath, `Server request resolved (${req.requestId})`);
      upsertJob(live.workspaceRoot, this.#serializeJobRecord(live));
      this.#notifyWaiters();
    }
  }

  #createProgressHandler(live, defaultPhase) {
    let lastPersistMs = 0;
    const persistNow = () => {
      if (live._persistTimer) {
        clearTimeout(live._persistTimer);
        live._persistTimer = null;
      }
      lastPersistMs = Date.now();
      if (!this.liveJobs.has(live.jobId)) {
        return;
      }
      try {
        upsertJob(live.workspaceRoot, this.#serializeJobRecord(live));
      } catch {
        // Non-fatal progress snapshot persistence failure.
      }
    };
    return ({ message, phase, streamDelta }) => {
      live.updatedAt = new Date().toISOString();
      if (message) {
        appendJobLog(live.logPath, `[${phase ?? defaultPhase}] ${message}`);
      }
      const nowMs = Date.now();
      const intervalMs = streamDelta ? 350 : 500;
      if (message || nowMs - lastPersistMs >= intervalMs) {
        persistNow();
      } else if (streamDelta && !live._persistTimer) {
        live._persistTimer = setTimeout(persistNow, intervalMs);
        live._persistTimer.unref?.();
      }
    };
  }

  #serializeJobRecord(live) {
    const elapsedMs = computeJobElapsedMs(live);
    const isActive = live.status === "running" || live.status === "awaiting_input";
    // Do not duplicate Codex's full stream in plugin state.json after completion when Codex's own rollout/SQLite history exists.
    const nativePersisted =
      !isActive &&
      !live.ephemeral &&
      Boolean(live.threadId) &&
      hasNativeCodexHistory(live.threadId, {
        startedAt: live.startedAt,
        codexConfigPath: this.codexConfigPath
      });
    const rawStreamItems = nativePersisted ? [] : (live.capture?.streamItems ?? live.streamItems ?? []);
    const streamItems = serializeStreamItems(rawStreamItems, {
      finalMessage: live.finalMessage ?? "",
      reviewText: live.reviewText ?? "",
      isActive
    });
    return {
      jobId: live.jobId,
      kind: live.kind,
      mode: live.mode ?? null,
      title: live.title ?? null,
      threadName: live.capture?.threadName ?? live.threadName ?? null,
      prompt: live.prompt ?? null,
      focus: live.focus ?? null,
      model: live.model ?? null,
      effort: live.effort ?? null,
      serviceTier: live.serviceTier ?? null,
      status: live.status,
      phase: live.capture?.phase ?? live.phase ?? null,
      lastEvent: live.capture?.lastEvent ?? live.lastEvent ?? null,
      recentEvents: live.capture?.recentEvents ? [...live.capture.recentEvents] : (live.recentEvents ?? []),
      streamItems,
      tokenUsage: live.capture?.tokenUsage ?? live.tokenUsage ?? null,
      ownerPid: live.ownerPid ?? process.pid,
      ephemeral: Boolean(live.ephemeral),
      workspaceRoot: live.workspaceRoot,
      cwd: live.cwd,
      conversationId: live.conversationId ?? null,
      threadId: live.threadId ?? null,
      sourceThreadId: live.sourceThreadId ?? null,
      turnId: live.capture?.turnId ?? live.turnId ?? null,
      worktreePath: live.worktreePath ?? null,
      branchName: live.branchName ?? null,
      logPath: live.logPath,
      startedAt: live.startedAt,
      updatedAt: live.updatedAt ?? live.startedAt,
      completedAt: live.completedAt ?? null,
      elapsedMs,
      filesChanged: live.filesChanged ?? [],
      finalMessage: live.finalMessage ?? null,
      reviewText: live.reviewText ?? null,
      structuredReview: live.structuredReview ?? null,
      structuredOutput: live.structuredOutput ?? null,
      pendingRequest: live.pendingRequest ?? null,
      error: live.error ?? null
    };
  }

  #buildJobResultPayload(record, includeRawLogTailLines = 0) {
    const elapsedMs = computeJobElapsedMs(record);

    const base = {
      jobId: record.jobId,
      kind: record.kind,
      mode: record.mode ?? undefined,
      model: record.model ?? undefined,
      effort: record.effort ?? undefined,
      serviceTier: record.serviceTier ?? undefined,
      status: record.status,
      phase: record.phase,
      threadId: record.threadId,
      turnId: record.turnId,
      elapsedMs,
      tokenUsage: record.tokenUsage ?? undefined,
      recentEvents: Array.isArray(record.recentEvents) && record.recentEvents.length > 0 ? record.recentEvents : undefined,
      worktreePath: record.worktreePath ?? undefined,
      branchName: record.branchName ?? undefined,
      filesChanged: record.filesChanged ?? [],
      logPath: record.logPath,
      error: record.error ?? undefined
    };

    if (record.pendingRequest) {
      base.pendingRequest = record.pendingRequest;
    }

    if (record.kind === "review") {
      if (record.mode === "adversarial") {
        base.structuredReview = record.structuredReview ?? undefined;
        if (!record.structuredReview && record.finalMessage) {
          const { text, truncated } = truncateReturnText(record.finalMessage);
          base.finalMessage = text;
          if (truncated) {
            base.truncated = true;
          }
        }
      } else {
        const { text, truncated } = truncateReturnText(record.reviewText || record.finalMessage || "");
        base.reviewText = text;
        if (truncated) {
          base.truncated = true;
        }
      }
    } else if (record.finalMessage != null) {
      const { text, truncated } = truncateReturnText(record.finalMessage);
      base.finalMessage = text;
      if (truncated) {
        base.truncated = true;
      }
      if (record.structuredOutput !== undefined && record.structuredOutput !== null) {
        base.structuredOutput = record.structuredOutput;
      }
    }

    if (includeRawLogTailLines > 0) {
      base.logTail = readLogTail(record.logPath, includeRawLogTailLines);
    }

    return base;
  }

  async setup(args = {}) {
    if (args.enableReviewGate === true && args.disableReviewGate === true) {
      throw new Error("Cannot pass both `enableReviewGate: true` and `disableReviewGate: true`.");
    }

    const configPatch = {};
    if (args.enableReviewGate === true) {
      configPatch.stopReviewGate = true;
    }
    if (args.disableReviewGate === true) {
      configPatch.stopReviewGate = false;
    }
    if (typeof args.blockStopWhileJobsRunning === "boolean") {
      configPatch.blockStopWhileJobsRunning = args.blockStopWhileJobsRunning;
    }
    if (typeof args.strictStopGate === "boolean") {
      configPatch.strictStopGate = args.strictStopGate;
    }

    const resolvedCwd = this.#resolveTargetCwd(args, { allowEmpty: true });
    if (!resolvedCwd && Object.keys(configPatch).length > 0) {
      throw new Error("Modifying workspace stop-gate settings requires `cwd` or `project`.");
    }

    const workspaceRoot = resolvedCwd ? resolveWorkspaceRoot(resolvedCwd) : null;
    const config = workspaceRoot
      ? Object.keys(configPatch).length > 0
        ? setConfig(workspaceRoot, configPatch)
        : getConfig(workspaceRoot)
      : null;
    const probeCwd = workspaceRoot ?? process.cwd();
    const availability = getCodexAvailability(probeCwd, { codexBin: this.codexBin });
    const projects = listKnownProjects({
      workspacePaths: workspaceRoot ? [workspaceRoot] : [],
      configPath: this.codexConfigPath
    });
    const sidecarEnabled = isSidecarEnabled("codex-bridge/codex-console", this.agyConfigPath);

    if (!availability.available) {
      return {
        available: false,
        binaryPath: availability.binaryPath,
        version: availability.version,
        authenticated: false,
        capabilities: { steer: false, fork: false },
        workspaceRoot,
        config,
        projects,
        sidecarEnabled,
        diagnostics: availability.detail
      };
    }

    let auth = { loggedIn: false, authMethod: null, provider: null, detail: "not checked" };
    let models = null;
    let rateLimits = null;
    try {
      const client = await this.pool.getClient(probeCwd);
      auth = await getCodexAuthStatusFromClient(client, probeCwd);
      const extras = await getCodexModelsAndLimitsFromClient(client, { timeoutMs: this.setupRpcTimeoutMs });
      models = extras.models;
      rateLimits = extras.rateLimits;
    } catch (err) {
      auth = {
        loggedIn: false,
        authMethod: null,
        provider: null,
        detail: err instanceof Error ? err.message : String(err)
      };
    }

    return {
      available: true,
      binaryPath: availability.binaryPath,
      version: availability.version,
      authenticated: auth.loggedIn,
      authMethod: auth.authMethod,
      provider: auth.provider,
      defaultModel: auth.defaultModel ?? null,
      defaultReasoningEffort: auth.defaultReasoningEffort ?? null,
      defaultServiceTier: auth.defaultServiceTier ?? null,
      models,
      rateLimits,
      capabilities: {
        steer: "probed_on_call",
        fork: "probed_on_call"
      },
      workspaceRoot,
      config,
      projects,
      sidecarEnabled,
      diagnostics: auth.detail
    };
  }

  async #ensureClient(workspaceRoot) {
    const warm = this.pool.getAliveClient(workspaceRoot);
    if (warm) {
      return warm;
    }
    const availability = getCodexAvailability(workspaceRoot, { codexBin: this.codexBin });
    if (!availability.available) {
      throw new Error(
        `${availability.detail} Run /codex setup after installing Codex CLI.`
      );
    }
    return this.pool.getClient(workspaceRoot);
  }

  async #startOrResumeThread(client, targetCwd, options = {}) {
    const sandbox = options.sandbox ?? "workspace-write";
    const approvalPolicy = options.approvalPolicy ?? "never";
    const stateWorkspaceRoot = options.stateWorkspaceRoot ?? targetCwd;
    let threadId = options.threadId ?? null;

    if (!threadId && options.resumeLast) {
      const jobs = listJobs(stateWorkspaceRoot).filter(
        (j) =>
          j.kind === "task" &&
          j.threadId &&
          !j.ephemeral &&
          j.status !== "running" &&
          j.status !== "awaiting_input" &&
          !client.hasActiveCapture(j.threadId) &&
          (!options.conversationId || j.conversationId === options.conversationId)
      );
      if (jobs[0]?.threadId) {
        threadId = jobs[0].threadId;
      } else {
        const listed = await client.request("thread/list", {
          cwd: stateWorkspaceRoot,
          limit: 10,
          sortKey: "updated_at",
          sourceKinds: ["appServer"]
        });
        const candidates = listed?.data ?? listed?.threads ?? [];
        const available = candidates.find((t) => t?.id && !t.ephemeral && !client.hasActiveCapture(t.id));
        threadId = available?.id ?? null;
      }
    }

    if (threadId) {
      assertThreadIdle(client, threadId);
      const resumed = await client.request("thread/resume", {
        threadId,
        cwd: targetCwd,
        model: options.model ?? null,
        approvalPolicy,
        sandbox
      });
      return resumed?.thread?.id ?? threadId;
    }

    const isEphemeral = options.ephemeral ?? false;
    const started = await client.request("thread/start", {
      cwd: targetCwd,
      model: options.model ?? null,
      approvalPolicy,
      sandbox,
      serviceName: SERVICE_NAME,
      ephemeral: isEphemeral
    });
    const newThreadId = started?.thread?.id;
    if (!newThreadId) {
      throw new Error("codex app-server thread/start returned no thread.id.");
    }

    if (options.threadName && !isEphemeral) {
      try {
        await client.request("thread/name/set", {
          threadId: newThreadId,
          name: options.threadName
        });
      } catch (err) {
        if (!isUnsupportedMethodError(err)) {
          throw err;
        }
      }
    }

    return newThreadId;
  }

  async #launchTask(args = {}, { waitForCompletion = false } = {}) {
    const resolvedCwd = this.#resolveTargetCwd(args);
    const workspaceRoot = resolveWorkspaceRoot(resolvedCwd);
    const prompt = String(args.prompt ?? "").trim();
    if (!prompt) {
      throw new Error("`prompt` is required.");
    }
    const validatedImages = validateImagePaths(args.images);

    const jobId = generateJobId("task");
    const logPath = getJobLogPath(workspaceRoot, jobId);
    const sandbox = args.sandbox === "read-only" ? "read-only" : "workspace-write";
    const approvalPolicy = args.approvalPolicy === "on-request" ? "on-request" : "never";
    const ephemeral = typeof args.ephemeral === "boolean" ? args.ephemeral : false;
    const execParams = resolveEffectiveExecParams(workspaceRoot, args);

    const client = await this.#ensureClient(workspaceRoot);
    assertThreadIdle(client, args.threadId);

    let effectiveCwd = resolvedCwd;
    let worktreePath = null;
    let branchName = null;
    let concurrencyWarning = null;

    if (args.worktree === "create") {
      const wt = createIsolatedWorktree(workspaceRoot, jobId);
      effectiveCwd = wt.worktreePath;
      worktreePath = wt.worktreePath;
      branchName = wt.branchName;
    } else if (sandbox === "workspace-write") {
      const canonicalEffective = canonicalizePath(effectiveCwd);
      const conflictingJobIds = [];
      for (const other of this.liveJobs.values()) {
        if (
          other.kind === "task" &&
          other.mode === "workspace-write" &&
          (other.status === "running" || other.status === "awaiting_input") &&
          canonicalizePath(other.cwd) === canonicalEffective
        ) {
          conflictingJobIds.push(other.jobId);
        }
      }
      if (conflictingJobIds.length > 0) {
        concurrencyWarning = `Concurrent workspace-write task(s) (${conflictingJobIds.join(", ")}) already active in ${effectiveCwd} without worktree isolation; pass \`worktree: "create"\` to avoid conflicting edits.`;
      }
    }

    const rollbackWorktree = () => {
      if (!worktreePath) {
        return;
      }
      try {
        removeIsolatedWorktree(workspaceRoot, worktreePath, branchName);
        worktreePath = null;
        branchName = null;
      } catch {
        // Best-effort rollback of freshly created worktree.
      }
    };

    let threadId;
    try {
      threadId = await this.#startOrResumeThread(client, effectiveCwd, {
        stateWorkspaceRoot: workspaceRoot,
        threadId: args.threadId,
        resumeLast: Boolean(args.resumeLast),
        conversationId: args.conversationId,
        model: execParams.model,
        sandbox,
        approvalPolicy,
        ephemeral
      });
    } catch (err) {
      rollbackWorktree();
      throw err;
    }

    const now = new Date().toISOString();
    const live = {
      jobId,
      kind: "task",
      mode: sandbox,
      title: buildJobTitle(prompt),
      prompt: prompt.slice(0, 2000),
      model: execParams.model,
      effort: execParams.effort,
      serviceTier: execParams.serviceTier,
      status: "running",
      ownerPid: process.pid,
      ephemeral,
      workspaceRoot,
      cwd: effectiveCwd,
      conversationId: args.conversationId ?? null,
      threadId,
      turnId: null,
      worktreePath,
      branchName,
      logPath,
      client,
      startedAt: now,
      updatedAt: now,
      completedAt: null,
      filesChanged: [],
      finalMessage: null,
      structuredOutput: null,
      pendingRequest: null,
      error: null,
      capture: null
    };

    let entry;
    try {
      entry = client.registerCapture(threadId, {
        jobId,
        approvalPolicy,
        inferredCompletionDelayMs: this.inferredCompletionDelayMs,
        onProgress: this.#createProgressHandler(live, "progress")
      });
    } catch (err) {
      rollbackWorktree();
      throw err;
    }

    live.capture = entry.capture;
    this.liveJobs.set(jobId, live);
    this.threadToJobId.set(threadId, jobId);
    this.#rememberJobWorkspace(jobId, workspaceRoot);
    this.#ensureControlPoller();

    appendJobLog(logPath, `Started task job=${jobId} thread=${threadId} sandbox=${sandbox} cwd=${effectiveCwd}`);
    if (concurrencyWarning) {
      appendJobLog(logPath, `[warning] ${concurrencyWarning}`);
    }
    upsertJob(workspaceRoot, this.#serializeJobRecord(live));

    try {
      const turnStartParams = {
        threadId,
        input: buildTurnInput(prompt, validatedImages),
        model: execParams.model,
        effort: execParams.effort,
        outputSchema: args.outputSchema ?? null
      };
      if (execParams.serviceTier) {
        turnStartParams.serviceTier = execParams.serviceTier;
      }
      const turnRes = await client.request("turn/start", turnStartParams);
      this.#recordStartedTurnId(live, entry, turnRes);
      live.updatedAt = new Date().toISOString();
      upsertJob(workspaceRoot, this.#serializeJobRecord(live));
    } catch (err) {
      this.#failLiveJobStart(live, entry, err, () => {
        rollbackWorktree();
        live.worktreePath = worktreePath;
        live.branchName = branchName;
      });
      throw err;
    }

    const finalizePromise = entry.capture.completion.then((state) => {
      live.turnId = state.turnId ?? live.turnId;
      live.filesChanged = collectTouchedFiles(state.fileChanges);
      live.finalMessage = state.lastAgentMessage || "";
      if (args.outputSchema) {
        live.structuredOutput = parseJsonSafe(live.finalMessage);
      }
      live.pendingRequest = null;
      live.completedAt = new Date().toISOString();
      live.updatedAt = live.completedAt;

      if (live.status !== "cancelled") {
        const failed = state.finalTurn?.status === "failed" || Boolean(state.error);
        const interrupted = state.finalTurn?.status === "interrupted";
        if (interrupted) {
          live.status = "cancelled";
        } else if (failed) {
          live.status = "failed";
          live.error = state.error?.message ?? state.finalTurn?.error?.message ?? "Codex turn failed.";
        } else {
          live.status = "completed";
        }
      }

      appendJobLog(logPath, `Finished status=${live.status}\n${live.finalMessage}`);
      return this.#finishLiveJob(live);
    });

    live.finalizePromise = finalizePromise;

    if (waitForCompletion) {
      const finished = await finalizePromise;
      const payload = this.#buildJobResultPayload(finished);
      if (concurrencyWarning) {
        payload.warning = concurrencyWarning;
      }
      return payload;
    }

    return {
      jobId,
      threadId,
      turnId: live.turnId,
      status: live.status,
      worktreePath: worktreePath ?? undefined,
      branchName: branchName ?? undefined,
      warning: concurrencyWarning ?? undefined,
      logPath
    };
  }

  async runTask(args = {}) {
    return this.#launchTask(args, { waitForCompletion: true });
  }

  async startTask(args = {}) {
    return this.#launchTask(args, { waitForCompletion: false });
  }

  async #launchReview(args = {}, { waitForCompletion = true } = {}) {
    const resolvedCwd = this.#resolveTargetCwd(args);
    const workspaceRoot = ensureGitRepository(resolvedCwd);
    const mode = args.mode === "adversarial" ? "adversarial" : "standard";
    const focus = String(args.focus ?? "").trim();

    if (mode === "standard" && focus) {
      throw new Error(
        "Standard native review (`mode: \"standard\"`) does not support custom `focus` text. Retry with `mode: \"adversarial\"` and pass `focus`."
      );
    }

    const target = resolveReviewTarget(workspaceRoot, {
      scope: args.scope ?? "auto",
      baseRef: args.baseRef
    });

    const jobId = generateJobId(mode === "adversarial" ? "adv-review" : "review");
    const logPath = getJobLogPath(workspaceRoot, jobId);
    const execParams = resolveEffectiveExecParams(workspaceRoot, args);
    const client = await this.#ensureClient(workspaceRoot);

    // Reviews are strictly read-only and ephemeral by default.
    const sourceThreadId = await this.#startOrResumeThread(client, workspaceRoot, {
      model: execParams.model,
      sandbox: "read-only",
      approvalPolicy: "never",
      ephemeral: true,
      threadName: `Codex ${mode === "adversarial" ? "Adversarial " : ""}Review`
    });

    const now = new Date().toISOString();
    const live = {
      jobId,
      kind: "review",
      mode,
      title: args.focus ? buildJobTitle(args.focus) : (args.baseRef ? `审查相对 ${args.baseRef} 的改动` : null),
      focus: focus || null,
      model: execParams.model,
      effort: mode === "adversarial" ? execParams.effort : null,
      serviceTier: mode === "adversarial" ? execParams.serviceTier : null,
      status: "running",
      ownerPid: process.pid,
      ephemeral: true,
      workspaceRoot,
      cwd: workspaceRoot,
      conversationId: args.conversationId ?? null,
      threadId: sourceThreadId,
      sourceThreadId,
      turnId: null,
      logPath,
      client,
      startedAt: now,
      updatedAt: now,
      completedAt: null,
      filesChanged: [],
      finalMessage: null,
      reviewText: null,
      structuredReview: null,
      pendingRequest: null,
      error: null,
      capture: null
    };

    const entry = client.registerCapture(sourceThreadId, {
      jobId,
      approvalPolicy: "never",
      inferredCompletionDelayMs: this.inferredCompletionDelayMs,
      onProgress: this.#createProgressHandler(live, "review")
    });
    live.capture = entry.capture;
    this.liveJobs.set(jobId, live);
    this.threadToJobId.set(sourceThreadId, jobId);
    this.#rememberJobWorkspace(jobId, workspaceRoot);
    this.#ensureControlPoller();

    appendJobLog(logPath, `Started ${mode} review job=${jobId} thread=${sourceThreadId} target=${target.label}`);
    upsertJob(workspaceRoot, this.#serializeJobRecord(live));

    try {
      if (mode === "standard") {
        const nativeTarget = buildNativeReviewTarget(target);
        const delivery = args.delivery ?? "inline";
        const res = await client.request(
          "review/start",
          {
            threadId: sourceThreadId,
            delivery,
            target: nativeTarget
          },
          {
            onResultSync: (syncRes) => {
              if (syncRes?.reviewThreadId) {
                client.bindExtraThread(entry, syncRes.reviewThreadId, delivery === "detached");
                this.threadToJobId.set(syncRes.reviewThreadId, jobId);
                if (delivery === "detached") {
                  live.threadId = syncRes.reviewThreadId;
                }
              }
            }
          }
        );
        this.#recordStartedTurnId(live, entry, res);
      } else {
        const schema = readJsonSchema(this.pluginRoot, "review-output.schema.json");
        const template = loadPromptTemplate(this.pluginRoot, "adversarial-review");
        const reviewContext = collectReviewContext(workspaceRoot, target);
        const focusGuidance = focus ? `User focus area:\n${focus}\n` : "";
        const prompt = interpolateTemplate(template, {
          REVIEW_COLLECTION_GUIDANCE: focusGuidance,
          REVIEW_INPUT: reviewContext
        });

        const reviewTurnParams = {
          threadId: sourceThreadId,
          input: buildTurnInput(prompt),
          model: execParams.model,
          effort: execParams.effort,
          outputSchema: schema
        };
        if (execParams.serviceTier) {
          reviewTurnParams.serviceTier = execParams.serviceTier;
        }
        const res = await client.request("turn/start", reviewTurnParams);
        this.#recordStartedTurnId(live, entry, res);
      }
      live.updatedAt = new Date().toISOString();
      upsertJob(workspaceRoot, this.#serializeJobRecord(live));
    } catch (err) {
      this.#failLiveJobStart(live, entry, err);
      throw err;
    }

    const finalizePromise = entry.capture.completion.then((state) => {
      live.turnId = state.turnId ?? live.turnId;
      live.threadName = state.threadName ?? live.threadName ?? null;
      live.completedAt = new Date().toISOString();
      live.updatedAt = live.completedAt;
      live.reviewText = state.reviewText || "";
      live.finalMessage = state.lastAgentMessage || "";

      if (mode === "adversarial") {
        live.structuredReview = parseJsonSafe(live.finalMessage);
      }

      const failed = state.finalTurn?.status === "failed" || Boolean(state.error);
      if (live.status !== "cancelled") {
        live.status = failed ? "failed" : "completed";
        if (failed) {
          live.error = state.error?.message ?? state.finalTurn?.error?.message ?? "Codex review failed.";
        }
      }

      appendJobLog(logPath, `Finished review status=${live.status}\n${live.reviewText || live.finalMessage}`);
      return this.#finishLiveJob(live);
    });

    live.finalizePromise = finalizePromise;

    if (!waitForCompletion) {
      return {
        jobId,
        threadId: live.threadId,
        turnId: live.turnId,
        status: live.status,
        mode,
        logPath
      };
    }

    const persisted = await finalizePromise;
    return this.#buildJobResultPayload(persisted);
  }

  async runReview(args = {}) {
    return this.#launchReview(args, { waitForCompletion: true });
  }

  async startReview(args = {}) {
    return this.#launchReview(args, { waitForCompletion: false });
  }

  getStatus(args = {}) {
    if (args.jobId) {
      const live = this.liveJobs.get(args.jobId);
      const explicitCwd = this.#resolveTargetCwd(args, { allowEmpty: true });
      const lookupRoot = this.#resolveWorkspaceForJob(args.jobId, explicitCwd);
      const record = live
        ? this.#serializeJobRecord(live)
        : normalizePersistedJob(getJob(lookupRoot, args.jobId));
      if (!record) {
        throw new Error(`Job not found: ${args.jobId}`);
      }
      return this.#buildJobResultPayload(record, Number(args.includeRawLogTailLines) || 0);
    }

    const cwd = this.#resolveTargetCwd(args);
    const workspaceRoot = resolveWorkspaceRoot(cwd);

    const persisted = listJobs(workspaceRoot);
    const mergedMap = new Map();
    for (const job of persisted) {
      mergedMap.set(job.jobId, normalizePersistedJob(job));
    }
    for (const live of this.liveJobs.values()) {
      if (live.workspaceRoot === workspaceRoot) {
        mergedMap.set(live.jobId, this.#serializeJobRecord(live));
      }
    }

    let jobs = [...mergedMap.values()].sort((a, b) =>
      String(b.updatedAt ?? b.startedAt ?? "").localeCompare(String(a.updatedAt ?? a.startedAt ?? ""))
    );

    if (args.conversationId) {
      jobs = jobs.filter((j) => j.conversationId === args.conversationId);
    }
    if (args.includeCompleted === false) {
      jobs = jobs.filter((j) => j.status === "queued" || j.status === "running" || j.status === "awaiting_input");
    }

    const now = Date.now();
    const summaries = jobs.map((j) => ({
      jobId: j.jobId,
      kind: j.kind,
      mode: j.mode,
      model: j.model ?? undefined,
      effort: j.effort ?? undefined,
      serviceTier: j.serviceTier ?? undefined,
      status: j.status,
      phase: j.phase,
      threadId: j.threadId,
      turnId: j.turnId,
      conversationId: j.conversationId,
      elapsedMs: computeJobElapsedMs(j, now),
      tokenUsage: j.tokenUsage ?? undefined,
      lastEvent: j.lastEvent,
      recentEvents: Array.isArray(j.recentEvents) && j.recentEvents.length > 0 ? j.recentEvents : undefined,
      filesChanged: j.filesChanged ?? [],
      pendingRequest: j.pendingRequest ?? undefined,
      worktreePath: j.worktreePath ?? undefined,
      branchName: j.branchName ?? undefined,
      logPath: j.logPath
    }));

    const activeCount = summaries.filter((s) => s.status === "running" || s.status === "awaiting_input").length;
    return {
      poolStatus: this.pool.getStatus(workspaceRoot),
      activeCount,
      jobs: summaries
    };
  }

  async waitForJobs(args = {}) {
    const jobIds = Array.isArray(args.jobIds) ? args.jobIds.filter(Boolean) : [];
    if (jobIds.length === 0) {
      throw new Error("`jobIds` must be a non-empty array.");
    }

    const explicitCwd = this.#resolveTargetCwd(args, { allowEmpty: true });
    const waitMode = args.waitMode === "all" ? "all" : "any";
    const timeoutMs = Math.min(
      MAX_WAIT_TIMEOUT_MS,
      Math.max(100, Number(args.timeoutMs) || DEFAULT_WAIT_TIMEOUT_MS)
    );
    const deadline = Date.now() + timeoutMs;

    const snapshot = () => {
      const completed = [];
      const awaitingInput = [];
      const running = [];
      const now = Date.now();

      for (const id of jobIds) {
        const live = this.liveJobs.get(id);
        const lookupRoot = this.#resolveWorkspaceForJob(id, explicitCwd);
        const rec = live ? this.#serializeJobRecord(live) : normalizePersistedJob(getJob(lookupRoot, id));
        if (!rec) {
          completed.push({ jobId: id, status: "not_found", error: `Unknown jobId: ${id}` });
          continue;
        }
        if (rec.status === "awaiting_input") {
          awaitingInput.push({
            jobId: rec.jobId,
            threadId: rec.threadId,
            status: rec.status,
            pendingRequest: rec.pendingRequest
          });
        } else if (rec.status === "running" || rec.status === "queued") {
          const startMs = rec.startedAt ? Date.parse(rec.startedAt) : now;
          running.push({
            jobId: rec.jobId,
            threadId: rec.threadId,
            status: rec.status,
            phase: rec.phase,
            lastEvent: rec.lastEvent,
            elapsedMs: Math.max(0, now - startMs)
          });
        } else {
          completed.push(this.#buildJobResultPayload(rec));
        }
      }

      const ready =
        waitMode === "all"
          ? running.length === 0
          : completed.length > 0 || awaitingInput.length > 0 || running.length === 0;

      return { completed, awaitingInput, running, ready };
    };

    let snap = snapshot();
    while (!snap.ready && Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.waiters.delete(wake);
          resolve();
        }, remaining);
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        this.waiters.add(wake);
      });
      snap = snapshot();
    }

    return {
      completed: snap.completed,
      awaitingInput: snap.awaitingInput,
      running: snap.running,
      timedOut: !snap.ready
    };
  }

  #resolveLiveJob(args = {}) {
    if (args.jobId && this.liveJobs.has(args.jobId)) {
      return this.liveJobs.get(args.jobId);
    }
    if (args.threadId && this.threadToJobId.has(args.threadId)) {
      const id = this.threadToJobId.get(args.threadId);
      if (this.liveJobs.has(id)) {
        return this.liveJobs.get(id);
      }
    }
    return null;
  }

  async steerJob(args = {}) {
    const guidance = String(args.guidance ?? "").trim();
    if (!guidance) {
      throw new Error("`guidance` is required.");
    }

    const live = this.#resolveLiveJob(args);
    if (!live || live.status !== "running") {
      throw new Error("Target job is not currently running; cannot steer.");
    }
    const turnId = live.capture?.turnId ?? live.turnId;
    if (!turnId) {
      throw new Error("Target job has no active turnId yet; retry once the turn starts.");
    }

    try {
      const steerRes = await live.client.request("turn/steer", {
        threadId: live.threadId,
        expectedTurnId: turnId,
        input: buildTurnInput(guidance)
      });
      const activeTurnId = steerRes?.turnId ?? turnId;
      live.turnId = activeTurnId;
      live.updatedAt = new Date().toISOString();
      if (live.capture?.recentEvents) {
        live.capture.recentEvents.push({
          id: null,
          at: live.updatedAt,
          type: "steer",
          summary: guidance.slice(0, 140),
          status: "completed",
          phase: live.capture.phase ?? "running"
        });
        if (live.capture.recentEvents.length > 30) {
          live.capture.recentEvents.splice(0, live.capture.recentEvents.length - 30);
        }
      }
      if (live.capture?.streamItems) {
        live.capture.streamItems.push({
          id: `steer_${Date.now()}`,
          kind: "steer",
          label: "纠偏",
          text: guidance,
          status: "completed"
        });
      }
      appendJobLog(live.logPath, `[steer] ${guidance}`);
      upsertJob(live.workspaceRoot, this.#serializeJobRecord(live));
      return {
        ok: true,
        jobId: live.jobId,
        threadId: live.threadId,
        turnId: activeTurnId
      };
    } catch (err) {
      if (isUnsupportedMethodError(err)) {
        return {
          ok: false,
          unsupportedCapability: "turn/steer",
          jobId: live.jobId,
          threadId: live.threadId,
          detail:
            "The local codex app-server does not support `turn/steer`. Use `codex_interrupt` and start a follow-up turn with the same `threadId` instead."
        };
      }
      throw err;
    }
  }

  async interruptJob(args = {}) {
    const live = this.#resolveLiveJob(args);
    const explicitCwd = this.#resolveTargetCwd(args, { allowEmpty: true });
    const workspaceRoot = this.#resolveWorkspaceForJob(args.jobId ?? live?.jobId ?? null, explicitCwd);

    if (live) {
      live.status = "cancelled";
      live.pendingRequest = null;
      live.completedAt = new Date().toISOString();
      live.updatedAt = live.completedAt;
      if (live.threadId && live.turnId && !live.client.closed) {
        try {
          await live.client.request("turn/interrupt", {
            threadId: live.threadId,
            turnId: live.turnId
          });
        } catch {
          // Best-effort interrupt; capture is still cancelled locally.
        }
      }
      cancelTurn(live.capture, "Interrupted via codex_interrupt.");

      let worktreeCleaned = false;
      if (args.cleanupWorktree && live.worktreePath) {
        const res = removeIsolatedWorktree(live.workspaceRoot, live.worktreePath, live.branchName);
        worktreeCleaned = res.removed;
        if (worktreeCleaned) {
          live.worktreePath = null;
          live.branchName = null;
        }
      }

      this.#finishLiveJob(live);
      return {
        ok: true,
        jobId: live.jobId,
        threadId: live.threadId,
        status: "cancelled",
        worktreeCleaned
      };
    }

    // Fallback: cancel stale/persisted active job and/or clean up worktree.
    const persisted = args.jobId ? getJob(workspaceRoot, args.jobId) : null;
    if (!persisted) {
      throw new Error("No matching active or persisted job found to interrupt.");
    }

    let worktreeCleaned = false;
    if (args.cleanupWorktree && persisted.worktreePath) {
      const res = removeIsolatedWorktree(workspaceRoot, persisted.worktreePath, persisted.branchName);
      worktreeCleaned = res.removed;
    }

    const wasActive =
      persisted.status === "running" ||
      persisted.status === "awaiting_input" ||
      persisted.status === "queued" ||
      isJobOwnerDead(persisted);

    let finalRecord = persisted;
    if (wasActive || worktreeCleaned) {
      const nextPatch = {
        ...persisted
      };
      if (wasActive) {
        nextPatch.status = "cancelled";
        nextPatch.phase = "cancelled";
        nextPatch.lastEvent = "Cancelled via codex_interrupt.";
        nextPatch.pendingRequest = null;
        nextPatch.completedAt = persisted.completedAt ?? new Date().toISOString();
      }
      if (worktreeCleaned) {
        nextPatch.worktreePath = null;
        nextPatch.branchName = null;
      }
      finalRecord = upsertJob(workspaceRoot, nextPatch);
    }

    return {
      ok: true,
      jobId: finalRecord.jobId,
      threadId: finalRecord.threadId,
      status: finalRecord.status,
      worktreeCleaned
    };
  }

  async respondToJob(args = {}) {
    const live = this.#resolveLiveJob(args);
    if (!live) {
      throw new Error(`No live job found for jobId=${args.jobId ?? "unknown"}.`);
    }
    if (!args.requestId) {
      throw new Error("`requestId` is required.");
    }

    const pending = live.client.getPendingServerRequest(args.requestId);
    if (!pending) {
      throw new Error(`No pending server request found for requestId=${args.requestId}.`);
    }
    if (pending.jobId !== live.jobId) {
      throw new Error(
        `Server request ${args.requestId} belongs to job ${pending.jobId ?? "unknown"}, not ${live.jobId}.`
      );
    }

    const resultPayload = buildServerRequestResult(args, pending);
    live.client.respondToServerRequest(args.requestId, {
      result: resultPayload,
      error: args.error ?? null,
      expectedJobId: live.jobId
    });

    live.status = "running";
    live.pendingRequest = null;
    live.updatedAt = new Date().toISOString();
    appendJobLog(live.logPath, `[respond] Sent response for ${args.requestId}`);
    upsertJob(live.workspaceRoot, this.#serializeJobRecord(live));
    this.#notifyWaiters();

    return {
      ok: true,
      jobId: live.jobId,
      threadId: live.threadId,
      status: "running"
    };
  }

  async forkThread(args = {}) {
    if (!args.threadId) {
      throw new Error("`threadId` is required.");
    }
    if (args.worktree === "create" && !args.prompt?.trim()) {
      throw new Error(
        "`worktree: \"create\"` on `codex_thread_fork` requires `prompt` so the isolated worktree is owned by a tracked task job."
      );
    }
    const cwd = this.#resolveTargetCwd(args);
    const workspaceRoot = resolveWorkspaceRoot(cwd);
    const execParams = resolveEffectiveExecParams(workspaceRoot, args);
    const client = await this.#ensureClient(workspaceRoot);

    let newThreadId;
    try {
      const forked = await client.request("thread/fork", {
        threadId: args.threadId,
        cwd,
        model: execParams.model
      });
      newThreadId = forked?.thread?.id ?? forked?.threadId ?? null;
    } catch (err) {
      if (isUnsupportedMethodError(err)) {
        return {
          ok: false,
          unsupportedCapability: "thread/fork",
          detail: "The local codex app-server does not support `thread/fork`."
        };
      }
      throw err;
    }

    if (!newThreadId) {
      throw new Error("codex app-server thread/fork returned no thread ID.");
    }

    if (args.prompt?.trim()) {
      const started = await this.startTask({
        ...args,
        cwd,
        threadId: newThreadId
      });
      return {
        ok: true,
        newThreadId,
        jobId: started.jobId,
        worktreePath: started.worktreePath,
        warning: started.warning
      };
    }

    return {
      ok: true,
      newThreadId
    };
  }

  async renameThread(args = {}) {
    const name = String(args.name ?? "").trim().replace(/\s+/g, " ").slice(0, 120);
    if (!name) {
      throw new Error("`name` is required.");
    }
    const explicitCwd = this.#resolveTargetCwd(args, { allowEmpty: true });
    const live = this.#resolveLiveJob(args);
    const workspaceRoot = live?.workspaceRoot ?? this.#resolveWorkspaceForJob(args.jobId ?? null, explicitCwd);
    const persisted = args.jobId ? getJob(workspaceRoot, args.jobId) : null;
    const threadId = (typeof args.threadId === "string" && args.threadId.trim())
      || live?.threadId
      || persisted?.threadId
      || null;
    const jobId = (typeof args.jobId === "string" && args.jobId.trim())
      || live?.jobId
      || null;

    if (!threadId && !jobId) {
      throw new Error("Either `threadId` or `jobId` is required to rename a session.");
    }

    let syncedToCodex = false;
    let syncNote = null;
    const isEphemeral = Boolean(live?.ephemeral ?? persisted?.ephemeral);

    if (threadId && !isEphemeral) {
      try {
        const client = await this.#ensureClient(workspaceRoot);
        await client.request("thread/name/set", {
          threadId,
          name
        });
        syncedToCodex = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isEphemeralErr = /ephemeral/i.test(msg);
        if (!isUnsupportedMethodError(err) && !isEphemeralErr) {
          syncNote = msg;
        }
      }
    }

    for (const candidate of this.liveJobs.values()) {
      if ((threadId && candidate.threadId === threadId) || (jobId && candidate.jobId === jobId)) {
        candidate.threadName = name;
        if (candidate.capture) {
          candidate.capture.threadName = name;
        }
      }
    }

    const persistedRes = updateThreadNameInWorkspace(workspaceRoot, {
      threadId,
      jobId,
      threadName: name
    });

    if (persistedRes.updatedCount === 0 && !syncedToCodex) {
      throw new Error(syncNote || "No matching job or thread found to rename.");
    }

    return {
      ok: true,
      workspaceRoot,
      threadId,
      jobId,
      threadName: name,
      syncedToCodex,
      updatedCount: persistedRes.updatedCount,
      note: syncNote ?? undefined
    };
  }

  async transferSession(args = {}) {
    const cwd = this.#resolveTargetCwd(args);
    const workspaceRoot = resolveWorkspaceRoot(cwd);
    const handoff = await extractAntigravityHandoff(workspaceRoot, args.transcriptPath, {
      conversationId: args.conversationId,
      focus: args.focus,
      allowedRoots: this.allowedTranscriptRoots
    });

    const result = await this.runTask({
      cwd: workspaceRoot,
      prompt: handoff.prompt,
      sandbox: "read-only",
      ephemeral: false,
      model: args.model,
      conversationId: args.conversationId
    });

    if (result.status !== "completed") {
      throw new Error(
        `Session transfer failed (${result.status}): ${result.error ?? "Codex did not acknowledge the handoff."}`
      );
    }

    return {
      jobId: result.jobId,
      threadId: result.threadId,
      resumeCommand: `codex resume ${result.threadId}`,
      summaryPreview: handoff.summaryPreview,
      codexAcknowledgement: result.finalMessage,
      logPath: result.logPath
    };
  }

  async close() {
    this.#stopControlPoller();
    const finalizers = [];
    for (const live of this.liveJobs.values()) {
      if (live.finalizePromise) {
        finalizers.push(live.finalizePromise);
      }
    }
    await this.pool.closeAll();
    if (finalizers.length > 0) {
      await Promise.allSettled(finalizers);
    }
  }
}
