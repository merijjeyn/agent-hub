# PRD — Agent Hub

Personal cross-harness agent orchestration layer.
**Owner:** Meriç · **Status:** Draft v1 · **Date:** 2026-07-20

## Problem

I develop with multiple coding-agent harnesses — Claude Code, Codex, OpenCode, and pi — inside Conductor. Different harness/model combos are better at different jobs (design vs. implementation vs. review), but harnesses can't drive each other: a Claude master can only spawn Claude subagents, Codex only Codex. I want the one master agent I'm talking to in a Conductor workspace to design, implement, and review by delegating to child agents on *any* harness and model — without leaving Conductor and without managing workspaces by hand.

## Vision

A thin local layer ("Hub") exposed as an MCP server. Any master agent gets tools to spawn and converse with child agents on any of the four harnesses. Conductor remains the workspace/branch/diff/PR manager and the only UI. The Hub is glue, not a runtime: each harness's own headless CLI does the real work.

## Users & scope

Just me, one macOS machine, personal projects. No multi-user, no cloud, no auth.

## Goals (v1)

- **G1 — Spawn.** The master can spawn a child on any of `{claude, codex, opencode, pi}` with an explicit model (e.g. `gpt-5.6-sol`, `moonshotai/kimi-k3`) and a prompt. Child works in the current Conductor workspace by default.
- **G2 — Converse.** The master can send follow-up messages into a child's session (turn-based control via session resume). A child is a conversation, not a one-shot.
- **G3 — Roles.** A small registry maps intent to harness+model+system-prompt preamble (`designer`, `implementer`, `reviewer`, …) so prompts say "spawn a reviewer," not model strings.
- **G4 — Full auto.** Every child runs with approvals/sandboxing fully bypassed (yolo). No permission prompts anywhere in the tree. Accepted deliberately.
- **G5 — Depth cap = 1.** Only master agents I directly talk to can spawn. Children must not have Hub tools at all — enforced structurally, not by prompt.
- **G6 — Zero per-repo setup.** Hub is registered once in each harness's global config; Conductor inherits harness-native MCP config, so every current and future workspace gets it automatically.
- **G7 — Parallelism.** Multiple concurrent children; optional git-worktree isolation when children edit files in parallel.
- **G8 — Observability.** Every child's full event stream persisted as JSONL under the workspace's `.context/` so I (or the master) can inspect what a child actually did.

## Non-goals (v1)

- Mid-turn interruption/steering of a running child — control is turn-based (spawn → result → follow-up).
- pi as a *master*. pi has no MCP client by design; it's child-only in v1. (A pi extension registering Hub tools is the v2 route.)
- Cost/budget tracking, web UI, cross-machine execution, multi-user.
- Replacing anything: Conductor keeps workspaces/PRs; each harness keeps its native subagents and workflows (a Claude master can still use its own Agent/Workflow tools alongside Hub tools).
- Sandboxing or permission mediation — explicitly out, per G4.

## User stories

1. **Pipeline.** In a Conductor workspace I ask my Claude master to build a feature. It designs, then spawns a Codex `gpt-5.6-sol` implementer child, iterates with it over two follow-up turns, then spawns an OpenCode `kimi-k3` reviewer child on the diff, applies the review, and I see the final diff in Conductor.
2. **Second opinion.** Any master (Claude, Codex, or OpenCode — whatever the workspace runs) asks a child on a different model to critique its plan before implementing.
3. **Parallel attempts.** The master spawns two implementer children in isolated worktrees with different approaches, compares results, merges the winner.

## Requirements

| # | Requirement |
|---|---|
| F1 | MCP tools: `spawn_agent`, `send_to_agent`, `agent_status`, `get_result`, `kill_agent`, `list_roles`. |
| F2 | `spawn_agent` accepts `role` *or* explicit `harness`+`model`, plus `prompt`, optional `cwd`, `isolation: shared\|worktree`, `wait: bool`. Async by default; returns `agent_id` immediately. |
| F3 | Adapters for claude (`claude -p`/`--resume`), codex (`codex exec`/`exec resume`), opencode (`opencode run`/`--session`), pi (`pi -p`/`--session`), all in their respective yolo modes. |
| F4 | Children are spawned with Hub MCP absent from their config (structural depth cap) plus an env-marker backstop. |
| F5 | Per-child JSONL transcript + metadata + final message under `.context/agents/<id>/`. |
| F6 | Concurrency cap (default 4) and per-child timeout (default 30 min); truncated results to the master with a pointer to the full transcript. |
| F7 | `hub doctor`: smoke-tests a trivial prompt through each harness to catch CLI flag churn early. |

## Success criteria

From a fresh Conductor workspace with no repo-level config: a Claude master spawns a Codex child that edits files (visible in Conductor's diff), sends it a follow-up that it acts on in the same session, then spawns an OpenCode kimi-k3 reviewer — all in one conversation. A child harness session, inspected manually, has no Hub tools available.

## Risks & accepted trade-offs

- **Yolo children** can run anything my shell can. Accepted: personal machine, disposable worktrees, git as the undo button.
- **CLI churn** across four fast-moving tools. Mitigated by thin adapters and `hub doctor`; adapters are ~100 lines each so fixes are cheap.
- **Child lifetime is bound to the master session** (children are subprocesses of the per-session Hub). If Conductor kills the master mid-run, running children die. Accepted for v1; session state survives on disk so work is resumable.
