# Codex Session Transfer (User Explicit Only)

Hand off the active Antigravity session into a persistent local Codex thread (`ephemeral: false`). Only invoke when explicitly requested by the user.

## Workflow

1. Call `codex_transfer` with `cwd` plus optional `focus` and `model`.
   - `conversationId` and `transcriptPath` are auto-injected by the plugin's `PreToolUse` hook.
   - Only pass `transcriptPath` explicitly when the user specifies `--source <path>`.
   - If running on a surface without hooks, pass the host `Conversation ID` as `conversationId` so `codex_transfer` can locate the transcript under allowed Antigravity brain directories.
2. Present the returned `threadId`, the exact `codex resume <threadId>` command, and the handoff summary verbatim.
