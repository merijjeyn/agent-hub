import type { Usage } from "../types.js";
import type { Adapter, BuildResult, RunParser, ActivityEvent } from "./types.js";
import { addUsage, snippet, tryJson } from "./types.js";

// -c mcp_servers={} strips every configured MCP server for this invocation —
// codex does not propagate env to MCP subprocesses, so config exclusion is the
// depth-cap mechanism here.
const BASE_FLAGS = ["--json", "--yolo", "--skip-git-repo-check", "-c", "mcp_servers={}"];

// Event shapes (codex-cli 0.154.x, `codex exec --json`):
//   {type:"thread.started",thread_id}
//   {type:"turn.started"} / {type:"turn.completed",usage:{input_tokens,cached_input_tokens,output_tokens,...}}
//   {type:"item.started"|"item.completed",item:{id,type,...}} where item.type is one of
//     agent_message{text} | command_execution{command,exit_code,status} | file_change{changes:[{path,kind}]}
//     | reasoning | mcp_tool_call{server,tool} | web_search{query} | todo_list
//   {type:"turn.failed",error:{message}} / {type:"error",message}
class CodexParser implements RunParser {
  sessionRef?: string;
  finalMessage?: string;
  errorMessage?: string;
  usage?: Usage;
  onActivity?: (a: ActivityEvent) => void;

  feed(line: string): void {
    const obj = tryJson(line);
    if (!obj) return;
    if (obj.type === "thread.started" && typeof obj.thread_id === "string") {
      this.sessionRef = obj.thread_id;
    }

    const item = obj.item;
    if (obj.type === "item.started" && item?.type === "command_execution") {
      this.onActivity?.({ kind: "tool", summary: `run: ${snippet(item.command)}` });
    }
    if (obj.type === "item.completed" && item) {
      switch (item.type) {
        case "agent_message":
          if (typeof item.text === "string") {
            this.finalMessage = item.text;
            if (item.text.trim()) this.onActivity?.({ kind: "text", summary: snippet(item.text) });
          }
          break;
        case "command_execution":
          if (typeof item.exit_code === "number" && item.exit_code !== 0) {
            this.onActivity?.({
              kind: "tool",
              summary: `exit ${item.exit_code}: ${snippet(item.command)}`,
            });
          }
          break;
        case "file_change": {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          const desc = changes
            .map((c: any) => `${String(c.kind ?? "edit")} ${String(c.path ?? "?")}`)
            .join(", ");
          this.onActivity?.({ kind: "tool", summary: `edit: ${snippet(desc || "(unknown files)")}` });
          break;
        }
        case "mcp_tool_call":
          this.onActivity?.({
            kind: "tool",
            summary: `mcp ${String(item.server ?? "?")}.${String(item.tool ?? "?")}`,
          });
          break;
        case "web_search":
          this.onActivity?.({ kind: "tool", summary: `search: ${snippet(item.query)}` });
          break;
        default:
          break;
      }
    }

    if (obj.type === "turn.completed" && obj.usage && typeof obj.usage === "object") {
      const u = obj.usage;
      this.usage = addUsage(this.usage, {
        input_tokens: u.input_tokens ?? 0,
        output_tokens: u.output_tokens ?? 0,
      });
    }
    if (obj.type === "turn.failed") {
      this.errorMessage = String(obj.error?.message ?? "turn failed");
      this.onActivity?.({ kind: "error", summary: snippet(this.errorMessage) });
    }
    if (obj.type === "error" && typeof obj.message === "string") {
      this.errorMessage = obj.message;
      this.onActivity?.({ kind: "error", summary: snippet(obj.message) });
    }
  }
}

function effortFlags(effort?: string): string[] {
  return effort ? ["-c", `model_reasoning_effort="${effort}"`] : [];
}

export const codexAdapter: Adapter = {
  harness: "codex",
  bin: "codex",

  buildSpawn({ prompt, model, effort }): BuildResult {
    return { args: ["exec", prompt, ...BASE_FLAGS, "-m", model, ...effortFlags(effort)] };
  },

  buildResume({ sessionRef, message, model, effort }): BuildResult {
    return { args: ["exec", "resume", sessionRef, message, ...BASE_FLAGS, "-m", model, ...effortFlags(effort)] };
  },

  newParser: () => new CodexParser(),
};
