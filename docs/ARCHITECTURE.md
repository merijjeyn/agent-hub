# Architecture — Agent Hub

One small TypeScript package that runs as an MCP stdio server ("Hub"), registered once in the global config of each MCP-capable harness. Conductor uses harness-native MCP config, so every workspace's master agent gets Hub tools automatically. The Hub spawns children as local subprocesses via each harness's headless CLI, tracks their sessions, and persists transcripts in the workspace's `.context/`. All facts below (flags, behaviors) verified against official docs/source as of 2026-07-20.

```
Conductor workspace (git worktree)
┌───────────────────────────────────────────────────────────┐
│ Master agent — Claude Code | Codex | OpenCode (Conductor- │
│ supported harnesses; each keeps its native subagents)     │
│      │ MCP (stdio)                                        │
│ ┌────▼──────────────────────────────────┐                 │
│ │ Hub: MCP facade · agent manager ·     │                 │
│ │ adapters · role registry              │                 │
│ └──┬─────────┬─────────────┬─────────┬──┘                 │
│    │         │             │         │   headless spawns  │
│ claude -p  codex exec   opencode   pi --mode json         │
│ (child)    (child)      run (child) (child)               │
│                                                           │
│ .context/agents/<id>/ — transcripts, meta, worktrees      │
└───────────────────────────────────────────────────────────┘
```

## Components

1. **MCP facade** (`@modelcontextprotocol/sdk`, stdio). Tools: `spawn_agent`, `send_to_agent`, `agent_status`, `get_result`, `kill_agent`, `list_roles`. One Hub process per master session (spawned by the harness); lives as long as the session.
2. **Agent manager.** In-process registry `{id, harness, model, role, cwd, session_ref, pid, state, started_at}`; each agent's metadata persists to `.context/agents/<id>/meta.json` (status listing scans the directory — no shared index file to contend on; finished agents from previous sessions are adopted from disk for `send_to_agent`). Enforces concurrency cap and timeouts; kills the process group on `kill_agent`.
3. **Adapters** — one per harness, each implementing `spawn(opts) → {id, session_ref}` / `send(session_ref, msg)` / `parseEvents(stream)`. All harness knowledge (flags, event formats, session-id extraction) lives here and nowhere else.
4. **Role registry.** `~/.agent-hub/roles.toml`: `role → {harness, model, variant/effort, preamble}`. E.g. `implementer = codex/gpt-5.6-sol`, `reviewer = opencode/moonshotai/kimi-k3`.
5. **Storage.** `.context/agents/<id>/{meta.json, transcript.jsonl, last-message.md}` (+ `tree/` when worktree-isolated). `.context/` is Conductor's gitignored collaboration dir — ideal, and human-tailable.

## Tool API

```
spawn_agent({ role? | harness+model, prompt, cwd?,          → { agent_id, status,
              isolation?: "shared"|"worktree", wait?: bool })   result? }
send_to_agent({ agent_id, message, wait? })                 → same shape
agent_status({ agent_id? })  · get_result({ agent_id })
kill_agent({ agent_id })     · list_roles()
```

Async by default: the master spawns several children, then polls `agent_status`/`get_result`. `wait: true` blocks for simple sequential use. Results returned to the master are the child's final message (truncated if huge) plus the transcript path.

## Harness invocation matrix (verified)

| Harness | Spawn | Follow-up | Yolo | Notes |
|---|---|---|---|---|
| Claude Code | `claude -p --output-format stream-json --verbose --dangerously-skip-permissions --strict-mcp-config --mcp-config '{"mcpServers":{}}'` | `claude -p --resume <session_id> …` | flag shown | `stream-json` in print mode requires `--verbose`; session id from the init event |
| Codex | `codex exec --json --yolo --cd <cwd> -m <model> -c mcp_servers={}` | `codex exec resume <thread_id> …` | `--yolo` (= `--dangerously-bypass-approvals-and-sandbox`) | `thread_id` from the `thread.started` JSONL event; models: `gpt-5.6-sol/terra/luna` |
| OpenCode | `opencode run --format json --dangerously-skip-permissions -m <provider/model>` | `opencode run <msg> --session <id> …` | `--dangerously-skip-permissions` (newer builds alias `--auto`) | Kimi is `moonshotai/kimi-k3`; session id parsed from events (`sessionID`); `opencode serve` + SDK is the v2 streaming path |
| pi | `pi -p --mode json --session-id <uuid> "<prompt>"` | same command, same `--session-id` | default — pi has no permission system | Hub *assigns* the session id (`--session-id` creates it if missing) — no parsing needed. Package `@earendil-works/pi-coding-agent`; `--mode rpc` for v2 |

## Depth cap (= 1) enforcement

Only masters get spawn tools; children must not. Two independent layers, both structural:

1. **Config exclusion (primary).** The Hub launches every child with the Hub server absent from its MCP config: Claude via `--strict-mcp-config` + empty `--mcp-config`; Codex via `-c mcp_servers={}` per-invocation override (verified working); pi has no MCP client, nothing to strip.
2. **Env marker.** Every child is spawned with `AGENT_HUB_CHILD=1`. On startup the Hub server checks its own environment and, if the marker is present, registers only an explainer tool (`hub_info`) and no orchestration tools. This works because Claude Code and OpenCode pass the full parent environment to stdio MCP servers (verified empirically/in source) — for OpenCode children this is the *primary* mechanism (no per-invocation MCP-disable flag exists). Codex does *not* propagate env to MCP servers (env-cleared allowlist), so layer 1 covers it there.

## Conductor integration

- **One-time registration, zero per-repo setup:** `claude mcp add -s user agent-hub -- …` (→ `~/.claude.json`), `codex mcp add agent-hub -- …` (→ `~/.codex/config.toml`), and an `mcp` entry in `~/.config/opencode/opencode.json`. Conductor has no MCP config of its own — it loads exactly these, so every workspace inherits the Hub.
- **Masters:** Conductor currently supports Claude Code, Codex, Cursor, and OpenCode as workspace harnesses; three of those are MCP clients and can be Hub masters as-is. pi isn't a Conductor harness, so pi-as-master doesn't arise in v1.
- **Diffs:** children default to `cwd` = workspace root, so their edits appear in Conductor's diff view like the master's own.
- **Worktree isolation:** `isolation: "worktree"` → `git worktree add .context/agents/<id>/tree -b hub/<id>`; child works there; master merges/cherry-picks (`git merge hub/<id>`). Worktrees are deliberately *not* auto-pruned — pruning could destroy uncommitted child work; the human or master cleans up with `git worktree remove`.

## Failure handling & limits

Non-zero child exit → `status: "failed"` with a stderr tail; the master decides whether to retry or respawn. Timeout kills the process group and marks `timed_out`; the session remains resumable via `send_to_agent` since state is on disk. Concurrency cap default 4 (all children are local processes competing for CPU/API limits). `hub doctor` smoke-runs one trivial prompt per harness to surface flag churn immediately rather than mid-task.

## Tech & size

TypeScript on Bun (or Node), `@modelcontextprotocol/sdk` + `execa`; target ~600–800 LOC total (facade ~150, manager ~150, 4 adapters ~100 each, roles/storage ~100). No daemon, no database, no queue.

## v2 candidates

Streaming/steering via `opencode serve` + SDK and pi's `--mode rpc`; a Codex adapter variant on `codex mcp-server`; pi-as-master via a pi extension (`pi.registerTool`) exposing Hub tools natively; token/cost accounting per child; a small TUI over `.context/agents/`.
