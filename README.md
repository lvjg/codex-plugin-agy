# Codex Bridge for Antigravity (`codex-plugin-agy`)

An Antigravity-native plugin that delegates code reviews, adversarial audits, and autonomous coding tasks to your local OpenAI Codex `app-server`, built on the architecture of [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) and upgraded for Antigravity's plugin runtime.

## Highlights

- **Zero runtime dependencies** (pure Node.js >= 18.18 ESM) — installs directly from GitHub via `agy plugin install` with no `npm install` step.
- **Antigravity-managed Stdio MCP Server** (`mcp_config.json`) — automatically starts/stops with the plugin, avoiding orphan broker daemons.
- **Per-workspace pooled multi-thread multiplexer** — supports concurrent Codex threads (including Codex internal `collabAgentToolCall` child threads and `reviewThreadId`), removing single-stream broker locks.
- **Dual execution tracks**:
  - Fire-and-wait tools (`codex_review`, `codex_run`) use Antigravity's native `background: "always"` MCP execution (zero polling loops, visible in `/tasks`).
  - Handle-based tools (`codex_task_start`, `codex_wait`, `codex_steer`, `codex_interrupt`, `codex_respond`, `codex_thread_fork`) support mid-flight steering, bidirectional approvals, and multi-thread coordination.
- **Antigravity-native Hooks, Single-Channel Routing & Sidecar Console**:
  - Single linear delegation path (`rules/AGENTS.md` → `skills/codex` → `codex-bridge_runtime` MCP) with zero wrapper subagents and zero eager MCP tool schemas in unrelated conversations.
  - **Live models, quota & lock-free project routing**: `codex_setup` dynamically queries `model/list` and `account/rateLimits/read`; all workspace tools accept `project` by name (resolved across active workspaces, `codex-bridge` history, and `~/.codex/config.toml` `[projects.*]` without touching Codex Desktop sqlite).
  - **Multimodal & telemetry**: `codex_run` / `codex_task_start` / `codex_thread_fork` support `images` (`localImage`), unbounded model-advertised `effort` (e.g. `low..ultra`), `serviceTier`, structured progress timelines (`recentEvents`), and `thread/tokenUsage/updated` token telemetry.
  - **Codex Console Sidecar (`sidecars/codex-console/`)**: optional Antigravity Aux Pane UI (`sidecar://codex-bridge/codex-console/`) with zero-child-process startup, cross-project `conversationId` aggregation, on-demand quota check, structured step timelines, Markdown output & in-place session rename, zero-token live Steer/Stop/Approval controls, isolated worktree Diff & cleanup, and cross-conversation write conflict alerts.
  - `PreToolUse` transparently injects the active `conversationId` (and `transcriptPath` for `codex_transfer`) into `codex-bridge_runtime` MCP calls via `overwrite`, keeping concurrent sessions and `/btw` branches strictly isolated without cluttering chat transcripts.
  - `SessionStart` stays silent (`{}`) by default and only displays a notice when `stopReviewGate` is explicitly enabled.
  - Opt-in `Stop` review gate (`stopReviewGate: false` by default) uses git content-hash deduplication and `terminationReason` short-circuiting.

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

**Custom Model, Reasoning Effort, Service Tier & Project**: By default, `model`, `effort`, and `serviceTier` are left unset to inherit `~/.codex/config.toml`. You can override them per request in any normal conversation without `/swarm` (e.g., `/codex adversarial --model gpt-6.2-sol --effort high`, `/codex review --project my-repo`, `/codex rescue --tier priority --image /abs/path/mockup.png ...`). Run `/codex setup` to see live available models, supported effort levels, real-time remaining quota, and known projects.

### Sidecar Console (`sidecars/codex-console`)

An optional Antigravity Aux Pane web UI (`sidecar://codex-bridge/codex-console/`) built on `sidecar_sdk` and `window.sidecar`. Enable `codex-bridge/codex-console` in Antigravity's Sidecar settings (or `~/.gemini/config/config.json`) to monitor live step timelines, token usage, real-time account quota, and colorized Git/Worktree diffs, and to trigger zero-token mid-flight Steer, Stop, Approval responses, and worktree cleanup.

### MCP Tools (`codex-bridge_runtime`)

All 11 tools are lazy-loaded (`eager: false`) to keep unrelated conversations free of tool schema overhead and route delegation through the `/codex` skill:

- **Fire-and-wait (`background: "always"`)**: `codex_review`, `codex_run`
- **Job & thread control (`background: "off"`)**: `codex_task_start`, `codex_status`, `codex_wait`, `codex_steer`, `codex_interrupt`, `codex_setup`, `codex_respond`, `codex_thread_fork`, `codex_transfer`

## Local Development & Verification

```bash
# Run automated unit, MCP stdio, multi-thread mux, and hook tests
npm test

# Validate plugin manifest, MCP config, skills, agents, rules, and hooks
agy plugin validate --strict .
```

## License

Apache License 2.0 — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
