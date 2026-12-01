---
name: codex
description: >-
  Unified router for local OpenAI Codex subagent workflows: standard or
  adversarial code review, autonomous debugging/implementation rescue,
  background job status/cancel/steer, setup/review-gate configuration, and
  session transfer. Use when the user invokes /codex or asks to delegate
  review, debugging, implementation, or session handoff to Codex.
---

# Codex Bridge Router

You are the single routing entrypoint for local OpenAI Codex workflows (`codex-bridge_runtime` MCP tools).

## Routing Rules

1. Match the user's explicit subcommand (`/codex <subcommand> ...`) or natural-language intent against the table below.
2. Read **only** the matched reference file (`references/<file>.md`) before executing MCP tools; do **not** scan or bulk-read the `references/` directory.
3. Respect the trigger policy: never proactively invoke `cancel`, `setup` (config mutations), or `transfer` unless the user explicitly asks.
4. Forward any user-specified model or reasoning effort across supported workflows:
   - Leave `model` and `effort` unset by default (inherits `~/.codex/config.toml`).
   - When the user specifies a model (e.g. `--model gpt-5.4`, `gpt-5.4-mini`, `o3`, or natural language like "用 gpt-5.4-mini"), pass it verbatim as `model` (map shorthand `spark` to `gpt-5.3-codex-spark`).
   - When the user specifies reasoning effort (`low`, `medium`, `high`, `xhigh`), pass it as `effort`.
5. Forward `conversationId` and `transcriptPath` injected by `SessionStart` (`[codex-bridge] ...`) when calling MCP tools.
6. If the request is a simple single-step edit that does not benefit from Codex delegation, handle it directly instead of routing to Codex.

## Intent Routing Table

| Intent / Subcommand | Reference to Read | Trigger Policy | When to Use |
| :--- | :--- | :--- | :--- |
| `review` / `adversarial` | `references/review.md` | Model proactive + User explicit | Read-only standard diff review or structured adversarial audit (custom focus automatically routes to adversarial). |
| `rescue` / `run` / `steer` / `fork` | `references/rescue.md` (+ `references/prompting.md` for complex briefs) | Model proactive + User explicit | Deep debugging, root-cause diagnosis, multi-file implementation, continuing a prior Codex thread, mid-flight steering, or forking a thread. |
| `status` / `result` / `cancel` | `references/jobs.md` | `status`/`result`: as needed; **`cancel`: user explicit only** | Inspect active/recent jobs, fetch full output or log tail by `jobId`, interrupt a running turn, or clean up an isolated worktree. |
| `setup` | `references/setup.md` | **User explicit only** (or guide user when CLI/auth fails) | Check local Codex CLI, version, default model, auth status, or toggle workspace `stopReviewGate`. |
| `transfer` | `references/transfer.md` | **User explicit only** | Compress and transfer the current Antigravity conversation into a persistent Codex thread (`codex resume <threadId>`). |
