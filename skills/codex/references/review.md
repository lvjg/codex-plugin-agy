# Codex Review & Adversarial Audit

Delegate read-only code review to local Codex via `codex_review` (runs natively in background via Antigravity MCP background execution).

## Mode Selection

- **Standard (`mode: "standard"`)**: Native Codex `review/start` against working-tree changes or a branch diff. Does **not** accept custom `focus` text.
- **Adversarial (`mode: "adversarial"`)**: Grounded adversarial audit challenging design assumptions, failure modes, race conditions, and security boundaries; returns structured JSON (`verdict`, `summary`, `findings`, `next_steps`).
- Whenever the user asks for an adversarial audit **or** supplies custom focus instructions, use `mode: "adversarial"` and pass `focus`.

## Workflow

1. Resolve `cwd` (repository root), `scope` (`"auto"` default, `"working-tree"`, or `"branch"`), optional `baseRef`, and optional `model` / `effort` (leave unset by default to inherit `~/.codex/config.toml`; pass through any user-specified model name, mapping `spark` -> `gpt-5.3-codex-spark`).
2. Call `codex_review`, forwarding `conversationId` if present.
3. If `codex_review` reports Codex is missing or unauthenticated, stop and direct the user to run `/codex setup`.
4. Present results faithfully without softening `critical` or `high` findings:
   - Standard mode: preserve Codex's review text, `jobId`, `threadId`, and `logPath`.
   - Adversarial mode: lead with `verdict` and `summary`, then list findings with `severity`, `file:line_start-line_end`, `title`, `body`, `confidence`, and `recommendation`, followed by `next_steps`, `jobId`, `threadId`, and `logPath`.
