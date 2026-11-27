export type Harness = "claude" | "codex" | "opencode" | "agy";

export const HARNESSES: Harness[] = ["claude", "codex", "opencode", "agy"];

export type AgentState = "queued" | "running" | "done" | "failed" | "timed_out" | "killed";

export const TERMINAL_STATES: AgentState[] = ["done", "failed", "timed_out", "killed"];

export interface WorktreeInfo {
  path: string;
  branch: string;
}

/** One line of the condensed activity log (what the child is doing). */
export interface Activity {
  at: string;
  turn: number;
  kind: "tool" | "text" | "error";
  summary: string;
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cost_usd?: number;
}

export interface FileChange {
  /** A (added), M (modified), D (deleted), R (renamed), T (type change). */
  status: string;
  path: string;
}

/** What a child changed in its cwd during one turn (tree snapshot before vs after). */
export interface Changes {
  files: FileChange[];
  stat: string;
}

export interface AgentMeta {
  id: string;
  type: string;
  harness: Harness;
  model: string;
  /** Thinking effort every turn runs at; undefined = the harness default. */
  effort?: string;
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
  timeoutMinutes: number;
  startedAt: string;
  turnStartedAt?: string;
  endedAt?: string;
  lastMessage?: string;
  error?: string;
  exitCode?: number | null;
  /** Cumulative over all turns. */
  usage?: Usage;
  /** Usage for the most recent turn only. */
  turnUsage?: Usage;
  /** Files changed during the most recent turn. */
  changes?: Changes;
  activityCount: number;
  lastActivity?: Activity;
}

export interface AttachRequest {
  /** Inline the working-tree diff of the child's cwd versus HEAD into the prompt. */
  diff?: boolean;
  /** Inline these files (paths relative to the child's cwd) into the prompt. */
  files?: string[];
}

export interface SpawnRequest {
  type: string;
  prompt: string;
  /** Thinking effort; must be one of the type's efforts. Defaults to the type's defaultEffort. */
  effort?: string;
  cwd?: string;
  isolation?: "shared" | "worktree";
  timeout_minutes?: number;
  attach?: AttachRequest;
}
