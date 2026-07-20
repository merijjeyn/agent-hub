export type Harness = "claude" | "codex" | "opencode" | "pi";

export const HARNESSES: Harness[] = ["claude", "codex", "opencode", "pi"];

export type AgentState =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "timed_out"
  | "killed";

export interface WorktreeInfo {
  path: string;
  branch: string;
}

export interface AgentMeta {
  id: string;
  harness: Harness;
  model?: string;
  provider?: string;
  role?: string;
  /** Directory the child executes in (worktree path when isolated). */
  cwd: string;
  /** Workspace root that owns .context/agents for this child. */
  workspace: string;
  isolation: "shared" | "worktree";
  worktree?: WorktreeInfo;
  /** Harness-native session/thread id used for follow-up turns. */
  sessionRef?: string;
  state: AgentState;
  pid?: number;
  turns: number;
  startedAt: string;
  endedAt?: string;
  lastMessage?: string;
  error?: string;
  exitCode?: number | null;
}

export interface RoleDef {
  harness: Harness;
  model?: string;
  provider?: string;
  preamble?: string;
  description?: string;
}

export interface SpawnRequest {
  role?: string;
  harness?: Harness;
  model?: string;
  provider?: string;
  prompt: string;
  cwd?: string;
  isolation?: "shared" | "worktree";
  wait?: boolean;
  timeout_minutes?: number;
}
