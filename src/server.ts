import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { join, relative } from "node:path";
import { AgentManager, HubError } from "./manager.js";
import { describeTypes, loadTypes, PREFERRED_DEFAULT_EFFORT, TYPES_PATH } from "./agent-types.js";
import type { AgentMeta } from "./types.js";
import { TERMINAL_STATES } from "./types.js";

const VERSION = "0.2.0";
const RESULT_TRUNCATE = 10_000;
const WAIT_DEFAULT_S = 25 * 60;
const WAIT_MAX_S = 60 * 60;
const PROGRESS_TICK_MS = 30_000;

const MASTER_INSTRUCTIONS = `Agent Hub: hand self-contained tasks to CHILD coding agents on other models and keep working. spawn_agent({type, prompt}) starts one — types: fable / opus (Claude Code, Fable / Opus 5.5), astra / sol (Codex, GPT-6.3 / GPT-6.2), kimi / glm / muse (OpenCode), neon / carbon / hydrogen (Antigravity, Gemini 4); an optional effort sets thinking effort (default xhigh where the type has it). wait_for_agents blocks until a child finishes and returns its result; on Claude Code that call moves to the background after 2 minutes and the result arrives as a task notification. Children start with no context, run auto-approved in this workspace, and their edits land in your working tree. Write the prompt like a ticket (goal, files, constraints, done-when). Never ask a child to spawn agents.`;

const CHILD_INSTRUCTIONS = `Agent Hub (child mode): this session is itself a hub-spawned CHILD agent. The spawn/orchestration tools are intentionally disabled here (nesting is capped at one level). Do the task you were given and report back to your master in your final message.`;

const attachSchema = z
  .object({
    diff: z
      .boolean()
      .optional()
      .describe("Inline the uncommitted working-tree diff (vs HEAD, untracked files included) into the prompt. Use for reviews of your current changes."),
    files: z
      .array(z.string())
      .optional()
      .describe("Inline these files' contents into the prompt (paths relative to the workspace). Use for specs, plans, or the exact files the child must follow."),
  })
  .optional()
  .describe("Context the hub inlines into the prompt so you don't paste it by hand.");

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

function secondsSince(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  return Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
}

function progress(m: AgentMeta) {
  const running = m.state === "running" || m.state === "queued";
  return {
    elapsed_s: secondsSince(m.turnStartedAt ?? m.startedAt),
    activity_count: m.activityCount,
    ...(m.lastActivity
      ? {
          last_activity: {
            kind: m.lastActivity.kind,
            summary: m.lastActivity.summary,
            ...(running ? { seconds_ago: secondsSince(m.lastActivity.at) } : {}),
          },
        }
      : {}),
  };
}

function summarize(m: AgentMeta, manager: AgentManager, full: boolean) {
  const dir = manager.agentDir(m.id);
  const rel = (p: string) => relative(m.workspace, p) || p;
  const base: Record<string, unknown> = {
    agent_id: m.id,
    state: m.state,
    type: m.type,
    model: `${m.harness}/${m.model}`,
    ...(m.effort ? { effort: m.effort } : {}),
    turns: m.turns,
    ...progress(m),
    ...(m.worktree ? { worktree: { path: m.worktree.path, branch: m.worktree.branch } } : { cwd: m.cwd }),
    ...(m.error ? { error: m.error } : {}),
  };
  if (full) {
    base.last_message = truncate(m.lastMessage, dir) ?? "(no final message parsed — see agent_log / transcript)";
    if (m.changes) {
      base.changes =
        m.changes.files.length === 0
          ? "no files changed in this turn"
          : {
              files: m.changes.files.map((f) => `${f.status} ${f.path}`),
              stat: m.changes.stat,
            };
    }
    if (m.turnUsage) base.usage_this_turn = m.turnUsage;
    if (m.usage && m.turns > 1) base.usage_total = m.usage;
    base.transcript = rel(join(dir, "transcript.jsonl"));
  }
  return base;
}

function stateHint(m: AgentMeta): string {
  switch (m.state) {
    case "queued":
    case "running":
      return `Working. wait_for_agents({agent_ids:["${m.id}"]}) blocks until it finishes; agent_status shows progress; agent_log shows what it has done so far.`;
    case "done":
      return `Done. send_to_agent({agent_id:"${m.id}", message:"…"}) continues this child's session with full context (e.g. to fix review findings).`;
    case "failed":
      return `Failed — see error. agent_log has the timeline. send_to_agent resumes the same session if it has one; otherwise spawn a fresh agent.`;
    case "timed_out":
      return `Timed out. The session is intact: send_to_agent({agent_id:"${m.id}", message:"continue"}) to resume, or spawn again with a higher timeout_minutes.`;
    case "killed":
      return `Killed. The partial transcript remains; spawn a fresh agent to redo the work.`;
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
  const shutdown = () => {
    manager.killAll();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  // Children must not outlive the master: if the harness closes our stdin
  // (session ended without a signal), take the children down too.
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);

  const types = loadTypes();
  const typeNames = Object.keys(types) as [string, ...string[]];

  server.registerTool(
    "spawn_agent",
    {
      description: `Start a CHILD coding agent on another model to do real work in this workspace, then keep working yourself. Returns an agent_id immediately; collect the result with wait_for_agents. Types:
${describeTypes(types)}

The child reads/writes files and runs commands fully auto-approved; its edits land in your working tree (or in its own git worktree + branch hub/<id> with isolation:'worktree' — use that when several children edit at once, or to keep an experiment off your tree). It starts with ZERO context beyond your prompt and the files, so write the prompt like a ticket: goal, relevant files/paths, constraints, definition of done. Use attach to inline your uncommitted diff or specific files instead of pasting them. Good delegations: a parallel implementation slice, a review or second opinion from a different model family, a long mechanical job. Don't delegate what you can finish faster yourself. Example: spawn_agent({type:'sol', prompt:'Implement X in src/foo.ts. Constraints: … Done when: tests pass.'})`,
      inputSchema: {
        type: z.enum(typeNames).describe(`Which model/harness runs the child (see list above). Override ids in ${TYPES_PATH} if they change.`),
        prompt: z.string().describe("Full task brief for the child — it has no other context."),
        effort: z
          .string()
          .optional()
          .describe(`Thinking effort, one of the chosen type's efforts listed above (an effort the type lacks is rejected). Defaults to ${PREFERRED_DEFAULT_EFFORT} where the type offers it, else the harness default. Follow-up turns keep it.`),
        attach: attachSchema,
        isolation: z
          .enum(["shared", "worktree"])
          .optional()
          .describe("'shared' (default) edits your working tree directly; 'worktree' gives the child its own git worktree + branch hub/<id> created from HEAD (your uncommitted changes are not in it — use attach.diff to show them)."),
        cwd: z.string().optional().describe("Working directory (default: this workspace root)."),
        timeout_minutes: z.number().optional().describe("Kill the child after this long (default 30). Applies to follow-up turns too."),
        wait: z
          .boolean()
          .optional()
          .describe("Block until the child finishes and return its full result (same as calling wait_for_agents right away). On Claude Code a call over 2 minutes is auto-backgrounded and the result arrives as a task notification."),
      },
    },
    async (args, extra) => {
      try {
        let meta = await manager.spawn(args);
        if (args.wait) {
          const r = await waitWithProgress(manager, [meta.id], meta.timeoutMinutes * 60, extra);
          meta = r.agents[0];
        }
        return ok({ ...summarize(meta, manager, Boolean(args.wait)), hint: stateHint(meta) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "send_to_agent",
    {
      description:
        "Send a follow-up message to an existing child — it resumes its harness session with FULL memory of its previous turns, so don't repeat the background. Use it to iterate ('now address these review findings: …'), clarify, or steer. Only valid when the child is not running. Returns immediately; collect with wait_for_agents (or pass wait:true).",
      inputSchema: {
        agent_id: z.string(),
        message: z.string(),
        attach: attachSchema,
        wait: z.boolean().optional().describe("Block until the turn finishes and return the full result."),
      },
    },
    async ({ agent_id, message, attach, wait }, extra) => {
      try {
        let meta = await manager.send(agent_id, message, attach);
        if (wait) {
          const r = await waitWithProgress(manager, [agent_id], meta.timeoutMinutes * 60, extra);
          meta = r.agents[0];
        }
        return ok({ ...summarize(meta, manager, Boolean(wait)), hint: stateHint(meta) });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "wait_for_agents",
    {
      description:
        "Block until any of the given children (default: all running ones) finishes, then return full results for the finished ones and progress for the rest. Call it right after spawning instead of polling. On Claude Code the call is moved to a background task after 2 minutes and its result is delivered as a task notification, so you can keep working meanwhile. Returns early on timeout with timed_out:true — just call it again.",
      inputSchema: {
        agent_ids: z.array(z.string()).optional().describe("Children to wait on (default: every running child in this workspace)."),
        timeout_seconds: z
          .number()
          .optional()
          .describe(`Give up waiting after this long (default ${WAIT_DEFAULT_S}, max ${WAIT_MAX_S}). Children keep running regardless.`),
      },
    },
    async ({ agent_ids, timeout_seconds }, extra) => {
      try {
        const timeout = Math.min(Math.max(1, timeout_seconds ?? WAIT_DEFAULT_S), WAIT_MAX_S);
        const r = await waitWithProgress(manager, agent_ids, timeout, extra);
        const finished = r.agents.filter((m) => TERMINAL_STATES.includes(m.state));
        const running = r.agents.filter((m) => !TERMINAL_STATES.includes(m.state));
        return ok({
          finished: finished.map((m) => ({ ...summarize(m, manager, true), hint: stateHint(m) })),
          still_running: running.map((m) => summarize(m, manager, false)),
          timed_out: r.timedOut,
          hint:
            r.agents.length === 0
              ? "No running children to wait for."
              : r.timedOut
                ? "Timed out waiting; children are still running. Call wait_for_agents again, or agent_log to see what they're doing."
                : running.length
                  ? "Some children are still running — call wait_for_agents again for them."
                  : "All watched children finished.",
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
        "Cheap progress check. With agent_id: state, elapsed time, activity count and the last thing the child did (so you can tell 'busy' from 'stuck'). Without: one line per child in this workspace, including ones from earlier sessions.",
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
            type: m.type,
            turns: m.turns,
            started_at: m.startedAt,
            ...(m.lastActivity ? { last_activity: m.lastActivity.summary } : {}),
          })),
          hint:
            metas.length === 0
              ? "No children yet. spawn_agent to start one."
              : "get_result({agent_id}) for a finished child's output; agent_log({agent_id}) for its timeline.",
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
        "Fetch a child's outcome: final message, error if any, the files it changed this turn (with a diff stat), token usage/cost, and the transcript path. For worktree children also the branch to merge (git merge hub/<id>).",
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
    "agent_log",
    {
      description:
        "Condensed timeline of what a child has done: each tool call (commands run, files read/edited) and each message it wrote, newest last. Use it to audit a finished child or to see what a running one is up to, without reading the raw transcript.",
      inputSchema: {
        agent_id: z.string(),
        tail: z.number().optional().describe("How many most-recent entries to return (default 40)."),
      },
    },
    async ({ agent_id, tail }) => {
      try {
        const m = manager.status(agent_id)[0];
        const log = manager.readLog(agent_id, Math.max(1, Math.min(tail ?? 40, 500)));
        const t0 = Date.parse(m.startedAt);
        return ok({
          agent_id,
          state: m.state,
          total_entries: log.total,
          showing: log.entries.length,
          entries: log.entries.map((a) => {
            const dt = Math.max(0, Math.round((Date.parse(a.at) - t0) / 1000));
            return `[+${dt}s t${a.turn} ${a.kind}] ${a.summary}`;
          }),
          transcript: relative(m.workspace, join(manager.agentDir(agent_id), "transcript.jsonl")),
        });
      } catch (e) {
        return fail(e);
      }
    }
  );

  server.registerTool(
    "kill_agent",
    {
      description:
        "Terminate a running child (SIGTERM, then SIGKILL). Its partial transcript and any worktree are left on disk. Check agent_log first — a child that is still making tool calls is usually working, not stuck.",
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
  console.error(`[agent-hub] v${VERSION} serving (workspace: ${manager.workspace})`);
}

/**
 * Wait for children while emitting MCP progress notifications (when the
 * client supplied a progressToken) so idle-timeouts don't fire on long waits,
 * and honor the client's cancellation signal.
 */
async function waitWithProgress(
  manager: AgentManager,
  ids: string[] | undefined,
  timeoutS: number,
  extra: any
): Promise<{ agents: AgentMeta[]; timedOut: boolean }> {
  const token = extra?._meta?.progressToken;
  const onTick =
    token !== undefined && typeof extra?.sendNotification === "function"
      ? (elapsedMs: number) => {
          const running = manager
            .status()
            .filter((m) => (ids ? ids.includes(m.id) : true) && !TERMINAL_STATES.includes(m.state));
          const message = running
            .map((m) => `${m.id}: ${m.lastActivity?.summary ?? m.state}`)
            .join(" | ");
          extra
            .sendNotification({
              method: "notifications/progress",
              params: { progressToken: token, progress: Math.round(elapsedMs / 1000), message },
            })
            .catch(() => {});
        }
      : undefined;
  return manager.waitForAny(ids, timeoutS * 1000, {
    signal: extra?.signal,
    onTick,
    tickMs: PROGRESS_TICK_MS,
  });
}
