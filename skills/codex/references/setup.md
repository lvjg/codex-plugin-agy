# Codex Setup & Review Gate Configuration

Inspect local Codex readiness or update workspace stop-gate settings. Only mutate settings when the user explicitly requests it.

## Workflow

1. Call `codex_setup` with optional `cwd` (or `project`) and any requested toggle (`enableReviewGate`, `disableReviewGate`, `blockStopWhileJobsRunning`, `strictStopGate`). Mutating stop-gate settings requires `cwd` or `project`.
2. If `available` is `false`:
   - Present the exact diagnostics from `codex_setup`.
   - Ask whether the user wants to install `@openai/codex` (`npm install -g @openai/codex`) or configure `CODEX_BIN`. Run installation only after confirmation.
3. If `available` is `true` and `authenticated` is `false`:
   - Direct the user to run `codex login` (or set `OPENAI_API_KEY`) and rerun `/codex setup`.
4. Present detected `binaryPath`, `version`, `defaultModel`, `defaultReasoningEffort`, `defaultServiceTier`, live `models`, real-time `rateLimits` (remaining %, reset window, reset credits if any), known `projects`, `sidecarEnabled` status (note how to enable `codex-bridge/codex-console` if disabled, or offer `[Codex 控制台](sidecar://codex-bridge/codex-console/)` if enabled), authentication status, capabilities, and current `stopReviewGate` configuration.
