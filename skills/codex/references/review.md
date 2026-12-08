# Codex Review & Adversarial Audit

Delegate read-only code review to local Codex via `codex_review` (runs natively in background via Antigravity MCP background execution).

## Mode Selection

- **Standard (`mode: "standard"`)**: Native Codex `review/start` against working-tree changes or a branch diff. Does **not** accept custom `focus` text or `effort` overrides.
- **Adversarial (`mode: "adversarial"`)**: Grounded adversarial audit challenging design assumptions, failure modes, race conditions, and security boundaries; supports `focus` and `effort`, and returns structured JSON (`verdict`, `summary`, `findings`, `next_steps`).
- Whenever the user asks for an adversarial audit **or** supplies custom focus instructions, use `mode: "adversarial"` and pass `focus`.

## Workflow

1. Resolve target repository (`cwd` or `project`), `scope` (`"auto"` default, `"working-tree"`, or `"branch"`), optional `baseRef`, and any user-specified `model` / `effort` / `serviceTier` (`effort` and `serviceTier` apply to `mode: "adversarial"` only).
2. When constructing `focus` for `mode: "adversarial"` (especially on re-reviews), explicitly include the re-review delta scope, non-goals, and any rejected premises or retired compatibility paths so Codex stays bounded and does not revive rejected designs.
3. Call `codex_review` (`conversationId` is auto-injected by the plugin's `PreToolUse` hook).
4. If `codex_review` reports Codex is missing or unauthenticated, stop and direct the user to run `/codex setup`.
5. Present results faithfully without softening `critical` or `high` findings:
   - Standard mode: preserve Codex's review text, `elapsedMs`, `tokenUsage` (if present), `jobId`, `threadId`, and `logPath`.
   - Adversarial mode: lead with `verdict` and `summary`, then list findings with `severity`, `file:line_start-line_end`, `title`, `body`, `confidence`, and `recommendation`, followed by `next_steps`, `elapsedMs`, `tokenUsage`, `jobId`, `threadId`, and `logPath`.
