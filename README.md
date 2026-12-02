# Codex Bridge for Antigravity (`codex-plugin-agy`)

An Antigravity-native plugin that delegates code reviews, adversarial audits, and autonomous coding tasks to your local OpenAI Codex `app-server`, built on the architecture of [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) and upgraded for Antigravity's plugin runtime.

## Highlights

- **Zero runtime dependencies** (pure Node.js >= 18.18 ESM) — installs directly from GitHub via `agy plugin install` with no `npm install` step.
- **Antigravity-managed Stdio MCP Server** (`mcp_config.json`) — automatically starts/stops with the plugin, avoiding orphan broker daemons.
- **Per-workspace pooled multi-thread multiplexer** — supports concurrent Codex threads (including Codex internal `collabAgentToolCall` child threads and `reviewThreadId`), removing single-stream broker locks.
- **Dual execution tracks**:
  - Fire-and-wait tools (`codex_review`, `codex_run`) use Antigravity's native `background: "always"` MCP execution (zero polling loops, visible in `/tasks`).
  - Handle-based tools (`codex_task_start`, `codex_wait`, `codex_steer`, `codex_interrupt`, `codex_respond`, `codex_thread_fork`) support mid-flight steering, bidirectional approvals, and multi-thread coordination.
- **Antigravity-native Hooks & Subagents**:
  - `PreToolUse` transparently injects the active `conversationId` (and `transcriptPath` for `codex_transfer`) into `codex-bridge_runtime` MCP calls via `overwrite`, keeping concurrent sessions and `/btw` branches strictly isolated without cluttering chat transcripts.
  - `SessionStart` stays silent (`{}`) by default and only displays a notice when `stopReviewGate` is explicitly enabled.
  - Opt-in `Stop` review gate (`stopReviewGate: false` by default) uses git content-hash deduplication and `terminationReason` short-circuiting.
  - Bundled `codex-rescue` and read-only `codex-reviewer` custom subagents (`model: flash`, `subagent: true`).

## Prerequisites

- **Node.js** >= 18.18
- **Git**
- **OpenAI Codex CLI** (`npm install -g @openai/codex`) authenticated via `codex login` or `OPENAI_API_KEY` (or set `CODEX_BIN` to an existing `codex` binary path)

## Installation & Updates

Install directly with the Antigravity CLI:

```bash
agy plugin install https://github.com/lvjg/codex-plugin-agy
```

Verify installation:

```bash
agy plugin list
```

Update to the latest version from GitHub (replaces the existing installation in place):

```bash
agy plugin install https://github.com/lvjg/codex-plugin-agy
```

After installation, run `/codex setup` inside Antigravity to verify your local `codex` binary, default model, authentication, and workspace stop-gate settings.

## Included Components

### Unified Router Skill (`/codex`)

`codex-bridge` registers a single router skill (`skills/codex/SKILL.md`) that keeps `<skills>` and the `/` menu minimal and loads only the matched guide from `skills/codex/references/` on demand:

| Subcommand / Intent | Reference | Purpose |
| :--- | :--- | :--- |
| `/codex review` / `/codex adversarial` | `references/review.md` | Standard read-only review (`review/start`) or structured adversarial audit (`review-output.schema.json`) |
| `/codex rescue` / `steer` / `fork` | `references/rescue.md` | Hand off debugging/implementation to a persistent Codex thread (`ephemeral: false`), steer mid-flight, or fork a thread |
| `/codex status` / `/codex cancel` | `references/jobs.md` | Inspect active/recent jobs, fetch output/log tails, or interrupt a running turn and clean up worktrees |
| `/codex setup` | `references/setup.md` | Check CLI/auth health, active default model, and toggle workspace `stopReviewGate` |
| `/codex transfer` | `references/transfer.md` | Compress and transfer an Antigravity `transcript.jsonl` into a resumable Codex thread |

**Custom Model & Reasoning Effort**: By default, `model` and `effort` are left unset to inherit `~/.codex/config.toml`. You can override them per request (e.g., `/codex adversarial --model gpt-5.4-mini --effort high`, `/codex review --model gpt-5.4-mini`, `/codex rescue --model gpt-5.4 ...`, or natural language such as "用 gpt-5.4-mini 跑一次 codex review"). Note: `effort` applies to `mode: "adversarial"` reviews and task/fork workflows (not standard `review/start`).

### Custom Subagents

- `codex-rescue` (`model: flash`, `subagent: true`): thin wrapper around `codex_run` / `codex_task_start`, compatible with Antigravity `invoke_subagent(..., Workspace="share")`.
- `codex-reviewer` (`model: flash`, `subagent: true`, `commandExecutionPolicy: off`): read-only reviewer routing to `codex_review`.

### MCP Tools (`codex-bridge_runtime`)

- **Eager (always visible)**: `codex_review`, `codex_run`, `codex_task_start`, `codex_status`
- **Lazy-loaded**: `codex_wait`, `codex_steer`, `codex_interrupt`, `codex_setup`, `codex_respond`, `codex_thread_fork`, `codex_transfer`

## Local Development & Verification

```bash
# Run automated unit, MCP stdio, multi-thread mux, and hook tests
npm test

# Validate plugin manifest, MCP config, skills, agents, rules, and hooks
agy plugin validate --strict .
```

## License

Apache License 2.0 — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
