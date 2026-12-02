# Codex Bridge Routing Rules

- Delegate to Codex via `/codex` only when the user invokes `/codex`, asks for an independent second-engine code review, or faces a substantial debugging or implementation task that benefits from local Codex delegation. Handle simple, bounded tasks directly.
- Prefer native background tools (`codex_review`, `codex_run`) for fire-and-wait work instead of polling loops. Use `codex_task_start` with `codex_wait`, `codex_steer`, or `codex_interrupt` when mid-flight steering, approval responses, or coordinated multi-thread execution is required.
- Leave `model` and `effort` unset unless the user specifies them (forward concrete model names verbatim; map `spark` to `gpt-5.3-codex-spark`).
- Report Codex findings faithfully: preserve `jobId`, `threadId`, severity, file paths, and line ranges without softening blocking issues.
