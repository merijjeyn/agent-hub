import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { join, relative } from "node:path";
import { AgentManager, HubError } from "./manager.js";
import { loadRoles, ROLES_PATH } from "./roles.js";
import { HARNESSES, type AgentMeta } from "./types.js";

const VERSION = "0.1.0";
const RESULT_TRUNCATE = 8000;

const MASTER_INSTRUCTIONS = `Agent Hub: spawn and converse with CHILD coding agents running on other harnesses/models (claude, codex → GPT-5.6, opencode → Kimi K3, pi). Delegate when a different model fits a subtask (design vs implementation vs review), when you want a second opinion from another model family, or to parallelize work. Children run fully autonomously (auto-approved) in this workspace; their file edits land in your working tree like your own.

Gradual exploration: call hub_guide() once for patterns and examples → list_roles() for the configured role shortcuts → spawn_agent() to start a child → agent_status()/get_result() to collect → send_to_agent() to continue a child's session with full context. Full per-child transcripts persist under .context/agents/<id>/.`;

const CHILD_INSTRUCTIONS = `Agent Hub (child mode): this session is itself a hub-spawned CHILD agent. The spawn/orchestration tools are intentionally disabled here (nesting is capped at one level). Do the task you were given and report back to your master in your final message.`;

const GUIDE = `# Agent Hub guide

You are a MASTER agent. Agent Hub lets you delegate to CHILD coding agents on
other harnesses/models. Children are real agents: they read/write files and run
commands in this workspace, fully auto-approved, and each child is a persistent
conversation you can continue.

## Harnesses and models
- claude   — Claude Code. Models: "opus", "sonnet", "haiku", or full model ids.
- codex    — OpenAI Codex CLI. Models: "gpt-5.6-sol" (flagship), "gpt-5.6-terra", "gpt-5.6-luna" (fast).
- opencode — OpenCode. Models as "provider/model", e.g. "moonshotai/kimi-k3".
- pi       — minimal harness, needs provider + model, e.g. provider "openai-codex", model "gpt-5.6-luna".

## Workflow
1. list_roles() — see preconfigured role shortcuts (designer/implementer/reviewer/…).
2. spawn_agent({role:"implementer", prompt:"…"}) or spawn_agent({harness:"codex", model:"gpt-5.6-sol", prompt:"…"}).
   - Async by default: you get an agent_id back immediately.
   - Poll agent_status({agent_id}) every 30–60s (e.g. run \`sleep 30\` in your shell between polls). Implementation tasks typically take 2–15 minutes.
   - wait:true blocks until done — fine for quick questions, risky for long tasks (MCP client timeouts).
3. get_result({agent_id}) — final message + paths to the full transcript.
4. send_to_agent({agent_id, message:"…"}) — continue that child's session; it keeps full context. Iterate as many turns as needed.

## Patterns
- Pipeline: design yourself → spawn implementer → review its diff with a reviewer child → send fixes back to the implementer.
- Second opinion: spawn_agent({role:"reviewer", prompt:"Critique this plan: …", wait:true}) before you commit to an approach.
- Parallel attempts: spawn two implementers with isolation:"worktree" (each gets its own git worktree + branch hub/<id>), compare, merge the winner: \`git merge hub/<id>\` or cherry-pick. Worktrees are left in place for you to merge/delete.
- Cross-model debate: give child A's answer to child B and ask for holes.

## Prompting children
Children start with NO context beyond your prompt and the workspace files. Write
prompts like a good ticket: goal, relevant files/paths, constraints, definition
of done, and tell them to end with a clear summary of what they changed.

## Bookkeeping
- Everything persists under .context/agents/<id>/ (meta.json, transcript.jsonl, stderr.log, last-message.md).
- Children never get hub tools (depth cap = 1) — don't ask them to spawn agents; orchestrate from here.
- Roles are configured in ${ROLES_PATH} (TOML; the human can edit).`;

function truncate(text: string | undefined, dir: string): string | undefined {
  if (text === undefined) return undefined;
  if (text.length <= RESULT_TRUNCATE) return text;
  return (
    text.slice(0, RESULT_TRUNCATE) +
    `\n… [truncated ${text.length - RESULT_TRUNCATE} chars — full text: ${join(dir, "last-message.md")}]`
  );
}

function ok(obj: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }] };
}

function fail(e: unknown) {
  const err = e instanceof HubError ? e : new HubError(String((e as Error)?.message ?? e));
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: err.message, ...(err.hint ? { hint: err.hint } : {}) }, null, 2),
      },
    ],
  };
}

function summarize(m: AgentMeta, manager: AgentManager, full: boolean) {
  const dir = manager.agentDir(m.id);
  const rel = (p: string) => relative(m.workspace, p) || p;
  const base: Record<string, unknown> = {
    agent_id: m.id,
    state: m.state,
    harness: m.harness,
    ...(m.model ? { model: m.model } : {}),
    ...(m.provider ? { provider: m.provider } : {}),
    ...(m.role ? { role: m.role } : {}),
    turns: m.turns,
    cwd: m.cwd,
    ...(m.worktree ? { worktree: { path: m.worktree.path, branch: m.worktree.branch } } : {}),
    started_at: m.startedAt,
    ...(m.endedAt ? { ended_at: m.endedAt } : {}),
    ...(m.error ? { error: m.error } : {}),
  };
  if (full) {
    base.last_message = truncate(m.lastMessage, dir) ?? "(no final message parsed — see transcript)";
    base.transcript = rel(join(dir, "transcript.jsonl"));
    base.stderr_log = rel(join(dir, "stderr.log"));
  }
  return base;
}

function stateHint(m: AgentMeta): string {
  switch (m.state) {
    case "queued":
    case "running":
      return `Child is working. Poll agent_status({agent_id:"${m.id}"}) every 30-60s (run \`sleep 30\` between polls), then get_result. Long implementation tasks can take many minutes.`;
    case "done":
      return `Done. get_result({agent_id:"${m.id}"}) for the full message, or send_to_agent({agent_id:"${m.id}", message:"…"}) to continue this child's session — it keeps full context.`;
    case "failed":
      return `Failed — see error. The transcript and stderr_log have details. You can retry with send_to_agent (same session) or spawn a fresh agent.`;
    case "timed_out":
      return `Timed out. The session is intact: send_to_agent({agent_id:"${m.id}", message:"continue"}) to resume, or raise timeout_minutes on the next spawn.`;
    case "killed":
      return `Killed. Spawn a fresh agent to redo the work; the partial transcript remains on disk.`;
  }
}

export async function serve(): Promise<void> {
  const child = process.env.AGENT_HUB_CHILD === "1";
  const server = new McpServer(
    { name: "agent-hub", version: VERSION },
    { instructions: child ? CHILD_INSTRUCTIONS : MASTER_INSTRUCTIONS }
  );

  if (child) {
    // Depth cap = 1: a hub server running inside a hub-spawned child exposes
    // no orchestration tools, only an explainer.
    server.registerTool(
      "hub_info",
      {
        description:
          "Explains why Agent Hub spawn tools are unavailable in this session (this session is itself a hub-spawned child agent; nesting is capped at one level).",
        inputSchema: {},
      },
      async () =>
        ok({
          mode: "child",
          message:
            "This session is a hub-spawned CHILD agent. Orchestration tools are disabled by design (depth cap = 1). Complete your task and report back in your final message; your master agent handles any further delegation.",
        })
    );
    await server.connect(new StdioServerTransport());
    return;
  }

  const manager = new AgentManager();
  process.on("SIGTERM", () => {
    manager.killAll();
    process.exit(0);
  });
  process.on("SIGINT", () => {
    manager.killAll();
    process.exit(0);
  });

  server.registerTool(
    "hub_guide",
    {
      description:
        "START HERE once per session if you haven't used Agent Hub before: returns the full usage guide — available harnesses/models, the spawn → poll → result → follow-up workflow, delegation patterns (pipeline, second opinion, parallel worktree attempts), and prompting tips for child agents.",
      inputSchema: {},
    },
    async () => ok({ guide: GUIDE, next: "Call list_roles() to see configured role shortcuts." })
  );

  server.registerTool(
    "list_roles",
    {
      description:
        "List configured role shortcuts (designer, implementer, reviewer, …) mapping to a harness + model + preamble. Use a role in spawn_agent instead of hardcoding harness/model. Roles live in ~/.agent-hub/roles.toml (human-editable).",
      inputSchema: {},
    },
    async () => {
      const roles = loadRoles();
      return ok({
        roles: Object.fromEntries(
          Object.entries(roles).map(([name, r]) => [
            name,
            {
              harness: r.harness,
              ...(r.model ? { model: r.model } : {}),
              ...(r.provider ? { provider: r.provider } : {}),
              ...(r.description ? { description: r.description } : {}),
              ...(r.preamble ? { has_preamble: true } : {}),
            },
          ])
        ),
        roles_file: ROLES_PATH,
        hint: `Spawn with a role: spawn_agent({role:"reviewer", prompt:"…"}). Or bypass roles: spawn_agent({harness:"codex", model:"gpt-5.6-sol", prompt:"…"}). Valid harnesses: ${HARNESSES.join(", ")}.`,
      });
    }
  );

  server.registerTool(
    "spawn_agent",
    {
      description:
        "Spawn a CHILD coding agent on another harness/model to do real work in this workspace. The child can read/write files and run commands, fully auto-approved, and its edits land in the working tree. Provide either role (see list_roles) or harness (+ optional model; opencode models are 'provider/model'; pi also needs provider). Async by default: returns agent_id immediately — poll agent_status, then get_result. Children start with zero context: write the prompt like a good ticket (goal, files, constraints, definition of done, 'end with a summary of changes'). Use isolation:'worktree' when multiple children will edit files at the same time (each gets its own git worktree + branch). wait:true blocks until the child finishes — only for quick tasks. Example: spawn_agent({role:'implementer', prompt:'Implement X in src/foo.ts. Constraints: … Done when: tests pass. End with a summary.'})",
      inputSchema: {
        role: z.string().optional().describe("Role shortcut from list_roles (e.g. 'reviewer')"),
        harness: z.enum(["claude", "codex", "opencode", "pi"]).optional(),
        model: z
          .string()
          .optional()
          .describe(
            "Model id. claude: opus/sonnet/haiku. codex: gpt-5.6-sol|terra|luna. opencode: provider/model e.g. moonshotai/kimi-k3. pi: model id."
          ),
        provider: z.string().optional().describe("pi only, e.g. 'openai-codex' or 'anthropic'"),
        prompt: z.string().describe("Full task brief for the child — it has no other context"),
        cwd: z.string().optional().describe("Working directory (default: this workspace root)"),
        isolation: z
          .enum(["shared", "worktree"])
          .optional()
          .describe("'worktree' gives the child its own git worktree + branch hub/<id>"),
        wait: z.boolean().optional().describe("Block until the child finishes (default false)"),
        timeout_minutes: z.number().optional().describe("Kill the child after this long (default 30)"),
      },
    },
    async (args) => {
      try {
        let meta = await manager.spawn(args);
        if (args.wait) meta = await manager.waitFor(meta.id);
        return ok({
          ...summarize(meta, manager, Boolean(args.wait)),
          hint: stateHint(meta),
        });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "send_to_agent",
    {
      description:
        "Send a follow-up message to an existing child agent — it resumes its harness session with FULL context of its previous turns, so you don't repeat background. Use for iteration ('now fix the review findings: …'), clarification, or steering. Only valid when the child is not currently running. Async by default like spawn_agent; poll agent_status then get_result.",
      inputSchema: {
        agent_id: z.string(),
        message: z.string(),
        wait: z.boolean().optional().describe("Block until the turn finishes (default false)"),
      },
    },
    async ({ agent_id, message, wait }) => {
      try {
        let meta = await manager.send(agent_id, message, Boolean(wait));
        if (wait) meta = await manager.waitFor(agent_id);
        return ok({
          ...summarize(meta, manager, Boolean(wait)),
          hint: stateHint(meta),
        });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "agent_status",
    {
      description:
        "Cheap progress check. With agent_id: that child's state (queued/running/done/failed/timed_out/killed). Without: one-line status of every child in this workspace. While a child runs, poll every 30-60s (run `sleep 30` in your shell between polls). When state is 'done', call get_result.",
      inputSchema: {
        agent_id: z.string().optional(),
      },
    },
    async ({ agent_id }) => {
      try {
        const metas = manager.status(agent_id);
        if (agent_id) {
          const m = metas[0];
          return ok({ ...summarize(m, manager, false), hint: stateHint(m) });
        }
        return ok({
          agents: metas.map((m) => ({
            agent_id: m.id,
            state: m.state,
            harness: m.harness,
            ...(m.role ? { role: m.role } : {}),
            turns: m.turns,
            started_at: m.startedAt,
          })),
          hint:
            metas.length === 0
              ? "No children yet. spawn_agent to start one (see hub_guide / list_roles)."
              : "get_result({agent_id}) for details on any of these.",
        });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "get_result",
    {
      description:
        "Fetch a child's outcome: final message (truncated if huge), error if any, and paths to its full transcript (JSONL of everything it did) and stderr log. Also shows worktree path/branch for isolated children so you can merge their work (git merge hub/<id>).",
      inputSchema: {
        agent_id: z.string(),
      },
    },
    async ({ agent_id }) => {
      try {
        const m = manager.status(agent_id)[0];
        return ok({ ...summarize(m, manager, true), hint: stateHint(m) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "kill_agent",
    {
      description:
        "Terminate a running child agent (SIGTERM, then SIGKILL). Its partial transcript and any worktree are left on disk. Use when a child is stuck, looping, or no longer needed.",
      inputSchema: {
        agent_id: z.string(),
      },
    },
    async ({ agent_id }) => {
      try {
        const m = manager.kill(agent_id);
        return ok({ ...summarize(m, manager, false), hint: stateHint(m) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  await server.connect(new StdioServerTransport());
  console.error(`[agent-hub] serving (workspace: ${manager.workspace})`);
}
