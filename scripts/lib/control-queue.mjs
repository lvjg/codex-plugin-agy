import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { resolveControlDir } from "./state-store.mjs";

const STALE_FILE_MS = 60_000;

function ensureControlDir() {
  const dir = resolveControlDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function atomicWriteJson(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export function enqueueControlCommand({ action, jobId, ownerPid = null, payload = {} }) {
  if (!action || !jobId) {
    throw new Error("Control command requires `action` and `jobId`.");
  }
  const dir = ensureControlDir();
  const id = `cmd-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  const cmdPath = path.join(dir, `${id}.cmd.json`);
  const ackPath = path.join(dir, `${id}.ack.json`);
  atomicWriteJson(cmdPath, {
    id,
    action,
    jobId,
    ownerPid,
    payload,
    createdAt: new Date().toISOString()
  });
  return { id, cmdPath, ackPath };
}

export async function waitForControlAck(id, timeoutMs = 4_000) {
  const dir = ensureControlDir();
  const ackPath = path.join(dir, `${id}.ack.json`);
  const cmdPath = path.join(dir, `${id}.cmd.json`);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (fs.existsSync(ackPath)) {
      try {
        const ack = JSON.parse(fs.readFileSync(ackPath, "utf8"));
        try {
          fs.unlinkSync(ackPath);
        } catch {
          // Best-effort cleanup.
        }
        return ack;
      } catch {
        // File might still be flushing; retry briefly.
      }
    }
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 50);
      t.unref?.();
    });
  }

  // Clean up unconsumed command on timeout so it cannot execute unexpectedly later.
  try {
    fs.unlinkSync(cmdPath);
  } catch {
    // Ignore if already claimed.
  }
  return {
    id,
    ok: false,
    timedOut: true,
    error: "Timed out waiting for the active MCP runtime to acknowledge control command."
  };
}

export async function consumeControlCommands(liveJobIds, handler) {
  const dir = resolveControlDir();
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return 0;
  }

  const now = Date.now();
  let processed = 0;

  for (const name of files) {
    const full = path.join(dir, name);
    if (name.endsWith(".ack.json") || name.endsWith(".processing.json") || name.endsWith(".tmp")) {
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > STALE_FILE_MS) {
          fs.unlinkSync(full);
        }
      } catch {
        // Ignore race.
      }
      continue;
    }

    if (!name.endsWith(".cmd.json")) {
      continue;
    }

    let cmd;
    try {
      const st = fs.statSync(full);
      if (now - st.mtimeMs > STALE_FILE_MS) {
        fs.unlinkSync(full);
        continue;
      }
      cmd = JSON.parse(fs.readFileSync(full, "utf8"));
    } catch {
      continue;
    }

    if (!cmd?.id || !cmd?.jobId || !liveJobIds.has(cmd.jobId)) {
      continue;
    }

    const processingPath = path.join(dir, `${cmd.id}.processing.json`);
    try {
      fs.renameSync(full, processingPath);
    } catch {
      // Another loop tick or process claimed it.
      continue;
    }

    const ackPath = path.join(dir, `${cmd.id}.ack.json`);
    try {
      const result = await handler(cmd);
      atomicWriteJson(ackPath, {
        id: cmd.id,
        ok: true,
        result,
        completedAt: new Date().toISOString()
      });
      processed += 1;
    } catch (err) {
      atomicWriteJson(ackPath, {
        id: cmd.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        completedAt: new Date().toISOString()
      });
      processed += 1;
    } finally {
      try {
        fs.unlinkSync(processingPath);
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  return processed;
}
