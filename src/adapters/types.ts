import type { Activity, Harness, Usage } from "../types.js";

export type ActivityEvent = Pick<Activity, "kind" | "summary">;

/**
 * Stateful parser for one child run (one turn). Fed raw stdout lines;
 * accumulates the session ref, the final assistant message, usage, and any
 * error, and reports notable activity (tool calls, text) as it happens.
 */
export interface RunParser {
  feed(line: string): void;
  sessionRef?: string;
  finalMessage?: string;
  errorMessage?: string;
  usage?: Usage;
  onActivity?: (a: ActivityEvent) => void;
}

export interface BuildResult {
  args: string[];
  env?: Record<string, string>;
}

export interface Adapter {
  harness: Harness;
  /** Executable name, resolved via PATH. */
  bin: string;
  /** `effort` was validated against the agent type; undefined means leave the harness default. */
  buildSpawn(o: { prompt: string; model: string; effort?: string }): BuildResult;
  buildResume(o: { sessionRef: string; message: string; model: string; effort?: string }): BuildResult;
  newParser(): RunParser;
}

/** Parse a JSONL line, returning undefined for non-JSON output. */
export function tryJson(line: string): any | undefined {
  const t = line.trim();
  if (!t.startsWith("{")) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

/** Collapse whitespace and cap length for one-line summaries. */
export function snippet(text: unknown, max = 160): string {
  const s = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/** Best-effort one-line description of a tool call's input. */
export function describeToolInput(tool: string, input: any): string {
  if (input === null || input === undefined) return "";
  if (typeof input !== "object") return snippet(input);
  const t = tool.toLowerCase();
  const pick = (...keys: string[]) => {
    for (const k of keys) if (typeof input[k] === "string" && input[k]) return snippet(input[k]);
    return undefined;
  };
  if (t.includes("bash") || t.includes("shell") || t.includes("command")) {
    return pick("command", "cmd") ?? snippet(JSON.stringify(input));
  }
  const path = pick("file_path", "filePath", "path", "notebook_path");
  if (path) {
    const extra = pick("pattern", "old_string", "query");
    return extra ? `${path} (${extra})` : path;
  }
  return (
    pick("pattern", "query", "description", "prompt", "url", "content", "message") ??
    snippet(JSON.stringify(input))
  );
}

export function addUsage(base: Usage | undefined, add: Usage): Usage {
  return {
    input_tokens: (base?.input_tokens ?? 0) + add.input_tokens,
    output_tokens: (base?.output_tokens ?? 0) + add.output_tokens,
    ...(base?.cost_usd !== undefined || add.cost_usd !== undefined
      ? { cost_usd: round((base?.cost_usd ?? 0) + (add.cost_usd ?? 0)) }
      : {}),
  };
}

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}
