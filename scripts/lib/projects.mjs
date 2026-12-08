import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { listTrackedWorkspaceRoots } from "./state-store.mjs";
import { canonicalizePath, resolveWorkspaceRoot } from "./workspace.mjs";

const DEFAULT_CODEX_CONFIG_PATH = path.join(os.homedir(), ".codex", "config.toml");
const DEFAULT_AGY_CONFIG_PATH = path.join(os.homedir(), ".gemini", "config", "config.json");

function expandHome(inputPath) {
  const s = String(inputPath ?? "").trim();
  if (!s) {
    return "";
  }
  if (s === "~") {
    return os.homedir();
  }
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function normalizeUriOrPath(raw) {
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
  return expandHome(s);
}

function isExistingDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function parseCodexConfigProjects(configPath = DEFAULT_CODEX_CONFIG_PATH) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch {
    return [];
  }

  const paths = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    const doubleQuoted = trimmed.match(/^\[projects\."((?:[^"\\]|\\.)+)"\]$/);
    if (doubleQuoted) {
      const unescaped = doubleQuoted[1].replace(/\\(["\\])/g, "$1");
      if (unescaped) {
        paths.push(unescaped);
      }
      continue;
    }
    const singleQuoted = trimmed.match(/^\[projects\.'([^']+)'\]$/);
    if (singleQuoted && singleQuoted[1]) {
      paths.push(singleQuoted[1]);
    }
  }
  return paths;
}

export function listKnownProjects(options = {}) {
  const configPath = options.configPath ?? process.env.CODEX_CONFIG_PATH ?? DEFAULT_CODEX_CONFIG_PATH;
  const workspacePaths = Array.isArray(options.workspacePaths) ? options.workspacePaths : [];
  const includeState = options.includeState !== false;

  const byCanonical = new Map();

  const addCandidate = (rawPath, source, lastUsedAt = null, jobCount = 0) => {
    const normalized = normalizeUriOrPath(rawPath);
    if (!normalized) {
      return;
    }
    const resolved = path.resolve(normalized);
    if (!isExistingDirectory(resolved)) {
      return;
    }
    const root = resolveWorkspaceRoot(resolved);
    if (!isExistingDirectory(root)) {
      return;
    }
    const canonical = canonicalizePath(root);
    const existing = byCanonical.get(canonical);
    if (existing) {
      if (!existing.lastUsedAt && lastUsedAt) {
        existing.lastUsedAt = lastUsedAt;
      } else if (existing.lastUsedAt && lastUsedAt && lastUsedAt > existing.lastUsedAt) {
        existing.lastUsedAt = lastUsedAt;
      }
      if (jobCount > (existing.jobCount || 0)) {
        existing.jobCount = jobCount;
      }
      return;
    }
    byCanonical.set(canonical, {
      name: path.basename(root) || root,
      path: root,
      source,
      lastUsedAt: lastUsedAt ?? null,
      jobCount: jobCount || 0
    });
  };

  for (const wp of workspacePaths) {
    addCandidate(wp, "workspace", null, 0);
  }

  if (includeState) {
    for (const entry of listTrackedWorkspaceRoots()) {
      addCandidate(entry.workspaceRoot, "codex-bridge", entry.updatedAt ?? null, entry.jobCount ?? 0);
    }
  }

  for (const cfgPath of parseCodexConfigProjects(configPath)) {
    addCandidate(cfgPath, "codex-config", null, 0);
  }

  return [...byCanonical.values()].sort((a, b) => {
    if (a.source === "workspace" && b.source !== "workspace") return -1;
    if (b.source === "workspace" && a.source !== "workspace") return 1;
    const ta = a.lastUsedAt ?? "";
    const tb = b.lastUsedAt ?? "";
    if (ta !== tb) return tb.localeCompare(ta);
    return a.name.localeCompare(b.name);
  });
}

export function resolveProjectCwd(options = {}) {
  const rawCwd = typeof options.cwd === "string" ? options.cwd.trim() : "";
  if (rawCwd) {
    return path.resolve(normalizeUriOrPath(rawCwd));
  }

  const rawProject = typeof options.project === "string" ? options.project.trim() : "";
  if (!rawProject) {
    return null;
  }

  const expanded = normalizeUriOrPath(rawProject);
  if (path.isAbsolute(expanded) && isExistingDirectory(expanded)) {
    return path.resolve(expanded);
  }

  const known = listKnownProjects({
    workspacePaths: options.workspacePaths,
    configPath: options.configPath,
    includeState: options.includeState
  });

  const queryLower = rawProject.toLowerCase();
  const exactMatches = known.filter(
    (p) => p.name.toLowerCase() === queryLower || p.path.toLowerCase() === queryLower
  );

  if (exactMatches.length === 1) {
    return exactMatches[0].path;
  }

  if (exactMatches.length > 1) {
    const list = exactMatches.map((p) => `- ${p.name}: ${p.path} (${p.source})`).join("\n");
    throw new Error(
      `Ambiguous project "${rawProject}" matches multiple directories:\n${list}\nPass \`cwd\` explicitly to disambiguate.`
    );
  }

  const partialMatches = known.filter(
    (p) => p.name.toLowerCase().includes(queryLower) || p.path.toLowerCase().includes(queryLower)
  );
  if (partialMatches.length > 0) {
    const list = partialMatches
      .slice(0, 8)
      .map((p) => `- ${p.name}: ${p.path} (${p.source})`)
      .join("\n");
    throw new Error(
      `Project "${rawProject}" not found by exact name. Matching candidates:\n${list}\nPass \`cwd\` explicitly or confirm the exact project name.`
    );
  }

  throw new Error(
    `Project "${rawProject}" not found in active workspaces, codex-bridge history, or ~/.codex/config.toml. Pass \`cwd\` explicitly.`
  );
}

export function isSidecarEnabled(
  sidecarId = "codex-bridge/codex-console",
  configPath = process.env.ANTIGRAVITY_CONFIG_PATH ?? DEFAULT_AGY_CONFIG_PATH
) {
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    const entry = parsed?.sidecars?.[sidecarId];
    if (!entry || typeof entry !== "object") {
      return false;
    }
    return entry.enabled !== false;
  } catch {
    return false;
  }
}
