import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { runCommand } from "./process.mjs";

export function normalizePathInput(raw) {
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
  if (s === "~") {
    return os.homedir();
  }
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

export function canonicalizePath(targetPath) {
  const resolved = path.resolve(targetPath || process.cwd());
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export function hasDotGitMarker(targetDir) {
  try {
    fs.lstatSync(path.join(targetDir, ".git"));
    return true;
  } catch {
    return false;
  }
}

function findGitRootPureFs(startDir) {
  let current = startDir;
  while (true) {
    if (hasDotGitMarker(current)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

export function resolveWorkspaceRoot(cwd = process.cwd()) {
  const startDir = canonicalizePath(cwd);
  const insideDotGitDir = startDir.split(path.sep).includes(".git");

  // Fast pure-FS path (zero child processes): matches `git rev-parse --show-toplevel`
  // for normal repos, linked worktrees (`.git` file), and submodules.
  if (!process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !insideDotGitDir) {
    const fsRoot = findGitRootPureFs(startDir);
    return fsRoot ? canonicalizePath(fsRoot) : startDir;
  }

  const gitTop = runCommand("git", ["rev-parse", "--show-toplevel"], {
    cwd: startDir,
    timeout: 5_000
  });
  if (!gitTop.error && gitTop.status === 0 && gitTop.stdout.trim()) {
    return canonicalizePath(gitTop.stdout.trim());
  }
  return startDir;
}

export function resolveExistingWorkspaceRoot(raw) {
  const normalized = normalizePathInput(raw);
  if (!normalized) {
    return "";
  }
  try {
    const resolved = path.resolve(normalized);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return resolveWorkspaceRoot(resolved);
    }
  } catch {
    // Ignore non-existent or inaccessible paths.
  }
  return "";
}
