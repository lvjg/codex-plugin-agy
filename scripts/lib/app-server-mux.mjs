import { spawn } from "node:child_process";
import fs from "node:fs";
import process from "node:process";

import { resolveCodexBinary } from "./codex-env.mjs";
import { terminateProcessTree } from "./process.mjs";
import {
  applyTurnNotification,
  createTurnCaptureState,
  extractThreadId,
  failTurn,
  registerThread
} from "./turn-capture.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_POOLED_CLIENTS = 3;
const DEFAULT_INITIALIZE_TIMEOUT_MS = 15_000;

function resolveDefaultIdleTtlMs() {
  const raw = Number(process.env.CODEX_IDLE_TTL_MS);
  return Number.isFinite(raw) && raw >= 5_000 ? raw : DEFAULT_IDLE_TTL_MS;
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.2.0";
  } catch {
    return "0.2.0";
  }
}

const DEFAULT_CLIENT_INFO = {
  title: "Codex Bridge",
  name: "Antigravity",
  version: readPackageVersion()
};

const DEFAULT_CAPABILITIES = {
  experimentalApi: false,
  requestAttestation: false,
  optOutNotificationMethods: [
    "item/reasoning/textDelta",
    "item/commandExecution/outputDelta",
    "item/fileChange/outputDelta"
  ]
};

function createProtocolError(message, data = undefined) {
  const err = new Error(message);
  err.data = data;
  if (data && typeof data.code === "number") {
    err.rpcCode = data.code;
  }
  return err;
}

export class MuxAppServerClient {
  constructor(workspaceRoot, options = {}) {
    this.workspaceRoot = workspaceRoot;
    const explicitCodexBin = typeof options.codexBin === "string" ? options.codexBin.trim() : "";
    this.codexBin = explicitCodexBin ? resolveCodexBinary(explicitCodexBin) : resolveCodexBinary();
    this.env = options.env ?? process.env;
    this.clientInfo = options.clientInfo ?? DEFAULT_CLIENT_INFO;
    this.capabilities = options.capabilities ?? DEFAULT_CAPABILITIES;
    this.initializeTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;

    this.child = null;
    this.nextId = 1;
    this.pendingRequests = new Map();
    this.lineBuffer = "";
    this.stderr = "";
    this.closed = false;
    this.initialized = false;
    this.lastActivityAt = Date.now();

    // Many-to-one reverse index: Map<rootOrChildThreadId, CaptureRegistration>
    this.threadToCapture = new Map();
    this.activeCaptures = new Set();
    // Server-initiated requests awaiting host approval/input (approvalPolicy: "on-request")
    this.pendingServerRequests = new Map();
    this.onServerRequest = options.onServerRequest ?? null;
    this.onServerRequestResolved = options.onServerRequestResolved ?? null;
  }

  static async connect(workspaceRoot, options = {}) {
    const client = new MuxAppServerClient(workspaceRoot, options);
    await client.start();
    return client;
  }

  get activeCaptureCount() {
    return this.activeCaptures.size;
  }

  hasActiveCapture(threadId) {
    return Boolean(threadId && this.threadToCapture.has(threadId));
  }

  getPendingServerRequest(requestId) {
    return this.pendingServerRequests.get(requestId) ?? null;
  }

  async start() {
    if (!this.codexBin) {
      throw new Error("Codex CLI binary not found. Install `@openai/codex` or set CODEX_BIN.");
    }

    const child = spawn(this.codexBin, ["app-server"], {
      cwd: this.workspaceRoot,
      env: this.env,
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.child = child;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk) => {
      try {
        this.#handleStdoutChunk(chunk);
      } catch (err) {
        process.stderr.write(
          `[codex-bridge] Unhandled app-server stdout handler error: ${err instanceof Error ? err.stack : String(err)}\n`
        );
      }
    });
    child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
      if (this.stderr.length > 64 * 1024) {
        this.stderr = this.stderr.slice(-32 * 1024);
      }
    });

    child.on("error", (error) => {
      this.#handleExit(createProtocolError(`codex app-server spawn error: ${error.message}`));
    });

    child.on("exit", (code, signal) => {
      if (!this.closed) {
        const detail = this.stderr.trim() ? ` (${this.stderr.trim().slice(-400)})` : "";
        this.#handleExit(
          createProtocolError(
            `codex app-server exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${detail}`
          )
        );
      }
    });

    try {
      await this.request(
        "initialize",
        {
          clientInfo: this.clientInfo,
          capabilities: this.capabilities
        },
        { timeoutMs: this.initializeTimeoutMs }
      );
      this.notify("initialized", {});
      this.initialized = true;
    } catch (err) {
      await this.close().catch(() => {});
      throw err;
    }
  }

  #sendMessage(message) {
    if (this.closed || !this.child?.stdin || this.child.stdin.destroyed) {
      throw new Error("codex app-server transport is closed.");
    }
    this.lastActivityAt = Date.now();
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params = {}, options = {}) {
    if (this.closed) {
      return Promise.reject(new Error("codex app-server client is closed."));
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolve, reject) => {
      let timer = null;
      const clearTimer = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };

      if (typeof options.timeoutMs === "number" && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          timer = null;
          if (!this.pendingRequests.has(id)) {
            return;
          }
          this.pendingRequests.delete(id);
          reject(createProtocolError(`codex app-server ${method} timed out after ${options.timeoutMs}ms.`));
        }, options.timeoutMs);
        timer.unref?.();
      }

      this.pendingRequests.set(id, {
        resolve: (value) => {
          clearTimer();
          resolve(value);
        },
        reject: (err) => {
          clearTimer();
          reject(err);
        },
        method,
        onResultSync: typeof options.onResultSync === "function" ? options.onResultSync : null
      });
      try {
        this.#sendMessage({ id, method, params });
      } catch (err) {
        clearTimer();
        this.pendingRequests.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params = {}) {
    if (this.closed) {
      return;
    }
    this.#sendMessage({ method, params });
  }

  respondToServerRequest(requestId, { result, error, expectedJobId = null }) {
    const entry = this.pendingServerRequests.get(requestId);
    if (!entry) {
      throw new Error(`No pending server request found for requestId=${requestId}.`);
    }
    if (expectedJobId && entry.jobId !== expectedJobId) {
      throw new Error(
        `Server request ${requestId} belongs to job ${entry.jobId ?? "unknown"}, not ${expectedJobId}.`
      );
    }
    this.pendingServerRequests.delete(requestId);
    if (error) {
      this.#sendMessage({ id: entry.rawId, error });
    } else {
      this.#sendMessage({ id: entry.rawId, result: result ?? {} });
    }
    return entry;
  }

  registerCapture(rootThreadId, options = {}) {
    if (this.threadToCapture.has(rootThreadId)) {
      const existing = this.threadToCapture.get(rootThreadId);
      throw new Error(
        `Thread ${rootThreadId} already has an active turn (jobId=${existing?.jobId ?? "unknown"}). Wait for it to finish, steer it, or fork the thread.`
      );
    }

    const capture = createTurnCaptureState(rootThreadId, {
      ...options,
      onThreadRegistered: (childThreadId) => {
        this.threadToCapture.set(childThreadId, entry);
      }
    });

    const entry = {
      capture,
      approvalPolicy: options.approvalPolicy ?? "never",
      jobId: options.jobId ?? null,
      cleanup: () => {
        this.activeCaptures.delete(entry);
        for (const tid of capture.threadIds) {
          if (this.threadToCapture.get(tid) === entry) {
            this.threadToCapture.delete(tid);
          }
        }
      }
    };

    this.activeCaptures.add(entry);
    this.threadToCapture.set(rootThreadId, entry);

    // Ensure cleanup once capture finishes.
    capture.completion.finally(() => {
      entry.cleanup();
    });

    return entry;
  }

  bindExtraThread(entry, extraThreadId, makePrimary = false) {
    if (!extraThreadId) {
      return;
    }
    registerThread(entry.capture, extraThreadId);
    this.threadToCapture.set(extraThreadId, entry);
    if (makePrimary) {
      entry.capture.threadId = extraThreadId;
    }
  }

  #handleStdoutChunk(chunk) {
    this.lineBuffer += chunk;
    let nl = this.lineBuffer.indexOf("\n");
    while (nl !== -1) {
      const line = this.lineBuffer.slice(0, nl);
      this.lineBuffer = this.lineBuffer.slice(nl + 1);
      this.#handleLine(line);
      nl = this.lineBuffer.indexOf("\n");
    }
  }

  #handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch (err) {
      this.#handleExit(createProtocolError(`Failed to parse codex app-server JSONL: ${err.message}`, { line: trimmed }));
      return;
    }

    this.lastActivityAt = Date.now();

    // 1. Server-initiated JSON-RPC request (approvals / user input)
    if (message.id !== undefined && message.method) {
      try {
        this.#handleServerRequest(message);
      } catch (err) {
        process.stderr.write(
          `[codex-bridge] Error handling server request ${message.method}: ${err instanceof Error ? err.message : String(err)}\n`
        );
      }
      return;
    }

    // 2. Response to our client request
    if (message.id !== undefined) {
      const pending = this.pendingRequests.get(message.id);
      if (!pending) {
        return;
      }
      this.pendingRequests.delete(message.id);
      if (message.error) {
        pending.reject(
          createProtocolError(message.error.message ?? `codex app-server ${pending.method} failed.`, message.error)
        );
      } else {
        const result = message.result ?? {};
        try {
          pending.onResultSync?.(result);
        } catch (syncErr) {
          pending.reject(syncErr);
          return;
        }
        pending.resolve(result);
      }
      return;
    }

    // 3. Server notification: route via many-to-one thread index
    if (message.method) {
      try {
        this.#routeNotification(message);
      } catch (err) {
        process.stderr.write(
          `[codex-bridge] Error routing notification ${message.method}: ${err instanceof Error ? err.message : String(err)}\n`
        );
      }
    }
  }

  #handleServerRequestResolved(message) {
    const rawReqId = message.params?.requestId ?? message.params?.id ?? null;
    if (rawReqId === null || rawReqId === undefined) {
      return;
    }

    let key = null;
    let entry = null;
    const directKey = String(rawReqId);
    const prefixedKey = `req-${directKey}`;
    if (this.pendingServerRequests.has(prefixedKey)) {
      key = prefixedKey;
      entry = this.pendingServerRequests.get(prefixedKey);
    } else if (this.pendingServerRequests.has(directKey)) {
      key = directKey;
      entry = this.pendingServerRequests.get(directKey);
    } else {
      for (const [k, candidate] of this.pendingServerRequests.entries()) {
        if (String(candidate.rawId) === directKey) {
          key = k;
          entry = candidate;
          break;
        }
      }
    }

    if (!entry) {
      return;
    }
    this.pendingServerRequests.delete(key);
    try {
      this.onServerRequestResolved?.(entry);
    } catch (err) {
      process.stderr.write(
        `[codex-bridge] Error in onServerRequestResolved handler: ${err instanceof Error ? err.message : String(err)}\n`
      );
    }
  }

  #routeNotification(message) {
    if (message.method === "serverRequest/resolved") {
      this.#handleServerRequestResolved(message);
      return;
    }

    const threadId = extractThreadId(message);
    if (threadId) {
      const entry = this.threadToCapture.get(threadId);
      if (entry) {
        applyTurnNotification(entry.capture, message);
        return;
      }
    }

    // Route subagent thread/started strictly via parentThreadId.
    if (message.method === "thread/started") {
      const parentThreadId =
        message.params?.thread?.parentThreadId ??
        message.params?.parentThreadId ??
        null;
      if (parentThreadId) {
        const parentEntry = this.threadToCapture.get(parentThreadId);
        if (parentEntry) {
          applyTurnNotification(parentEntry.capture, message);
        }
      }
    }
  }

  #handleServerRequest(message) {
    const threadId = extractThreadId(message);
    const entry = threadId ? this.threadToCapture.get(threadId) : null;

    if (entry && entry.approvalPolicy === "on-request" && typeof this.onServerRequest === "function") {
      const requestId = `req-${String(message.id)}`;
      const record = {
        requestId,
        rawId: message.id,
        method: message.method,
        params: message.params ?? {},
        threadId,
        jobId: entry.jobId,
        createdAt: new Date().toISOString()
      };
      this.pendingServerRequests.set(requestId, record);
      try {
        this.onServerRequest(record);
        return;
      } catch (err) {
        this.pendingServerRequests.delete(requestId);
        process.stderr.write(
          `[codex-bridge] onServerRequest callback failed: ${err instanceof Error ? err.message : String(err)}\n`
        );
        try {
          this.#sendMessage({
            id: message.id,
            error: {
              code: -32603,
              message: `Host failed to queue server request: ${err instanceof Error ? err.message : String(err)}`
            }
          });
        } catch {
          // Transport may already be closed.
        }
        return;
      }
    }

    try {
      this.#sendMessage({
        id: message.id,
        error: {
          code: -32601,
          message: `Unsupported server request in non-interactive mode: ${message.method}`
        }
      });
    } catch {
      // Transport may already be closed.
    }
  }

  #terminateState(error) {
    if (this.closed) {
      return false;
    }
    this.closed = true;

    for (const pending of this.pendingRequests.values()) {
      pending.reject(error);
    }
    this.pendingRequests.clear();

    for (const entry of [...this.activeCaptures]) {
      failTurn(entry.capture, error);
    }
    this.activeCaptures.clear();
    this.threadToCapture.clear();
    this.pendingServerRequests.clear();
    return true;
  }

  #handleExit(error) {
    this.#terminateState(error);
  }

  async close() {
    if (!this.#terminateState(new Error("codex app-server client closed."))) {
      return;
    }

    if (this.child) {
      const child = this.child;
      const pid = child.pid;
      this.child = null;
      try {
        child.stdin?.end();
      } catch {
        // Ignore stdin close failure.
      }
      terminateProcessTree(pid, { signal: "SIGTERM" });
      if (process.platform !== "win32" && pid) {
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            terminateProcessTree(pid, { signal: "SIGKILL" });
          }
        }, 2_000);
        killTimer.unref?.();
      }
    }
  }
}

export class WorkspaceAppServerPool {
  constructor(options = {}) {
    this.options = options;
    this.idleTtlMs = options.idleTtlMs ?? resolveDefaultIdleTtlMs();
    this.maxClients = Number.isInteger(options.maxClients) && options.maxClients > 0
      ? options.maxClients
      : DEFAULT_MAX_POOLED_CLIENTS;
    this.clients = new Map();
    this.connecting = new Map();
    this.closed = false;
    this.reaperTimer = null;
  }

  #ensureReaperRunning() {
    if (this.closed || this.reaperTimer || this.clients.size === 0) {
      return;
    }
    const intervalMs = Math.min(60_000, Math.max(2_000, Math.floor(this.idleTtlMs / 3)));
    this.reaperTimer = setInterval(() => this.reapIdleClients(), intervalMs);
    this.reaperTimer.unref?.();
  }

  #stopReaperIfEmpty() {
    if (this.clients.size === 0 && this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
  }

  #evictExcessIdleClients() {
    while (this.clients.size > this.maxClients) {
      let oldestRoot = null;
      let oldestAt = Infinity;
      for (const [root, client] of this.clients.entries()) {
        if (client.closed) {
          this.clients.delete(root);
          oldestRoot = null;
          break;
        }
        if (client.activeCaptureCount === 0 && client.lastActivityAt < oldestAt) {
          oldestAt = client.lastActivityAt;
          oldestRoot = root;
        }
      }
      if (!oldestRoot) {
        if (this.clients.size <= this.maxClients) break;
        // All remaining clients have active captures; never kill an in-flight turn.
        break;
      }
      const victim = this.clients.get(oldestRoot);
      this.clients.delete(oldestRoot);
      victim?.close?.().catch(() => {});
    }
  }

  #getAliveClientForRoot(workspaceRoot) {
    const existing = this.clients.get(workspaceRoot);
    if (existing && !existing.closed) {
      existing.lastActivityAt = Date.now();
      return existing;
    }
    if (existing?.closed) {
      this.clients.delete(workspaceRoot);
      this.#stopReaperIfEmpty();
    }
    return null;
  }

  getAliveClient(cwd) {
    if (this.closed) {
      return null;
    }
    return this.#getAliveClientForRoot(resolveWorkspaceRoot(cwd));
  }

  async getClient(cwd, perCallOptions = {}) {
    if (this.closed) {
      throw new Error("WorkspaceAppServerPool is closed.");
    }

    const workspaceRoot = resolveWorkspaceRoot(cwd);
    const existing = this.#getAliveClientForRoot(workspaceRoot);
    if (existing) {
      return existing;
    }

    if (this.connecting.has(workspaceRoot)) {
      return this.connecting.get(workspaceRoot);
    }

    const promise = MuxAppServerClient.connect(workspaceRoot, {
      ...this.options,
      ...perCallOptions
    })
      .then(async (client) => {
        this.connecting.delete(workspaceRoot);
        if (this.closed) {
          await client.close().catch(() => {});
          throw new Error("WorkspaceAppServerPool is closed.");
        }
        this.clients.set(workspaceRoot, client);
        this.#evictExcessIdleClients();
        this.#ensureReaperRunning();
        return client;
      })
      .catch((err) => {
        this.connecting.delete(workspaceRoot);
        throw err;
      });

    this.connecting.set(workspaceRoot, promise);
    return promise;
  }

  getStatus(cwd) {
    const workspaceRoot = resolveWorkspaceRoot(cwd);
    const client = this.clients.get(workspaceRoot);
    return {
      workspaceRoot,
      alive: Boolean(client && !client.closed),
      activeCaptures: client && !client.closed ? client.activeCaptureCount : 0,
      pooledWorkspaces: this.clients.size
    };
  }

  reapIdleClients() {
    const now = Date.now();
    for (const [workspaceRoot, client] of this.clients.entries()) {
      if (client.closed) {
        this.clients.delete(workspaceRoot);
        continue;
      }
      if (client.activeCaptureCount === 0 && now - client.lastActivityAt > this.idleTtlMs) {
        this.clients.delete(workspaceRoot);
        client.close().catch(() => {});
      }
    }
    this.#stopReaperIfEmpty();
  }

  async closeAll() {
    this.closed = true;
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    const closes = [];
    for (const client of this.clients.values()) {
      closes.push(client.close().catch(() => {}));
    }
    const inFlight = [...this.connecting.values()].map((promise) =>
      promise
        .then((client) => client?.close?.().catch(() => {}))
        .catch(() => {})
    );
    this.clients.clear();
    this.connecting.clear();
    await Promise.allSettled([...closes, ...inFlight]);
  }
}
