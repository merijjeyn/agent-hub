import type { Adapter, BuildResult, RunParser } from "./types.js";
import { tryJson } from "./types.js";

// -c mcp_servers={} strips every configured MCP server for this invocation —
// codex does not propagate env to MCP subprocesses, so config exclusion is the
// depth-cap mechanism here.
const BASE_FLAGS = ["--json", "--yolo", "--skip-git-repo-check", "-c", "mcp_servers={}"];

class CodexParser implements RunParser {
  sessionRef?: string;
  finalMessage?: string;
  errorMessage?: string;

  feed(line: string): void {
    const obj = tryJson(line);
    if (!obj) return;
    if (obj.type === "thread.started" && typeof obj.thread_id === "string") {
      this.sessionRef = obj.thread_id;
    }
    if (obj.type === "item.completed" && obj.item?.type === "agent_message") {
      if (typeof obj.item.text === "string") this.finalMessage = obj.item.text;
    }
    if (obj.type === "turn.failed") {
      this.errorMessage = String(obj.error?.message ?? "turn failed");
    }
    if (obj.type === "error" && typeof obj.message === "string") {
      this.errorMessage = obj.message;
    }
  }
}

export const codexAdapter: Adapter = {
  harness: "codex",
  bin: "codex",

  buildSpawn({ prompt, model }): BuildResult {
    const args = ["exec", prompt, ...BASE_FLAGS];
    if (model) args.push("-m", model);
    return { args };
  },

  buildResume({ sessionRef, message, model }): BuildResult {
    const args = ["exec", "resume", sessionRef, message, ...BASE_FLAGS];
    if (model) args.push("-m", model);
    return { args };
  },

  newParser: () => new CodexParser(),
};
