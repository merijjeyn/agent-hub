import type { Usage } from "../types.js";
import type { Adapter, BuildResult, RunParser, ActivityEvent } from "./types.js";
import { describeToolInput, snippet, tryJson } from "./types.js";

// Children get an explicitly empty MCP config: --strict-mcp-config makes claude
// ignore every other MCP source, which is what enforces the depth cap (no hub
// tools in children).
const EMPTY_MCP = JSON.stringify({ mcpServers: {} });

const BASE_FLAGS = [
  "--output-format",
  "stream-json",
  "--verbose", // stream-json in print mode requires --verbose
  "--dangerously-skip-permissions",
  "--strict-mcp-config",
  "--mcp-config",
  EMPTY_MCP,
];

// Event shapes (claude 2.1.x, --output-format stream-json):
//   {type:"system",subtype:"init",session_id,...}
//   {type:"assistant",message:{content:[{type:"tool_use",name,input}|{type:"text",text}|{type:"thinking"}]}}
//   {type:"user",message:{content:[{type:"tool_result",...}]}}
//   {type:"result",subtype:"success"|...,is_error,result,usage,total_cost_usd,session_id}
class ClaudeParser implements RunParser {
  sessionRef?: string;
  finalMessage?: string;
  errorMessage?: string;
  usage?: Usage;
  onActivity?: (a: ActivityEvent) => void;

  feed(line: string): void {
    const obj = tryJson(line);
    if (!obj) return;
    if (typeof obj.session_id === "string") this.sessionRef = obj.session_id;

    if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
      for (const block of obj.message.content) {
        if (block?.type === "tool_use") {
          this.onActivity?.({
            kind: "tool",
            summary: `${block.name}: ${describeToolInput(String(block.name ?? ""), block.input)}`,
          });
        } else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
          this.onActivity?.({ kind: "text", summary: snippet(block.text) });
        }
      }
    }

    if (obj.type === "result") {
      if (typeof obj.result === "string") this.finalMessage = obj.result;
      if (obj.is_error) {
        this.errorMessage =
          typeof obj.result === "string" && obj.result
            ? obj.result
            : String(obj.subtype ?? "unknown error");
      }
      const u = obj.usage;
      if (u && typeof u === "object") {
        this.usage = {
          input_tokens:
            (u.input_tokens ?? 0) +
            (u.cache_creation_input_tokens ?? 0) +
            (u.cache_read_input_tokens ?? 0),
          output_tokens: u.output_tokens ?? 0,
          ...(typeof obj.total_cost_usd === "number" ? { cost_usd: obj.total_cost_usd } : {}),
        };
      }
    }
  }
}

// claude only warns on an unknown --effort and falls back to its default, so
// the manager validates the level before it gets here.
function effortFlags(effort?: string): string[] {
  return effort ? ["--effort", effort] : [];
}

export const claudeAdapter: Adapter = {
  harness: "claude",
  bin: "claude",

  buildSpawn({ prompt, model, effort }): BuildResult {
    return { args: ["-p", prompt, ...BASE_FLAGS, "--model", model, ...effortFlags(effort)] };
  },

  buildResume({ sessionRef, message, model, effort }): BuildResult {
    return { args: ["-p", message, "--resume", sessionRef, ...BASE_FLAGS, "--model", model, ...effortFlags(effort)] };
  },

  newParser: () => new ClaudeParser(),
};
