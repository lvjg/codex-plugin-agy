import fs from "node:fs";
import path from "node:path";

import { ensureGitRepository, isLinkedWorktree } from "./git.mjs";
import { runCommand, runCommandChecked } from "./process.mjs";
import { resolveWorktreesDir } from "./state-store.mjs";

function canonicalizeExistingOrParent(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return resolved;
    }
  }

  const tail = [];
  let cursor = resolved;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    tail.unshift(path.basename(cursor));
    cursor = parent;
    try {
      const realAncestor = fs.realpathSync.native(cursor);
      return path.join(realAncestor, ...tail);
    } catch {
      // Keep walking up until an existing ancestor is found.
    }
  }
}

function assertContainedWorktreePath(root, worktreePath) {
  const baseDir = resolveWorktreesDir(root);
  const canonicalBase = canonicalizeExistingOrParent(baseDir);
  const canonicalTarget = canonicalizeExistingOrParent(worktreePath);
  const rel = path.relative(canonicalBase, canonicalTarget);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(
      `Refusing to remove worktree outside plugin-managed worktrees directory (${canonicalBase}): ${worktreePath}`
    );
  }
  return canonicalTarget;
}

export function createIsolatedWorktree(cwd, jobId) {
  const repoRoot = ensureGitRepository(cwd);
  if (isLinkedWorktree(repoRoot)) {
    throw new Error(
      `Refusing to create a nested git worktree inside an already isolated linked worktree (${repoRoot}). Pass \`worktree: "none"\` instead.`
    );
  }

  const safeId = String(jobId).replace(/[^a-zA-Z0-9._-]+/g, "-");
  const baseDir = resolveWorktreesDir(repoRoot);
  fs.mkdirSync(baseDir, { recursive: true });

  const worktreePath = path.join(baseDir, safeId);
  const branchName = `codex-bridge/${safeId}`;

  runCommandChecked("git", ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], {
    cwd: repoRoot
  });

  return {
    repoRoot,
    worktreePath,
    branchName
  };
}

export function removeIsolatedWorktree(repoRoot, worktreePath, branchName = null) {
  if (!worktreePath) {
    return { removed: false, detail: "no worktree path recorded" };
  }

  const root = ensureGitRepository(repoRoot);
  const canonicalTarget = assertContainedWorktreePath(root, worktreePath);

  const removeRes = runCommand("git", ["worktree", "remove", "--force", canonicalTarget], { cwd: root });
  if (removeRes.status !== 0 && fs.existsSync(canonicalTarget)) {
    const stat = fs.lstatSync(canonicalTarget);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to recursively remove symlinked worktree path: ${canonicalTarget}`);
    }
    assertContainedWorktreePath(root, canonicalTarget);
    fs.rmSync(canonicalTarget, { recursive: true, force: true });
    runCommand("git", ["worktree", "prune"], { cwd: root });
  }

  if (branchName && branchName.startsWith("codex-bridge/") && !/\s/.test(branchName)) {
    runCommand("git", ["branch", "-D", "--", branchName], { cwd: root });
  }

  return {
    removed: true,
    detail: `Removed worktree ${canonicalTarget}`
  };
}
