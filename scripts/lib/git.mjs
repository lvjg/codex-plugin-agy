import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { runCommand, runCommandChecked } from "./process.mjs";
import { hasDotGitMarker } from "./workspace.mjs";

const MAX_UNTRACKED_BYTES = 24 * 1024;
const MAX_INLINE_DIFF_BYTES = 200 * 1024;
const MAX_FINGERPRINT_UNTRACKED_BYTES = 256 * 1024;
const MAX_PREVIEW_DIFF_BYTES = 128 * 1024;
const MAX_PREVIEW_UNTRACKED_BYTES = 16 * 1024;

function git(cwd, args, options = {}) {
  return runCommand("git", args, { cwd, ...options });
}

function gitAsync(cwd, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        encoding: "utf8",
        timeout: options.timeout ?? 3_500,
        maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: stdout || "",
          stderr: stderr || ""
        });
      }
    );
  });
}

function gitChecked(cwd, args, options = {}) {
  return runCommandChecked("git", args, { cwd, ...options });
}

function isProbablyText(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) {
      return false;
    }
  }
  return true;
}

export function ensureGitRepository(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (result.error?.code === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.status !== 0) {
    throw new Error(`Not inside a Git repository: ${cwd}`);
  }
  return result.stdout.trim();
}

export function getWorkingTreeDiffStat(cwd) {
  const hasHead = git(cwd, ["rev-parse", "--verify", "HEAD"]).status === 0;
  if (hasHead) {
    return (git(cwd, ["diff", "--stat", "HEAD"]).stdout ?? "").trim();
  }
  return [
    (git(cwd, ["diff", "--cached", "--stat"]).stdout ?? "").trim(),
    (git(cwd, ["diff", "--stat"]).stdout ?? "").trim()
  ]
    .filter(Boolean)
    .join("\n");
}

export function isLinkedWorktree(cwd) {
  const gitDirRes = git(cwd, ["rev-parse", "--git-dir"]);
  const commonDirRes = git(cwd, ["rev-parse", "--git-common-dir"]);
  if (gitDirRes.status !== 0 || commonDirRes.status !== 0) {
    return false;
  }
  const gitDir = path.resolve(cwd, gitDirRes.stdout.trim());
  const commonDir = path.resolve(cwd, commonDirRes.stdout.trim());
  return gitDir !== commonDir;
}

function splitNul(output) {
  return String(output ?? "").split("\0").filter(Boolean);
}

export function validateGitRef(ref, label = "baseRef") {
  const trimmed = typeof ref === "string" ? ref.trim() : "";
  if (!trimmed) {
    throw new Error(`${label} must be a non-empty Git ref.`);
  }
  if (trimmed.startsWith("-") || /[\s\x00-\x1f\x7f]/.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid ${label}: "${ref}". Ref must not start with "-", contain whitespace, or contain "..".`);
  }
  return trimmed;
}

export function detectDefaultBranch(cwd) {
  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith("refs/remotes/origin/")) {
      const shortName = remoteHead.slice("refs/remotes/origin/".length);
      if (git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${shortName}`]).status === 0) {
        return shortName;
      }
      if (git(cwd, ["show-ref", "--verify", "--quiet", remoteHead]).status === 0) {
        return `origin/${shortName}`;
      }
    }
  }

  for (const candidate of ["main", "master", "trunk"]) {
    if (git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]).status === 0) {
      return candidate;
    }
    if (git(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]).status === 0) {
      return `origin/${candidate}`;
    }
  }

  throw new Error("Unable to detect default branch. Specify `baseRef` or use `scope: \"working-tree\"`.");
}

export function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

export function getWorkingTreeState(cwd) {
  const staged = splitNul(gitChecked(cwd, ["diff", "--cached", "--name-only", "-z"]).stdout);
  const unstaged = splitNul(gitChecked(cwd, ["diff", "--name-only", "-z"]).stdout);
  const untracked = splitNul(gitChecked(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout);

  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

export function resolveReviewTarget(cwd, options = {}) {
  ensureGitRepository(cwd);

  const requestedScope = options.scope ?? "auto";
  const rawBaseRef = options.baseRef ?? options.base ?? null;
  const baseRef = rawBaseRef != null && String(rawBaseRef).trim() !== "" ? validateGitRef(String(rawBaseRef)) : null;
  const state = getWorkingTreeState(cwd);

  if (baseRef) {
    return {
      mode: "branch",
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true
    };
  }

  if (requestedScope === "working-tree") {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: true
    };
  }

  if (requestedScope === "branch") {
    const detectedBase = detectDefaultBranch(cwd);
    return {
      mode: "branch",
      label: `branch diff against ${detectedBase}`,
      baseRef: detectedBase,
      explicit: true
    };
  }

  if (requestedScope !== "auto") {
    throw new Error(`Unsupported review scope: ${requestedScope}. Use auto, working-tree, or branch.`);
  }

  if (state.isDirty) {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: false
    };
  }

  const detectedBase = detectDefaultBranch(cwd);
  return {
    mode: "branch",
    label: `branch diff against ${detectedBase}`,
    baseRef: detectedBase,
    explicit: false
  };
}

export function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }
  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.baseRef };
  }
  return null;
}

export function collectReviewContext(cwd, target) {
  const repoRoot = ensureGitRepository(cwd);
  const branch = getCurrentBranch(repoRoot);
  const parts = [`Repository: ${repoRoot}`, `Branch: ${branch}`, `Review target: ${target.label}`];

  if (target.mode === "working-tree") {
    const state = getWorkingTreeState(repoRoot);
    const status = gitChecked(repoRoot, ["status", "--short"]).stdout.trim();
    parts.push("", "Working tree status:", status || "(clean)");

    const stagedRes = git(repoRoot, ["diff", "--cached"], { maxBuffer: MAX_INLINE_DIFF_BYTES + 4096 });
    const unstagedRes = git(repoRoot, ["diff"], { maxBuffer: MAX_INLINE_DIFF_BYTES + 4096 });
    const stagedOk = !stagedRes.error && stagedRes.status === 0;
    const unstagedOk = !unstagedRes.error && unstagedRes.status === 0;
    const combinedDiff = stagedOk && unstagedOk ? [stagedRes.stdout ?? "", unstagedRes.stdout ?? ""].filter(Boolean).join("\n") : "";

    if (stagedOk && unstagedOk && Buffer.byteLength(combinedDiff, "utf8") <= MAX_INLINE_DIFF_BYTES) {
      if (combinedDiff.trim()) {
        parts.push("", "Diff:", combinedDiff.trim());
      }
    } else {
      const stat = getWorkingTreeDiffStat(repoRoot);
      parts.push(
        "",
        "Diff exceeds inline limit; stat summary:",
        stat || "(summary unavailable)",
        "Inspect exact files directly in the repository."
      );
    }

    if (state.untracked.length > 0) {
      parts.push("", "Untracked files:");
      for (const rel of state.untracked.slice(0, 15)) {
        const abs = path.join(repoRoot, rel);
        try {
          const stat = fs.lstatSync(abs);
          if (stat.isSymbolicLink()) {
            parts.push(`- ${rel} (symlink, omitted)`);
          } else if (!stat.isFile()) {
            parts.push(`- ${rel} (non-regular file, omitted)`);
          } else if (stat.size > MAX_UNTRACKED_BYTES) {
            parts.push(`- ${rel} (${stat.size} bytes, omitted)`);
          } else {
            const buf = fs.readFileSync(abs);
            if (buf.length <= MAX_UNTRACKED_BYTES && isProbablyText(buf)) {
              parts.push(`--- ${rel} ---`, buf.toString("utf8"));
            } else {
              parts.push(`- ${rel} (${buf.length} bytes, omitted)`);
            }
          }
        } catch {
          parts.push(`- ${rel} (unreadable)`);
        }
      }
    }
    return parts.join("\n");
  }

  const safeBaseRef = validateGitRef(target.baseRef);
  const resolvedBase = gitChecked(repoRoot, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${safeBaseRef}^{commit}`
  ]).stdout.trim();
  const mergeBase = gitChecked(repoRoot, ["merge-base", "HEAD", resolvedBase]).stdout.trim();
  const range = `${mergeBase}..HEAD`;
  const logSummary = gitChecked(repoRoot, ["log", "--oneline", range]).stdout.trim();
  const stat = gitChecked(repoRoot, ["diff", "--stat", range]).stdout.trim();
  parts.push("", `Commits (${range}):`, logSummary || "(none)", "", "Diff stat:", stat || "(empty)");

  const diffRes = git(repoRoot, ["diff", range], { maxBuffer: MAX_INLINE_DIFF_BYTES + 4096 });
  if (!diffRes.error && diffRes.status === 0 && Buffer.byteLength(diffRes.stdout, "utf8") <= MAX_INLINE_DIFF_BYTES) {
    if (diffRes.stdout.trim()) {
      parts.push("", "Diff:", diffRes.stdout.trim());
    }
  } else {
    parts.push("", "Full diff omitted due to size; inspect the changed files directly in the repository.");
  }

  return parts.join("\n");
}

function hashFallbackTreeState(hasher, repoRoot, state, hasHead) {
  const porcelain = git(repoRoot, ["status", "--porcelain=v1", "-z"], { maxBuffer: 8 * 1024 * 1024 });
  if (!porcelain.error && porcelain.status === 0) {
    hasher.update("STATUS_Z:\0");
    hasher.update(porcelain.stdout ?? "");
  }

  if (hasHead) {
    const rawHead = git(repoRoot, ["diff", "--raw", "-z", "HEAD"], { maxBuffer: 8 * 1024 * 1024 });
    if (!rawHead.error && rawHead.status === 0) {
      hasher.update("RAW_HEAD:\0");
      hasher.update(rawHead.stdout ?? "");
    }
  } else {
    const rawCached = git(repoRoot, ["diff", "--cached", "--raw", "-z"], { maxBuffer: 8 * 1024 * 1024 });
    const rawUnstaged = git(repoRoot, ["diff", "--raw", "-z"], { maxBuffer: 8 * 1024 * 1024 });
    if (!rawCached.error && rawCached.status === 0) {
      hasher.update("RAW_CACHED:\0");
      hasher.update(rawCached.stdout ?? "");
    }
    if (!rawUnstaged.error && rawUnstaged.status === 0) {
      hasher.update("RAW_UNSTAGED:\0");
      hasher.update(rawUnstaged.stdout ?? "");
    }
  }

  const changedFiles = [...new Set([...state.staged, ...state.unstaged])].sort();
  hasher.update("CHANGED_STATS:\0");
  for (const rel of changedFiles) {
    hasher.update(`${rel}\0`);
    const abs = path.join(repoRoot, rel);
    try {
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) {
        hasher.update(`symlink:${fs.readlinkSync(abs)}\0`);
      } else {
        hasher.update(`${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}\0`);
      }
    } catch {
      hasher.update("missing\0");
    }
  }
}

/**
 * Computes a deterministic content fingerprint of the working tree
 * (staged + unstaged diffs + untracked file names/contents).
 * Returns null if the repository has no working-tree changes.
 */
export function computeWorkingTreeFingerprint(cwd) {
  const repoRoot = ensureGitRepository(cwd);
  const state = getWorkingTreeState(repoRoot);
  if (!state.isDirty) {
    return null;
  }

  const hasher = createHash("sha256");

  // Handle repositories with or without an initial commit.
  const hasHead = git(repoRoot, ["rev-parse", "--verify", "HEAD"]).status === 0;
  if (hasHead) {
    const diffHead = git(repoRoot, ["diff", "HEAD"], { maxBuffer: 32 * 1024 * 1024 });
    if (!diffHead.error && diffHead.status === 0) {
      hasher.update("DIFF_HEAD:\n");
      hasher.update(diffHead.stdout ?? "");
    } else {
      hasher.update("DIFF_HEAD_FALLBACK:\n");
      hashFallbackTreeState(hasher, repoRoot, state, true);
    }
  } else {
    const staged = git(repoRoot, ["diff", "--cached"], { maxBuffer: 32 * 1024 * 1024 });
    const unstaged = git(repoRoot, ["diff"], { maxBuffer: 32 * 1024 * 1024 });
    if (!staged.error && staged.status === 0 && !unstaged.error && unstaged.status === 0) {
      hasher.update("DIFF_NO_HEAD:\n");
      hasher.update(staged.stdout ?? "");
      hasher.update(unstaged.stdout ?? "");
    } else {
      hasher.update("DIFF_NO_HEAD_FALLBACK:\n");
      hashFallbackTreeState(hasher, repoRoot, state, false);
    }
  }

  hasher.update("\nUNTRACKED:\n");
  for (const rel of [...state.untracked].sort()) {
    hasher.update(`${rel}\0`);
    const abs = path.join(repoRoot, rel);
    try {
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) {
        hasher.update(`symlink:${fs.readlinkSync(abs)}\0`);
      } else if (!stat.isFile()) {
        hasher.update(`nonfile:${stat.mode}\0`);
      } else {
        hasher.update(`${stat.size}:${stat.mtimeMs}\0`);
        if (stat.size <= MAX_FINGERPRINT_UNTRACKED_BYTES) {
          hasher.update(fs.readFileSync(abs));
        }
      }
    } catch {
      hasher.update("unreadable\0");
    }
    hasher.update("\n");
  }

  return hasher.digest("hex");
}

function parsePorcelainPaths(stdout) {
  const filePaths = [];
  for (const rawLine of (stdout || "").split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    let fp = rawLine.slice(3).trim();
    if (fp.includes(" -> ")) fp = fp.split(" -> ").pop().trim();
    if (fp.startsWith('"') && fp.endsWith('"')) {
      try {
        fp = JSON.parse(fp);
      } catch {
        // Keep raw path.
      }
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

export function computeWorkingTreeSummary(targetDir) {
  if (!targetDir || !fs.existsSync(targetDir)) {
    return { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
  }
  if (!hasDotGitMarker(targetDir)) {
    const check = git(targetDir, ["rev-parse", "--is-inside-work-tree"], { timeout: 3_500 });
    if (check.error || check.status !== 0 || check.stdout.trim() !== "true") {
      return { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
    }
  }
  const stRes = git(targetDir, ["status", "--porcelain=v1"], { timeout: 3_500, maxBuffer: 2 * 1024 * 1024 });
  if (stRes.error || stRes.status !== 0) {
    return { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
  }
  const filePaths = parsePorcelainPaths(stRes.stdout);
  let added = 0;
  let deleted = 0;
  if (filePaths.length > 0) {
    let numRes = git(targetDir, ["diff", "HEAD", "--numstat"], { timeout: 3_500, maxBuffer: 2 * 1024 * 1024 });
    if (numRes.error || numRes.status !== 0) {
      numRes = git(targetDir, ["diff", "--numstat"], { timeout: 3_500, maxBuffer: 2 * 1024 * 1024 });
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

export async function computeWorkingTreeSummaryAsync(targetDir) {
  if (!targetDir || !fs.existsSync(targetDir)) {
    return { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
  }
  if (!hasDotGitMarker(targetDir)) {
    const check = await gitAsync(targetDir, ["rev-parse", "--is-inside-work-tree"]);
    if (!check.ok || check.stdout.trim() !== "true") {
      return { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
    }
  }
  const stRes = await gitAsync(targetDir, ["status", "--porcelain=v1"]);
  if (!stRes.ok) {
    return { isGit: false, filesCount: 0, added: 0, deleted: 0, sampleFiles: [] };
  }
  const filePaths = parsePorcelainPaths(stRes.stdout);
  let added = 0;
  let deleted = 0;
  if (filePaths.length > 0) {
    let numRes = await gitAsync(targetDir, ["diff", "HEAD", "--numstat"]);
    if (!numRes.ok) {
      numRes = await gitAsync(targetDir, ["diff", "--numstat"]);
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

  if (!hasDotGitMarker(targetDir)) {
    const check = git(targetDir, ["rev-parse", "--is-inside-work-tree"], { timeout: 3_500 });
    if (check.error || check.status !== 0 || check.stdout.trim() !== "true") {
      return { ok: true, isGit: false, summary: { files: 0, added: 0, deleted: 0 }, files: [], truncated: false };
    }
  }

  const hasHead = git(targetDir, ["rev-parse", "--verify", "HEAD"], { timeout: 3_500 }).status === 0;
  const stRes = git(targetDir, ["status", "--porcelain=v1", "-uall"], { timeout: 3_500, maxBuffer: 2 * 1024 * 1024 });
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

  const numRes = git(targetDir, hasHead ? ["diff", "HEAD", "--numstat"] : ["diff", "--numstat"], {
    timeout: 3_500,
    maxBuffer: 2 * 1024 * 1024
  });
  const statsMap = new Map();
  for (const line of (numRes.stdout || "").split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const binary = parts[0] === "-" && parts[1] === "-";
    const added = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const deleted = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    statsMap.set(parts.slice(2).join("\t"), { added, deleted, binary });
  }

  const diffRes = git(
    targetDir,
    hasHead ? ["diff", "HEAD", "--unified=3", "--no-color"] : ["diff", "--unified=3", "--no-color"],
    { timeout: 3_500, maxBuffer: 4 * 1024 * 1024 }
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
        if (fstat.isFile() && fstat.size <= MAX_PREVIEW_UNTRACKED_BYTES) {
          const buf = fs.readFileSync(abs);
          if (isProbablyText(buf)) {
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
      const remaining = MAX_PREVIEW_DIFF_BYTES - usedBytes;
      if (remaining <= 0) {
        patch = "";
        fileTruncated = true;
        truncated = true;
      } else if (Buffer.byteLength(patch, "utf8") > remaining) {
        patch = `${patch.slice(0, Math.max(512, Math.floor(remaining * 0.85)))}\n... (truncated)`;
        fileTruncated = true;
        truncated = true;
        usedBytes = MAX_PREVIEW_DIFF_BYTES;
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
