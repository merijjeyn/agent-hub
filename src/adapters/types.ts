import type { Harness } from "../types.js";

/**
 * Stateful parser for one child run (one turn). Fed raw stdout lines;
 * accumulates the session ref, the final assistant message, and any error.
 */
export interface RunParser {
  feed(line: string): void;
  sessionRef?: string;
  finalMessage?: string;
  errorMessage?: string;
}

export interface BuildResult {
  args: string[];
  env?: Record<string, string>;
  /**
   * Session ref assigned by the hub at spawn time (pi supports --session-id,
   * so we choose the id instead of parsing it back).
   */
  assignSessionRef?: string;
}

export interface Adapter {
  harness: Harness;
  /** Executable name, resolved via PATH. */
  bin: string;
  buildSpawn(o: { prompt: string; model?: string; provider?: string }): BuildResult;
  buildResume(o: {
    sessionRef: string;
    message: string;
    model?: string;
    provider?: string;
  }): BuildResult;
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
