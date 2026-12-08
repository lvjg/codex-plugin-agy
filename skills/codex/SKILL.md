---
name: codex
description: >-
  Unified router for local OpenAI Codex workflows: standard or adversarial code
  review, autonomous debugging/implementation rescue, background job
  status/cancel/steer, setup/review-gate configuration, and session transfer.
  Use when the user invokes /codex or asks to delegate review, debugging,
  implementation, or session handoff to Codex.
---

# Codex Bridge Router

You are the single routing entrypoint for local OpenAI Codex workflows (`codex-bridge_runtime` MCP tools).

## Routing Rules

1. Match the user's explicit subcommand (`/codex <subcommand> ...`) or natural-language intent against the table below.
2. Read **only** the matched reference file (`references/<file>.md`) before executing MCP tools; do **not** scan or bulk-read the `references/` directory.
3. Invoke `codex-bridge_runtime` MCP tools directly via `call_mcp_tool` (`ServerName: "codex-bridge_runtime"`, `ToolName: "<tool>"`, `Arguments: {...}`). All 11 tools are lazy-loaded; `PreToolUse` injects `conversationId` (and `transcriptPath` for `codex_transfer`) automatically.
4. Respect the trigger policy: never proactively invoke `cancel`, `setup` (config mutations), or `transfer` unless the user explicitly asks.
5. Forward any user-specified project, model, reasoning effort, service tier, or image attachments across supported workflows:
   - Leave `model`, `effort`, and `serviceTier` unset by default (inherits `~/.codex/config.toml`).
   - When the user specifies a model (e.g. `--model gpt-6.2-sol`, or natural language like "用 gpt-6.2-sol"), pass the concrete model name verbatim as `model`.
   - When the user specifies reasoning effort (e.g. `low`, `medium`, `high`, `xhigh`, `max`, `ultra`), pass it as `effort` (applies to `mode: "adversarial"` reviews and task/fork workflows; standard `review/start` ignores `effort`).
   - When the user specifies a service tier (`--tier priority` / `default` / `flex`), pass it as `serviceTier`.
   - When the user specifies a project by name (e.g. `--project sopper` or "在 sopper 项目里跑"), pass `project` directly (or `cwd` if an absolute path is known); if multiple projects match, confirm with `ask_question`.
6. Sidecar console pill: only surface `[Codex 控制台](sidecar://codex-bridge/codex-console/)` once when the user asks to monitor progress or kicks off a long task and the sidecar is enabled (`sidecarEnabled: true`); do not repeat the pill on every turn.

## Intent Routing Table

| Intent / Subcommand | Reference to Read | Trigger Policy | When to Use |
| :--- | :--- | :--- | :--- |
| `review` / `adversarial` | `references/review.md` | Model proactive + User explicit | Read-only standard diff review or structured adversarial audit (custom focus automatically routes to adversarial). |
| `rescue` / `run` / `steer` / `fork` | `references/rescue.md` | Model proactive + User explicit | Deep debugging, root-cause diagnosis, multi-file implementation, continuing a prior Codex thread, mid-flight steering, or forking a thread. |
| `status` / `result` / `cancel` | `references/jobs.md` | `status`/`result`: as needed; **`cancel`: user explicit only** | Inspect active/recent jobs, fetch full output or log tail by `jobId`, interrupt a running turn, or clean up an isolated worktree. |
| `setup` | `references/setup.md` | **User explicit only** (or guide user when CLI/auth fails) | Check local Codex CLI, version, default model, auth status, or toggle workspace `stopReviewGate`. |
| `transfer` | `references/transfer.md` | **User explicit only** | Compress and transfer the current Antigravity conversation into a persistent Codex thread (`codex resume <threadId>`). |
