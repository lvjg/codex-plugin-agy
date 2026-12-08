import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { runCommand } from "./process.mjs";

export function canonicalizePath(targetPath) {
  const resolved = path.resolve(targetPath || process.cwd());
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function findGitRootPureFs(startDir) {
  let current = startDir;
  while (true) {
    const dotGit = path.join(current, ".git");
    try {
      fs.lstatSync(dotGit);
      return current;
    } catch {
      // Not a git root; continue walking upward.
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
