# Codex Job Status, Results & Cancellation

Manage active and completed Codex Bridge jobs in the current workspace.

## Status & Results

1. Call `codex_status` with the active workspace `cwd` (or `project`):
   - If the user asked for a specific `jobId` (or the latest job result), pass `jobId` (resolving the newest job from `codex_status` if needed) and `includeRawLogTailLines: 40`.
   - Otherwise call `codex_status(cwd/project, includeCompleted: true)` and render a compact table (`jobId`, `kind`, `status`, `phase`, `model`, `elapsedMs`, `tokenUsage`, `threadId`, `logPath`).
2. When returning a specific job result, include `finalMessage` (or `structuredReview` / `reviewText`), `recentEvents` (if helpful), `filesChanged`, `elapsedMs`, `tokenUsage`, and a clickable link to `logPath` if output was truncated.

## Cancellation (User Explicit Only)

1. Never cancel a running job unless the user explicitly requested it.
2. If no `jobId` or `threadId` was given, call `codex_status(cwd, includeCompleted: false)`. If multiple jobs are running, ask which one to cancel unless the user asked to cancel all.
3. Call `codex_interrupt` with `cwd`, `jobId` (or `threadId`), and `cleanupWorktree: true` only when the user wants temporary worktree cleanup (default `false` so edits remain inspectable). Always pass `cwd` so already-finished persisted jobs can still be located for worktree cleanup.
4. Report the cancellation status and whether any worktree was removed.
