# Codex Rescue, Steer & Fork

Delegate substantial debugging, root-cause investigation, or implementation tasks to persistent local Codex threads (`ephemeral: false`).

## Workflow

1. Determine runtime controls from the user request:
   - **Target workspace**: pass `cwd` (or `project` by name to resolve from active workspaces, codex-bridge history, and `~/.codex/config.toml`).
   - `sandbox`: default `"workspace-write"`; switch to `"read-only"` when the user asks only for diagnosis or research without edits.
   - **Optional overrides**: forward `model`, `effort` (e.g. `low..ultra`), `serviceTier`, and `images` (local `.png/.jpg/.jpeg/.webp/.gif` paths for screenshots/mockups) when supplied by the user.
   - **Thread resumption**: if the user did not explicitly choose `--resume` or `--fresh`, call `codex_status(cwd/project)` first (`conversationId` is auto-injected by `PreToolUse` to scope to the current session). If a prior persistent `kind: "task"` thread exists for this workspace/conversation, use `ask_question` once to choose between continuing it (`resumeLast: true` — resumes the latest persistent `kind: "task"` job, not ephemeral reviews — or explicit `threadId`) or starting a fresh thread.
2. Choose execution mode:
   - **Fire-and-wait (default)**: call `codex_run` (runs as an Antigravity background task and wakes up on completion).
   - **Parallel workspace edits**: pass `worktree: "create"` on `codex_run` or `codex_task_start` so each Codex task edits an isolated git worktree while remaining tracked under the current conversation (clean up later with `codex_interrupt(cwd, jobId, cleanupWorktree: true)` or via the Sidecar console).
   - **Steerable / approval-interactive / multi-thread**: call `codex_task_start` to get `jobId` + `threadId` immediately, then coordinate with `codex_wait(cwd, jobIds, ...)`, `codex_steer`, `codex_respond` (for approval requests, pass `decision`: `"accept"`, `"acceptForSession"`, `"decline"`, or `"cancel"`), or `codex_interrupt(cwd, jobId/threadId, ...)`. Always pass `cwd` (or `project`) to `codex_wait` and `codex_interrupt` so already-finished persisted jobs remain resolvable.
   - **Forking a thread**: call `codex_thread_fork(cwd/project, threadId, prompt?, images?, sandbox?, model?, effort?, serviceTier?, worktree?)` to branch an existing thread (forward `sandbox` when starting a turn with `prompt`; `conversationId` is auto-injected by `PreToolUse`).
3. Report Codex's final message, `filesChanged`, `elapsedMs`, `tokenUsage` (if present), `jobId`, `threadId`, `worktreePath` (if any), and `logPath`.
4. If Codex is missing or unauthenticated, direct the user to run `/codex setup`.

## Prompt Tightening

When tightening a complex or ambiguous prompt for Codex, preserve the user's goal and constraints while making execution unambiguous:

1. **Lead with the concrete goal and completion criteria**: state what must work and what command/check proves it.
2. **Name known entrypoints, files, and error outputs**: avoid making Codex re-discover symptoms already observed in the parent conversation.
3. **Separate constraints, rejected premises, and non-goals**: state hard boundaries (public API compatibility, no destructive migrations, read-only vs workspace-write) alongside explicitly rejected designs, retired concepts, or forbidden transitional compatibility so Codex does not revive them.
4. **Preserve git reviewability**: unless the user explicitly requested git mutations, instruct Codex **not** to run `git commit`, `git push`, `git reset --hard`, or `git checkout --` so working-tree changes remain cleanly inspectable.
5. **Set blocking and delta bounds for review/re-review briefs**: when asking Codex to verify or re-review a fix, restrict blocking issues to production-reachable defects, contract breaches, and regressions within the change's impact surface rather than tampered-storage or stacked-hypothetical guards.
6. **Avoid micromanaging step-by-step**: give Codex the invariant and verification target, not a rigid line-by-line script.
7. **Keep output actionable**: ask for changed files, verification commands run, and any remaining risks or unverified edge cases.
