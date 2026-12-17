# agent-hub

Personal cross-harness agent orchestration layer. An MCP stdio server that lets the **master** coding agent you're talking to (Claude Code, Codex, or OpenCode — e.g. inside a [Conductor](https://conductor.build) workspace) spawn and converse with **child** agents on other models.

Children run fully autonomously (no permission prompts), edit files in your workspace (or an isolated git worktree), and are persistent conversations you can keep steering. Nesting is hard-capped at one level: children never see hub tools.

See `docs/PRD.md` and `docs/ARCHITECTURE.md` for the original design; this README reflects v0.2.

## Setup

```sh
npm install && npm run build
node dist/index.js install   # registers in claude (user scope), codex, opencode global config;
                             # raises codex/opencode per-call MCP timeouts; adds a short usage
                             # nudge to each harness's global instructions file
node dist/index.js doctor    # spawn + follow-up smoke test on every agent type
```

`install` registers the absolute path of `dist/index.js`, so keep this checkout around (rebuild + re-run `install` if you move it). Every new harness session — including every Conductor workspace — picks the tools up automatically.

## Agent types

Instead of harness/model knobs, the master picks a **type**:

| type   | runs on                        | good for                                   |
|--------|--------------------------------|--------------------------------------------|
| fable  | Claude Code, `fable` alias     | design, tricky debugging, review           |
| opus   | Claude Code, `claude-opus-5-5` | implementation and review, cheaper than fable |
| astra  | Codex, `gpt-6.3-astra`         | heavy implementation, long autonomous runs |
| sol    | Codex, `gpt-6.2-sol`           | implementation at lower cost               |
| kimi   | OpenCode, `moonshotai/kimi-k3` | independent review / second opinion        |
| glm    | OpenCode, `opencode/glm-5.3`   | fast, cheap mechanical work                |
| muse   | OpenCode, `opencode/muse-spark-1.3` | another model family for cross-checks |
| neon   | Antigravity (`agy`), `gemini-4-neon` | Gemini flagship: reasoning and implementation |
| carbon | Antigravity (`agy`), `gemini-4-carbon` | balanced Gemini |
| hydrogen | Antigravity (`agy`), `gemini-4-hydrogen` | fast, cheap Gemini for mechanical work |

Each type also has a set of thinking-effort levels, passed as `spawn_agent({type, prompt, effort})` and kept for follow-up turns. An effort the type doesn't offer is rejected with the valid list. With no effort given, a spawn runs at `xhigh` where the type offers it, otherwise at the harness default:

| type          | efforts                                   | default |
|---------------|-------------------------------------------|---------|
| fable, opus   | low, medium, high, xhigh, max             | xhigh   |
| astra, sol    | low, medium, high, xhigh, max, ultra      | xhigh   |
| kimi, glm     | low, high, max                            | harness default |
| neon, hydrogen | low, medium, high, xhigh                 | xhigh |
| carbon        | low, medium, high                         | harness default |
| muse          | minimal, low, medium, high, xhigh         | xhigh   |

They map to `claude --effort`, codex `-c model_reasoning_effort=…`, `opencode run --variant` and `agy --effort`.

Model ids are built in and verified against the CLIs on this machine. Override or add types in `~/.agent-hub/types.toml` when ids churn:

```toml
[astra]
model = "gpt-6.3-astra"
efforts = ["low", "medium", "high", "xhigh", "max", "ultra"]   # optional; inherited from the built-in type when omitted
default_effort = "high"                                         # optional; must be one of efforts
```

## Using it (as the master agent)

Tools: `spawn_agent`, `wait_for_agents`, `send_to_agent`, `agent_status`, `get_result`, `agent_log`, `kill_agent`. All usage guidance lives in the tool descriptions; there is no separate guide to read.

```
spawn_agent({type: "sol", prompt: "…ticket-style brief…", attach: {diff: true}})
wait_for_agents({agent_ids: [id]})   # blocks; returns final message, files changed, usage
send_to_agent({agent_id: id, message: "now address these review findings: …"})
```

- **Async delivery.** On Claude Code ≥ 2.1.212 any MCP call still running after 2 minutes is moved to a background task and its result is injected as a task notification when it settles. So `wait_for_agents` (or `wait: true`) is the whole polling story: call it and keep working. The hub sends MCP progress notifications every 30 s while waiting so idle timeouts never trip. For Codex and OpenCode masters, `install` sets a 1-hour per-call timeout on the hub server.
- **Progress.** `agent_status` reports elapsed time, activity count and the last tool call / message, so a busy child is distinguishable from a stuck one. `agent_log` is a condensed timeline (commands run, files edited, messages) built while the child runs.
- **Results.** `get_result` / `wait_for_agents` return the final message, the exact files the child changed this turn (tree snapshot before vs after, so the master's own uncommitted edits are never attributed to the child), a diff stat, and token usage / cost.
- **Attachments.** `attach: {diff: true}` inlines the uncommitted working-tree diff (untracked files included); `attach: {files: […]}` inlines file contents. Works on `spawn_agent` and `send_to_agent`.
- **Isolation.** `isolation: "worktree"` gives a child its own git worktree on branch `hub/<id>`, created from HEAD — use it when children edit in parallel; merge with `git merge hub/<id>`. Worktrees are left in place for you.

Per-child artifacts persist under `.context/agents/<id>/`: `meta.json`, `transcript.jsonl` (every event), `activity.jsonl` (condensed timeline), `stderr.log`, `last-message.md`.

## Reliability notes

- Children get `PWD` set to their cwd: OpenCode resolves its project directory from `$PWD`, so without this OpenCode children silently worked in the master's directory.
- OpenCode launches are staggered by 2 s and retried on "database is locked" (its sqlite store rejects simultaneous starts).
- A child that was `running` when its hub died (orphan) is marked `failed` on next sight instead of blocking `send_to_agent` forever; its harness session usually still resumes.
- Children are killed when the master session ends (signal or stdin close). Their sessions remain resumable from a new session via `send_to_agent`.
- Follow-up turns reuse the spawn's `timeout_minutes`. `meta.json` is written atomically.
- `AGENT_HUB_MAX_CONCURRENT` (default 4) caps concurrent children.
- Everything runs with approvals bypassed on a personal machine by deliberate choice. Git is the undo button.
- `node dist/index.js uninstall` reverses the registration.
