# Codex Rescue, Steer & Fork

Delegate substantial debugging, root-cause investigation, or implementation tasks to persistent local Codex threads (`ephemeral: false`).

## Workflow

1. Determine runtime controls from the user request:
   - `sandbox`: default `"workspace-write"`; switch to `"read-only"` when the user asks only for diagnosis or research without edits.
   - `model` / `effort`: leave unset unless the user explicitly specifies them (pass concrete model names verbatim; map `spark` -> `gpt-5.3-codex-spark`).
   - **Thread resumption**: if the user did not explicitly choose `--resume` or `--fresh`, call `codex_status(cwd, conversationId)` first. If a prior persistent task thread exists for this workspace/conversation, use `ask_question` once to choose between continuing it (`resumeLast: true` / `threadId`) or starting a fresh thread.
   - For complex or ambiguous briefs, read `references/prompting.md` first to tighten the prompt.
2. Choose execution mode:
   - **Fire-and-wait (default)**: call `codex_run` (runs as an Antigravity background task and wakes up on completion).
   - **Parallel workspace edits**: invoke `invoke_subagent(TypeName="codex-rescue", Workspace="share", ...)` so Antigravity isolates the workspace automatically (keep `worktree: "none"` inside the subagent).
   - **Steerable / approval-interactive / multi-thread**: call `codex_task_start` to get `jobId` + `threadId` immediately, then coordinate with `codex_wait`, `codex_steer`, `codex_respond`, or `codex_interrupt`.
   - **Forking a thread**: call `codex_thread_fork(cwd, threadId, prompt?, model?, effort?, worktree?)` to branch an existing thread.
3. Report Codex's final message, `filesChanged`, `jobId`, `threadId`, `worktreePath` (if any), and `logPath`.
4. If Codex is missing or unauthenticated, direct the user to run `/codex setup`.
