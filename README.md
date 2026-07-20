# agent-hub

Personal cross-harness agent orchestration layer. An MCP stdio server that lets the **master** coding agent you're talking to (Claude Code, Codex, or OpenCode — e.g. inside a [Conductor](https://conductor.build) workspace) spawn and converse with **child** agents on any harness: `claude`, `codex` (GPT-5.6), `opencode` (Kimi K3, anything on models.dev), or `pi`.

Children run fully autonomously (yolo — no permission prompts), edit files in your workspace (or an isolated git worktree), and are persistent conversations you can keep steering. Nesting is hard-capped at one level: children never see hub tools.

See `docs/PRD.md` and `docs/ARCHITECTURE.md` for design details.

## Setup

```sh
npm install && npm run build
node dist/index.js install   # registers in claude (user scope), codex, opencode global config;
                             # writes ~/.agent-hub/roles.toml; adds usage nudges to each
                             # harness's global instructions file
node dist/index.js doctor    # smoke-tests spawn + resume on all four harnesses
```

`install` registers the absolute path of `dist/index.js`, so keep this checkout around (rebuild + re-run `install` if you move it). Every new harness session — including every Conductor workspace — picks the tools up automatically.

## Using it (as the master agent)

The master gets these MCP tools: `hub_guide` (usage guide — start here), `list_roles`, `spawn_agent`, `agent_status`, `get_result`, `send_to_agent`, `kill_agent`. Typical flow:

```
spawn_agent({role: "implementer", prompt: "…full ticket-style brief…"})
agent_status({agent_id})        # poll while running
get_result({agent_id})          # final message + transcript path
send_to_agent({agent_id, message: "now address the review findings: …"})
```

Roles live in `~/.agent-hub/roles.toml` (defaults: `designer` claude/opus, `implementer` codex/gpt-5.6-sol, `implementer-fast` codex/gpt-5.6-luna, `reviewer` opencode/moonshotai/kimi-k3, `sidekick` pi/gpt-5.6-luna). Or bypass roles with explicit `harness` + `model`.

`isolation: "worktree"` gives a child its own git worktree on branch `hub/<id>` — use it when children edit files in parallel; merge with `git merge hub/<id>`. Worktrees are left in place for you.

Per-child artifacts persist under `.context/agents/<id>/`: `meta.json`, `transcript.jsonl` (every event), `stderr.log`, `last-message.md`.

## Notes & knobs

- `AGENT_HUB_MAX_CONCURRENT` (default 4) caps concurrent children; `timeout_minutes` per spawn (default 30).
- Children die with the master session (they're subprocesses of the hub); their sessions remain resumable from a new session via `send_to_agent`.
- pi children need a provider with working credentials (`pi /login`); pi has no MCP client, so it's child-only by design.
- Everything runs with approvals bypassed on a personal machine by deliberate choice. Git is the undo button.
- `node dist/index.js uninstall` reverses the registration (keeps the roles file).
