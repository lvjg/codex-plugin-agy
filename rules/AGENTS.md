# Codex Bridge Routing Rules

- Delegate to Codex only when the user invokes `/codex`, asks for an independent second-engine code review, or faces a substantial debugging or implementation task that benefits from local Codex delegation; handle simple, bounded tasks directly.
- When delegating to Codex, load the `codex` skill's matched reference first, then execute directly via `codex-bridge_runtime` MCP tools (do not wrap Codex calls in a subagent).
- Leave `model` and `effort` unset unless the user specifies them (forward concrete model names verbatim), and report Codex findings faithfully with `jobId`, `threadId`, severity, file paths, and line ranges without softening blocking issues.
