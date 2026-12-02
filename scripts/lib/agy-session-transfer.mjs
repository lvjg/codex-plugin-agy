import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { getWorkingTreeDiffStat } from "./git.mjs";
import { runCommand } from "./process.mjs";
import { truncateUtf8Bytes } from "./utf8.mjs";

const MAX_SUMMARY_BYTES = 12 * 1024;
const MAX_LINE_EXCERPT = 500;
const TRUNCATION_NOTICE = "\n\n[Handoff truncated to 12KB budget]";

function getAllowedBrainRoots(extraRoots = []) {
  const home = os.homedir();
  const defaults = [
    path.join(home, ".gemini", "antigravity", "brain"),
    path.join(home, ".gemini", "antigravity-cli", "brain"),
    path.join(home, ".gemini", "antigravity-ide", "brain")
  ];
  return [...defaults, ...extraRoots].filter(Boolean);
}

const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function resolveTranscriptPath({ transcriptPath, conversationId, allowedRoots = [] } = {}) {
  if (typeof transcriptPath === "string" && transcriptPath.trim()) {
    return validateTranscriptPath(transcriptPath.trim(), { allowedRoots });
  }

  const convId = typeof conversationId === "string" ? conversationId.trim() : "";
  if (convId) {
    if (!SAFE_CONVERSATION_ID_RE.test(convId)) {
      throw new Error(`Invalid \`conversationId\` for transcript lookup: ${convId}`);
    }
    const roots = getAllowedBrainRoots(allowedRoots);
    const relativeCandidates = [
      path.join(convId, ".system_generated", "logs", "transcript_full.jsonl"),
      path.join(convId, ".system_generated", "logs", "transcript.jsonl"),
      path.join(convId, "transcript.jsonl")
    ];
    for (const root of roots) {
      for (const rel of relativeCandidates) {
        const candidate = path.join(root, rel);
        try {
          if (fs.statSync(candidate).isFile()) {
            return validateTranscriptPath(candidate, { allowedRoots });
          }
        } catch {
          // Candidate does not exist or is unreadable; try next candidate.
        }
      }
    }
    throw new Error(
      `No transcript file found for conversationId=${convId} under allowed Antigravity brain directories. Pass \`transcriptPath\` explicitly.`
    );
  }

  throw new Error(
    "Missing `transcriptPath` (and no `conversationId` provided to auto-locate it). Supply `transcriptPath` or `conversationId`."
  );
}

export function validateTranscriptPath(transcriptPath, options = {}) {
  if (!transcriptPath || typeof transcriptPath !== "string") {
    throw new Error(
      "Missing `transcriptPath`. Pass an explicit Antigravity transcript.jsonl path or let the PreToolUse hook inject it."
    );
  }

  const expanded = transcriptPath.startsWith("~/")
    ? path.join(os.homedir(), transcriptPath.slice(2))
    : path.resolve(transcriptPath);

  if (path.extname(expanded) !== ".jsonl") {
    throw new Error(`Transcript must be a .jsonl file: ${expanded}`);
  }

  let realSource;
  try {
    realSource = fs.realpathSync(expanded);
  } catch {
    throw new Error(`Transcript file not found: ${expanded}`);
  }

  let stat;
  try {
    stat = fs.statSync(realSource);
  } catch {
    throw new Error(`Transcript file not found: ${expanded}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Transcript path must be a regular file: ${realSource}`);
  }

  const allowedRoots = getAllowedBrainRoots(options.allowedRoots ?? []);
  const withinAllowed = allowedRoots.some((root) => {
    try {
      const realRoot = fs.realpathSync(root);
      const rel = path.relative(realRoot, realSource);
      return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    } catch {
      return false;
    }
  });

  if (!withinAllowed) {
    throw new Error(`Transcript path is outside allowed Antigravity brain directories: ${realSource}`);
  }

  return realSource;
}

function truncateText(text, maxChars = MAX_LINE_EXCERPT) {
  const clean = String(text ?? "").trim();
  if (clean.length <= maxChars) {
    return clean;
  }
  return `${clean.slice(0, maxChars - 3)}...`;
}

export async function extractAntigravityHandoff(cwd, transcriptPath, options = {}) {
  const validPath = resolveTranscriptPath({
    transcriptPath,
    conversationId: options.conversationId,
    allowedRoots: options.allowedRoots ?? []
  });

  const MAX_USER_INPUTS = 8;
  const MAX_PLANNER_RESPONSES = 3;
  const MAX_ERRORS = 5;
  const MAX_TOUCHED_FILES = 30;

  const userInputs = [];
  const plannerResponses = [];
  const errors = [];
  const touchedFiles = new Set();

  const stream = fs.createReadStream(validPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    if (!line.trim()) {
      continue;
    }
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }

    if (step.type === "USER_INPUT" && step.content) {
      userInputs.push(truncateText(step.content, 600));
      if (userInputs.length > MAX_USER_INPUTS) {
        userInputs.shift();
      }
    }

    if (step.type === "PLANNER_RESPONSE" && step.content) {
      plannerResponses.push(truncateText(step.content, 800));
      if (plannerResponses.length > MAX_PLANNER_RESPONSES) {
        plannerResponses.shift();
      }
    }

    if (step.status === "ERROR" && step.content) {
      errors.push(truncateText(step.content, 300));
      if (errors.length > MAX_ERRORS) {
        errors.shift();
      }
    }

    if (touchedFiles.size < MAX_TOUCHED_FILES && Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls) {
        if (touchedFiles.size >= MAX_TOUCHED_FILES) {
          break;
        }
        const args = tc?.args ?? tc?.arguments ?? {};
        for (const key of ["Path", "path", "file", "TargetFile"]) {
          if (typeof args[key] === "string" && args[key].trim()) {
            touchedFiles.add(args[key].trim());
            if (touchedFiles.size >= MAX_TOUCHED_FILES) {
              break;
            }
          }
        }
      }
    }
  }

  const gitStatus = runCommand("git", ["status", "--short"], { cwd }).stdout?.trim() ?? "";
  const gitDiffStat = getWorkingTreeDiffStat(cwd);

  const sections = [
    "# Antigravity Session Handoff",
    `Workspace: ${cwd}`,
    `Source transcript: ${validPath}`
  ];

  if (options.focus?.trim()) {
    sections.push("", "## Immediate Focus", options.focus.trim());
  }

  if (userInputs.length > 0) {
    sections.push("", "## User Goals & Requests");
    for (const req of userInputs) {
      sections.push(`- ${req}`);
    }
  }

  if (touchedFiles.size > 0) {
    sections.push("", "## Referenced / Modified Files");
    for (const file of touchedFiles) {
      sections.push(`- ${file}`);
    }
  }

  if (errors.length > 0) {
    sections.push("", "## Recent Errors Observed");
    for (const err of errors) {
      sections.push(`- ${err}`);
    }
  }

  if (plannerResponses.length > 0) {
    sections.push("", "## Recent Assistant Findings (Last 3 Turns)");
    for (const resp of plannerResponses) {
      sections.push(`---\n${resp}`);
    }
  }

  if (gitStatus || gitDiffStat) {
    sections.push("", "## Current Git State");
    if (gitStatus) {
      sections.push("```text\n" + gitStatus + "\n```");
    }
    if (gitDiffStat) {
      sections.push("```text\n" + gitDiffStat + "\n```");
    }
  }

  const { text: summary } = truncateUtf8Bytes(sections.join("\n"), MAX_SUMMARY_BYTES, TRUNCATION_NOTICE);

  const prompt = [
    "You are receiving a structured handoff from an active Antigravity session.",
    "Acknowledge the goal, current state, and key open items concisely. Do not edit files until the user follows up in this Codex thread.",
    "",
    summary
  ].join("\n");

  return {
    transcriptPath: validPath,
    summaryPreview: truncateText(summary, 500),
    prompt
  };
}
