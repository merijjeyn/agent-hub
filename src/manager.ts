import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { adapters } from "./adapters/index.js";
import type { Adapter, BuildResult } from "./adapters/types.js";
import { loadRoles } from "./roles.js";
import type { AgentMeta, SpawnRequest } from "./types.js";
import { HARNESSES } from "./types.js";

const DEFAULT_TIMEOUT_MIN = 30;
const MAX_CONCURRENT = Number(process.env.AGENT_HUB_MAX_CONCURRENT || 4);

export class HubError extends Error {
  hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    this.hint = hint;
  }
}

interface Tracked {
  meta: AgentMeta;
  turn?: Promise<void>;
}

export class AgentManager {
  readonly workspace: string;
  readonly agentsRoot: string;
  private agents = new Map<string, Tracked>();
  private runningCount = 0;
  private waiters: Array<() => void> = [];

  constructor(workspace?: string) {
    this.workspace = resolve(
      workspace ?? process.env.AGENT_HUB_DIR ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd()
    );
    this.agentsRoot = join(this.workspace, ".context", "agents");
  }

  // ---- public API -----------------------------------------------------------

  async spawn(req: SpawnRequest): Promise<AgentMeta> {
    const roles = loadRoles();
    const role = req.role ? roles[req.role] : undefined;
    if (req.role && !role) {
      throw new HubError(
        `Unknown role "${req.role}". Known roles: ${Object.keys(roles).join(", ")}`,
        "Call list_roles to see roles, or pass harness (+ model) explicitly."
      );
    }
    const harness = req.harness ?? role?.harness;
    if (!harness || !HARNESSES.includes(harness)) {
      throw new HubError(
        "spawn_agent needs either a role or a harness.",
        `Valid harnesses: ${HARNESSES.join(", ")}. Call list_roles for configured roles.`
      );
    }
    const adapter = adapters[harness];
    const model = req.model ?? role?.model;
    const provider = req.provider ?? role?.provider;
    const id = `${harness}-${randomBytes(3).toString("hex")}`;
    const dir = join(this.agentsRoot, id);
    mkdirSync(dir, { recursive: true });

    let cwd = resolve(req.cwd ?? this.workspace);
    const meta: AgentMeta = {
      id,
      harness,
      model,
      provider,
      role: req.role,
      cwd,
      workspace: this.workspace,
      isolation: req.isolation ?? "shared",
      state: "queued",
      turns: 1,
      startedAt: new Date().toISOString(),
    };

    if (meta.isolation === "worktree") {
      const treePath = join(dir, "tree");
      const branch = `hub/${id}`;
      try {
        execFileSync("git", ["worktree", "add", treePath, "-b", branch], {
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (e: any) {
        throw new HubError(
          `Failed to create git worktree: ${String(e?.stderr ?? e?.message ?? e).trim()}`,
          "Worktree isolation requires the cwd to be inside a git repository. Use isolation:'shared' otherwise."
        );
      }
      meta.worktree = { path: treePath, branch };
      meta.cwd = treePath;
    }

    const prompt = role?.preamble ? `${role.preamble}\n\n${req.prompt}` : req.prompt;
    const build = adapter.buildSpawn({ prompt, model, provider });
    if (build.assignSessionRef) meta.sessionRef = build.assignSessionRef;

    const tracked: Tracked = { meta };
    this.agents.set(id, tracked);
    this.saveMeta(meta);

    const timeoutMs = (req.timeout_minutes ?? DEFAULT_TIMEOUT_MIN) * 60_000;
    tracked.turn = this.runTurn(tracked, adapter, build, timeoutMs);
    if (req.wait) await tracked.turn;
    return { ...meta };
  }

  async send(id: string, message: string, wait: boolean): Promise<AgentMeta> {
    const tracked = this.requireAgent(id);
    const meta = tracked.meta;
    if (meta.state === "running" || meta.state === "queued") {
      throw new HubError(
        `Agent ${id} is still ${meta.state}.`,
        "Wait for it to finish (poll agent_status), or kill_agent first."
      );
    }
    if (!meta.sessionRef) {
      throw new HubError(
        `Agent ${id} has no session ref; its harness session cannot be resumed.`,
        "Check the transcript for why the first turn failed, then spawn a fresh agent."
      );
    }
    const adapter = adapters[meta.harness];
    const build = adapter.buildResume({
      sessionRef: meta.sessionRef,
      message,
      model: meta.model,
      provider: meta.provider,
    });
    meta.turns += 1;
    meta.state = "queued";
    meta.error = undefined;
    meta.endedAt = undefined;
    this.saveMeta(meta);
    tracked.turn = this.runTurn(tracked, adapter, build, DEFAULT_TIMEOUT_MIN * 60_000);
    if (wait) await tracked.turn;
    return { ...meta };
  }

  /** Wait for the agent's current turn to finish (used by wait:true paths). */
  async waitFor(id: string): Promise<AgentMeta> {
    const tracked = this.requireAgent(id);
    if (tracked.turn) await tracked.turn;
    return { ...tracked.meta };
  }

  status(id?: string): AgentMeta[] {
    if (id) return [{ ...this.requireAgent(id).meta }];
    const seen = new Map<string, AgentMeta>();
    for (const t of this.agents.values()) seen.set(t.meta.id, { ...t.meta });
    // Include agents persisted by other hub sessions in this workspace.
    if (existsSync(this.agentsRoot)) {
      for (const entry of readdirSync(this.agentsRoot)) {
        if (seen.has(entry)) continue;
        const m = this.readMeta(entry);
        if (m) seen.set(entry, m);
      }
    }
    return [...seen.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  kill(id: string): AgentMeta {
    const tracked = this.requireAgent(id);
    const meta = tracked.meta;
    if (meta.state !== "running" && meta.state !== "queued") {
      throw new HubError(`Agent ${id} is not running (state: ${meta.state}).`);
    }
    meta.state = "killed";
    if (meta.pid) killTree(meta.pid);
    meta.endedAt = new Date().toISOString();
    this.saveMeta(meta);
    return { ...meta };
  }

  killAll(): void {
    for (const t of this.agents.values()) {
      if ((t.meta.state === "running" || t.meta.state === "queued") && t.meta.pid) {
        t.meta.state = "killed";
        t.meta.endedAt = new Date().toISOString();
        killTree(t.meta.pid);
        try {
          this.saveMeta(t.meta);
        } catch {
          // best-effort during shutdown
        }
      }
    }
  }

  agentDir(id: string): string {
    return join(this.agentsRoot, id);
  }

  // ---- internals ------------------------------------------------------------

  private requireAgent(id: string): Tracked {
    const tracked = this.agents.get(id);
    if (tracked) return tracked;
    // Adopt an agent persisted by a previous/other hub session in this workspace.
    const meta = this.readMeta(id);
    if (meta) {
      if (meta.state === "running" || meta.state === "queued") {
        // Not ours; we can't await or safely manage its process.
        throw new HubError(
          `Agent ${id} belongs to another hub session and is still ${meta.state}.`,
          "It was started by a different master session. Wait for it to finish, or inspect its transcript."
        );
      }
      const adopted: Tracked = { meta };
      this.agents.set(id, adopted);
      return adopted;
    }
    throw new HubError(
      `Unknown agent id "${id}".`,
      "Call agent_status with no arguments to list known agents."
    );
  }

  private readMeta(id: string): AgentMeta | undefined {
    const p = join(this.agentsRoot, id, "meta.json");
    if (!existsSync(p)) return undefined;
    try {
      return JSON.parse(readFileSync(p, "utf8")) as AgentMeta;
    } catch {
      return undefined;
    }
  }

  private saveMeta(meta: AgentMeta): void {
    const dir = join(this.agentsRoot, meta.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2));
    if (meta.lastMessage !== undefined) {
      writeFileSync(join(dir, "last-message.md"), meta.lastMessage);
    }
  }

  private async acquireSlot(): Promise<void> {
    if (this.runningCount >= MAX_CONCURRENT) {
      await new Promise<void>((r) => this.waiters.push(r));
    }
    this.runningCount++;
  }

  private releaseSlot(): void {
    this.runningCount--;
    this.waiters.shift()?.();
  }

  private async runTurn(
    tracked: Tracked,
    adapter: Adapter,
    build: BuildResult,
    timeoutMs: number
  ): Promise<void> {
    const meta = tracked.meta;
    await this.acquireSlot();
    try {
      if (meta.state === "killed") return; // killed while queued
      meta.state = "running";
      this.saveMeta(meta);

      const dir = this.agentDir(meta.id);
      const transcript = createWriteStream(join(dir, "transcript.jsonl"), { flags: "a" });
      const stderrLog = createWriteStream(join(dir, "stderr.log"), { flags: "a" });
      transcript.write(
        JSON.stringify({
          type: "hub.turn",
          turn: meta.turns,
          argv: [adapter.bin, ...build.args.map((a) => (a.length > 200 ? a.slice(0, 200) + "…" : a))],
          at: new Date().toISOString(),
        }) + "\n"
      );

      const parser = adapter.newParser();
      const child = spawn(adapter.bin, build.args, {
        cwd: meta.cwd,
        env: { ...process.env, ...build.env, AGENT_HUB_CHILD: "1" },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      meta.pid = child.pid;
      this.saveMeta(meta);

      let spawnError: Error | undefined;
      child.on("error", (e) => {
        spawnError = e;
      });

      const rl = createInterface({ input: child.stdout! });
      rl.on("line", (line) => {
        transcript.write(line + "\n");
        try {
          parser.feed(line);
        } catch {
          // never let a parse bug kill the run
        }
      });
      const stderrChunks: string[] = [];
      child.stderr!.on("data", (d: Buffer) => {
        stderrLog.write(d);
        stderrChunks.push(d.toString());
        if (stderrChunks.length > 50) stderrChunks.shift();
      });

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) killTree(child.pid);
      }, timeoutMs);

      const exitCode: number | null = await new Promise((res) => {
        child.on("close", (code) => res(code));
      });
      clearTimeout(timer);
      transcript.end();
      stderrLog.end();

      if (parser.sessionRef) meta.sessionRef = parser.sessionRef;
      if (parser.finalMessage !== undefined) meta.lastMessage = parser.finalMessage;
      meta.exitCode = exitCode;
      meta.endedAt = new Date().toISOString();

      // kill_agent can flip state to "killed" from outside while we await close.
      if ((meta.state as AgentMeta["state"]) === "killed") {
        // state already set by kill()
      } else if (timedOut) {
        meta.state = "timed_out";
        meta.error = `Timed out after ${Math.round(timeoutMs / 60000)} minutes.`;
      } else if (spawnError) {
        meta.state = "failed";
        meta.error = `Failed to launch ${adapter.bin}: ${spawnError.message}`;
      } else if (parser.errorMessage) {
        meta.state = "failed";
        meta.error = parser.errorMessage;
      } else if (exitCode !== 0) {
        meta.state = "failed";
        meta.error = `${adapter.bin} exited with code ${exitCode}. stderr tail: ${stderrChunks
          .join("")
          .slice(-1000)}`;
      } else {
        meta.state = "done";
      }
      this.saveMeta(meta);
    } finally {
      this.releaseSlot();
    }
  }
}

function killTree(pid: number): void {
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // already gone
    }
  }, 5000).unref();
}
