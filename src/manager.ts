import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { adapters } from "./adapters/index.js";
import type { Adapter, BuildResult, RunParser, ActivityEvent } from "./adapters/types.js";
import { addUsage } from "./adapters/types.js";
import { loadTypes } from "./agent-types.js";
import { buildAttachment } from "./attach.js";
import { changesSince, snapshotTree } from "./git.js";
import type { Activity, AgentMeta, AttachRequest, SpawnRequest } from "./types.js";
import { TERMINAL_STATES } from "./types.js";

const DEFAULT_TIMEOUT_MIN = 30;
const MAX_CONCURRENT = Number(process.env.AGENT_HUB_MAX_CONCURRENT || 4);
/** OpenCode keeps a sqlite store; two `opencode run` starting at once can hit "database is locked". */
const OPENCODE_LAUNCH_GAP_MS = 2000;
const LOCKED_DB_RETRIES = 2;
const META_SAVE_THROTTLE_MS = 1500;
const WAIT_POLL_MS = 1000;

const CHILD_PREFACE = `You are a child coding agent spawned by another agent (your master) through Agent Hub. Nobody is watching interactively: work autonomously, do not ask questions or wait for confirmation, and do not try to spawn agents yourself. When you finish, end with a concise summary for the master: what you changed (files), what you verified, and anything left undone or uncertain.`;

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
  lastMetaSave: number;
  metaSaveTimer?: NodeJS.Timeout;
}

interface LaunchOutcome {
  parser: RunParser;
  exitCode: number | null;
  timedOut: boolean;
  spawnError?: Error;
  stderrTail: string;
}

export class AgentManager {
  readonly workspace: string;
  readonly agentsRoot: string;
  private agents = new Map<string, Tracked>();
  private runningCount = 0;
  private waiters: Array<() => void> = [];
  private lastOpencodeLaunch = 0;
  private opencodeLaunchChain: Promise<void> = Promise.resolve();

  constructor(workspace?: string) {
    this.workspace = resolve(
      workspace ?? process.env.AGENT_HUB_DIR ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd()
    );
    this.agentsRoot = join(this.workspace, ".context", "agents");
  }

  // ---- public API -----------------------------------------------------------

  async spawn(req: SpawnRequest): Promise<AgentMeta> {
    const types = loadTypes();
    const def = types[req.type];
    if (!def) {
      throw new HubError(
        `Unknown agent type "${req.type}".`,
        `Known types: ${Object.keys(types).join(", ")}.`
      );
    }
    let effort = def.defaultEffort;
    if (req.effort !== undefined) {
      if (!def.efforts.includes(req.effort)) {
        throw new HubError(
          `Effort "${req.effort}" is not available for type "${req.type}" (${def.harness}/${def.model}).`,
          def.efforts.length
            ? `Valid efforts for ${req.type}: ${def.efforts.join(", ")}.`
            : `${req.type} has no configurable effort; omit effort (or declare efforts for it in ~/.agent-hub/types.toml).`
        );
      }
      effort = req.effort;
    }
    const adapter = adapters[def.harness];
    const id = `${req.type}-${randomBytes(3).toString("hex")}`;
    const dir = join(this.agentsRoot, id);
    mkdirSync(dir, { recursive: true });

    const sourceCwd = resolve(req.cwd ?? this.workspace);
    const meta: AgentMeta = {
      id,
      type: req.type,
      harness: def.harness,
      model: def.model,
      ...(effort ? { effort } : {}),
      cwd: sourceCwd,
      workspace: this.workspace,
      isolation: req.isolation ?? "shared",
      state: "queued",
      turns: 1,
      timeoutMinutes: req.timeout_minutes ?? DEFAULT_TIMEOUT_MIN,
      startedAt: new Date().toISOString(),
      activityCount: 0,
    };

    if (meta.isolation === "worktree") {
      const treePath = join(dir, "tree");
      const branch = `hub/${id}`;
      try {
        execFileSync("git", ["worktree", "add", treePath, "-b", branch], {
          cwd: sourceCwd,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (e: any) {
        throw new HubError(
          `Failed to create git worktree: ${String(e?.stderr ?? e?.message ?? e).trim()}`,
          "Worktree isolation requires cwd to be inside a git repository with at least one commit. Use isolation:'shared' otherwise."
        );
      }
      meta.worktree = { path: treePath, branch };
      meta.cwd = treePath;
    }

    // Attachments are rendered from the source directory (the master's view),
    // not from a fresh worktree, so a reviewer child can see the master's
    // uncommitted diff even when isolated.
    const prompt = `${CHILD_PREFACE}\n\n${req.prompt}${buildAttachment(sourceCwd, req.attach)}`;
    const build = adapter.buildSpawn({ prompt, model: def.model, effort });

    const tracked: Tracked = { meta, lastMetaSave: 0 };
    this.agents.set(id, tracked);
    this.saveMeta(tracked, true);
    tracked.turn = this.runTurn(tracked, adapter, build);
    return { ...meta };
  }

  async send(id: string, message: string, attach?: AttachRequest): Promise<AgentMeta> {
    const tracked = this.requireAgent(id);
    const meta = tracked.meta;
    if (meta.state === "running" || meta.state === "queued") {
      throw new HubError(
        `Agent ${id} is still ${meta.state}.`,
        "Wait for it (wait_for_agents) or kill_agent first."
      );
    }
    if (!meta.sessionRef) {
      throw new HubError(
        `Agent ${id} has no session ref; its harness session cannot be resumed.`,
        "Check agent_log / the transcript for why the first turn failed, then spawn a fresh agent."
      );
    }
    const adapter = adapters[meta.harness];
    const build = adapter.buildResume({
      sessionRef: meta.sessionRef,
      message: `${message}${buildAttachment(meta.cwd, attach)}`,
      model: meta.model,
      effort: meta.effort,
    });
    meta.turns += 1;
    meta.state = "queued";
    meta.error = undefined;
    meta.endedAt = undefined;
    meta.exitCode = undefined;
    this.saveMeta(tracked, true);
    tracked.turn = this.runTurn(tracked, adapter, build);
    return { ...meta };
  }

  /** Wait for one agent's current turn to finish. */
  async waitFor(id: string): Promise<AgentMeta> {
    const tracked = this.requireAgent(id);
    if (tracked.turn) await tracked.turn;
    return { ...tracked.meta };
  }

  /**
   * Block until any of the given agents (default: every non-terminal agent
   * known to this workspace) reaches a terminal state, or until timeout /
   * abort. Returns the current metas of all watched agents.
   */
  async waitForAny(
    ids: string[] | undefined,
    timeoutMs: number,
    opts: { signal?: AbortSignal; onTick?: (elapsedMs: number) => void; tickMs?: number } = {}
  ): Promise<{ agents: AgentMeta[]; timedOut: boolean }> {
    const watched = (ids?.length ? ids.map((i) => this.requireAgent(i).meta.id) : this.status().filter((m) => !TERMINAL_STATES.includes(m.state)).map((m) => m.id));
    const start = Date.now();
    let lastTick = start;
    const tickMs = opts.tickMs ?? 30_000;
    const snapshot = () => watched.map((id) => this.status(id)[0]);
    for (;;) {
      const metas = snapshot();
      if (metas.some((m) => TERMINAL_STATES.includes(m.state))) return { agents: metas, timedOut: false };
      if (watched.length === 0) return { agents: metas, timedOut: false };
      const elapsed = Date.now() - start;
      if (elapsed >= timeoutMs || opts.signal?.aborted) return { agents: metas, timedOut: !opts.signal?.aborted };
      if (opts.onTick && Date.now() - lastTick >= tickMs) {
        lastTick = Date.now();
        opts.onTick(elapsed);
      }
      await sleep(Math.min(WAIT_POLL_MS, timeoutMs - elapsed));
    }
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
        if (m) seen.set(entry, this.reconcileForeign(m));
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
    this.saveMeta(tracked, true);
    return { ...meta };
  }

  killAll(): void {
    for (const t of this.agents.values()) {
      if ((t.meta.state === "running" || t.meta.state === "queued") && t.meta.pid) {
        t.meta.state = "killed";
        t.meta.error = "Killed because the master session ended.";
        t.meta.endedAt = new Date().toISOString();
        killTree(t.meta.pid);
        try {
          this.saveMeta(t, true);
        } catch {
          // best-effort during shutdown
        }
      }
    }
  }

  agentDir(id: string): string {
    return join(this.agentsRoot, id);
  }

  /** Last `tail` activity entries for an agent (from activity.jsonl on disk). */
  readLog(id: string, tail: number): { total: number; entries: Activity[] } {
    this.requireAgent(id);
    const p = join(this.agentDir(id), "activity.jsonl");
    if (!existsSync(p)) return { total: 0, entries: [] };
    const lines = readFileSync(p, "utf8").split("\n").filter((l) => l.trim());
    const entries: Activity[] = [];
    for (const l of lines.slice(-tail)) {
      try {
        entries.push(JSON.parse(l));
      } catch {
        // skip a torn line
      }
    }
    return { total: lines.length, entries };
  }

  // ---- internals ------------------------------------------------------------

  private requireAgent(id: string): Tracked {
    const tracked = this.agents.get(id);
    if (tracked) return tracked;
    // Adopt an agent persisted by a previous/other hub session in this workspace.
    const raw = this.readMeta(id);
    if (raw) {
      const meta = this.reconcileForeign(raw);
      if (meta.state === "running" || meta.state === "queued") {
        // Alive and owned by another live hub session; we can't await its process.
        throw new HubError(
          `Agent ${id} belongs to another hub session and is still ${meta.state}.`,
          "It was started by a different master session. Wait for it to finish (wait_for_agents polls its state on disk), or inspect agent_log."
        );
      }
      const adopted: Tracked = { meta, lastMetaSave: Date.now() };
      this.agents.set(id, adopted);
      return adopted;
    }
    throw new HubError(
      `Unknown agent id "${id}".`,
      "Call agent_status with no arguments to list known agents."
    );
  }

  /**
   * A meta read from disk that claims to be running but whose process is gone
   * was orphaned (its hub died mid-run). Mark it failed so it can be resumed
   * instead of blocking forever.
   */
  private reconcileForeign(meta: AgentMeta): AgentMeta {
    if ((meta.state === "running" || meta.state === "queued") && !(meta.pid && isPidAlive(meta.pid))) {
      meta.state = "failed";
      meta.error =
        "Orphaned: the hub session that started this agent ended while it was running. Its harness session may still be resumable with send_to_agent.";
      meta.endedAt = meta.endedAt ?? new Date().toISOString();
      try {
        this.writeMetaFile(meta);
      } catch {
        // read-only or racing; report the reconciled view regardless
      }
    }
    return meta;
  }

  private readMeta(id: string): AgentMeta | undefined {
    const p = join(this.agentsRoot, id, "meta.json");
    if (!existsSync(p)) return undefined;
    try {
      const m = JSON.parse(readFileSync(p, "utf8")) as AgentMeta;
      if (typeof m.activityCount !== "number") m.activityCount = 0;
      if (typeof m.timeoutMinutes !== "number") m.timeoutMinutes = DEFAULT_TIMEOUT_MIN;
      return m;
    } catch {
      return undefined;
    }
  }

  private writeMetaFile(meta: AgentMeta): void {
    const dir = join(this.agentsRoot, meta.id);
    mkdirSync(dir, { recursive: true });
    const p = join(dir, "meta.json");
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(meta, null, 2));
    renameSync(tmp, p); // atomic: other hub sessions never read a torn file
    if (meta.lastMessage !== undefined) {
      writeFileSync(join(dir, "last-message.md"), meta.lastMessage);
    }
  }

  /** Persist meta; throttled unless `now` (frequent activity updates would otherwise hammer disk). */
  private saveMeta(tracked: Tracked, now = false): void {
    const flush = () => {
      tracked.metaSaveTimer = undefined;
      tracked.lastMetaSave = Date.now();
      this.writeMetaFile(tracked.meta);
    };
    if (now) {
      if (tracked.metaSaveTimer) clearTimeout(tracked.metaSaveTimer);
      flush();
      return;
    }
    if (tracked.metaSaveTimer) return;
    const due = Math.max(0, META_SAVE_THROTTLE_MS - (Date.now() - tracked.lastMetaSave));
    tracked.metaSaveTimer = setTimeout(flush, due);
  }

  private recordActivity(tracked: Tracked, ev: ActivityEvent): void {
    const meta = tracked.meta;
    const a: Activity = { at: new Date().toISOString(), turn: meta.turns, ...ev };
    meta.activityCount += 1;
    meta.lastActivity = a;
    try {
      appendFileSync(join(this.agentDir(meta.id), "activity.jsonl"), JSON.stringify(a) + "\n");
    } catch {
      // logging must never break the run
    }
    this.saveMeta(tracked);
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

  /** Serialize opencode launches with a small gap to dodge its sqlite lock contention. */
  private async staggerLaunch(adapter: Adapter): Promise<void> {
    if (adapter.harness !== "opencode") return;
    const run = this.opencodeLaunchChain.then(async () => {
      const wait = this.lastOpencodeLaunch + OPENCODE_LAUNCH_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      this.lastOpencodeLaunch = Date.now();
    });
    this.opencodeLaunchChain = run.catch(() => {});
    await run;
  }

  private async runTurn(tracked: Tracked, adapter: Adapter, build: BuildResult): Promise<void> {
    const meta = tracked.meta;
    const timeoutMs = meta.timeoutMinutes * 60_000;
    await this.acquireSlot();
    try {
      if ((meta.state as AgentMeta["state"]) === "killed") return; // killed while queued
      meta.state = "running";
      meta.turnStartedAt = new Date().toISOString();
      meta.turnUsage = undefined;
      meta.changes = undefined;
      this.saveMeta(tracked, true);

      const baseTree = snapshotTree(meta.cwd);

      let attempt = 0;
      let outcome: LaunchOutcome;
      for (;;) {
        outcome = await this.launch(tracked, adapter, build, timeoutMs);
        const lockedDb =
          adapter.harness === "opencode" &&
          !outcome.timedOut &&
          !outcome.spawnError &&
          outcome.exitCode !== 0 &&
          !outcome.parser.sessionRef &&
          /database is locked/i.test(outcome.stderrTail) &&
          (meta.state as AgentMeta["state"]) !== "killed";
        if (lockedDb && attempt < LOCKED_DB_RETRIES) {
          attempt++;
          this.recordActivity(tracked, {
            kind: "error",
            summary: `opencode store locked at startup; retrying (${attempt}/${LOCKED_DB_RETRIES})`,
          });
          await sleep(2000 * attempt);
          continue;
        }
        break;
      }

      const { parser, exitCode, timedOut, spawnError, stderrTail } = outcome;
      if (parser.sessionRef) meta.sessionRef = parser.sessionRef;
      if (parser.finalMessage !== undefined) meta.lastMessage = parser.finalMessage;
      if (parser.usage) {
        meta.turnUsage = parser.usage;
        meta.usage = addUsage(meta.usage, parser.usage);
      }
      meta.changes = changesSince(meta.cwd, baseTree);
      meta.exitCode = exitCode;
      meta.endedAt = new Date().toISOString();

      // kill_agent can flip state to "killed" from outside while we await close.
      if ((meta.state as AgentMeta["state"]) === "killed") {
        // state already set by kill()
      } else if (timedOut) {
        meta.state = "timed_out";
        meta.error = `Timed out after ${meta.timeoutMinutes} minutes.`;
      } else if (spawnError) {
        meta.state = "failed";
        meta.error = `Failed to launch ${adapter.bin}: ${spawnError.message}`;
      } else if (parser.errorMessage) {
        meta.state = "failed";
        meta.error = parser.errorMessage;
      } else if (exitCode !== 0) {
        meta.state = "failed";
        meta.error = `${adapter.bin} exited with code ${exitCode}. stderr tail: ${stderrTail.slice(-1000)}`;
      } else {
        meta.state = "done";
      }
      this.saveMeta(tracked, true);
    } finally {
      this.releaseSlot();
    }
  }

  private async launch(
    tracked: Tracked,
    adapter: Adapter,
    build: BuildResult,
    timeoutMs: number
  ): Promise<LaunchOutcome> {
    const meta = tracked.meta;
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

    await this.staggerLaunch(adapter);

    const parser = adapter.newParser();
    parser.onActivity = (ev) => this.recordActivity(tracked, ev);

    // PWD must match cwd: Node's spawn does not update it, and OpenCode
    // resolves its project directory from $PWD (verified 1.18.5) — without
    // this, opencode children silently work in the master's directory.
    const child = spawn(adapter.bin, build.args, {
      cwd: meta.cwd,
      env: { ...process.env, ...build.env, PWD: meta.cwd, AGENT_HUB_CHILD: "1" },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    meta.pid = child.pid;
    this.saveMeta(tracked, true);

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

    return { parser, exitCode, timedOut, spawnError, stderrTail: stderrChunks.join("") };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

/** Kill a detached child's whole process group: SIGTERM, then SIGKILL after a grace period. */
function killTree(pid: number): void {
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        // already gone
      }
    }
  };
  signal("SIGTERM");
  setTimeout(() => signal("SIGKILL"), 5000).unref();
}
