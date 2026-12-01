# Codex Session Transfer (User Explicit Only)

Hand off the active Antigravity session into a persistent local Codex thread (`ephemeral: false`). Only invoke when explicitly requested by the user.

## Workflow

1. Obtain `transcriptPath` from the `[codex-bridge] conversationId=... transcriptPath=...` message injected by `SessionStart` (or from an explicit user-supplied `--source` path).
2. Call `codex_transfer` with `cwd`, `transcriptPath`, optional `focus`, optional `model` (if the user specified one), and `conversationId`.
3. Present the returned `threadId`, the exact `codex resume <threadId>` command, and the handoff summary verbatim.
