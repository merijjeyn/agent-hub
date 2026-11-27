import type { Usage } from "../types.js";
import type { Adapter, BuildResult, RunParser, ActivityEvent } from "./types.js";
import { describeToolInput, snippet, tryJson } from "./types.js";

// Antigravity CLI (`agy`). Children run with no MCP servers of their own
// (`agy mcp list` is empty on this machine); the manager's AGENT_HUB_CHILD env
// marker disables hub tools should the user ever register the hub there.
const BASE_FLAGS = ["--output-format", "stream-json", "--dangerously-skip-permissions"];

// Event shapes (agy 1.5.x, `agy -p … --output-format stream-json`):
//   {event:"init",conversation_id,init:{model,cwd,tools,permission_mode}}
//   {event:"step_update",step_update:{step_index,state:"ACTIVE"|"DONE",step_type:"user_input"|"agent_response"|"tool",
//      tool_name?,tool_info?:{name,parameters,output?},text_delta?,usage?}}
//   {event:"result",result:{conversation_id,status:"SUCCESS"|"ERROR",response,error?,usage:{input_tokens,output_tokens,thinking_tokens,cache_read_tokens}}}
class AgyParser implements RunParser {
  sessionRef?: string;
  finalMessage?: string;
  errorMessage?: string;
  usage?: Usage;
  onActivity?: (a: ActivityEvent) => void;
  private text = new Map<number, string>();

  feed(line: string): void {
    const obj = tryJson(line);
    if (!obj) return;

    if (obj.event === "init" && typeof obj.conversation_id === "string") {
      this.sessionRef = obj.conversation_id;
    }

    if (obj.event === "step_update" && obj.step_update) {
      const s = obj.step_update;
      if (typeof s.conversation_id === "string") this.sessionRef = s.conversation_id;
      if (s.step_type === "tool" && s.state === "ACTIVE") {
        const tool = String(s.tool_name ?? s.tool_info?.name ?? "tool");
        this.onActivity?.({ kind: "tool", summary: `${tool}: ${describeParams(tool, s.tool_info?.parameters)}` });
      }
      if (s.step_type === "agent_response") {
        const idx = Number(s.step_index);
        if (typeof s.text_delta === "string") this.text.set(idx, (this.text.get(idx) ?? "") + s.text_delta);
        if (s.state === "DONE") {
          const t = (this.text.get(idx) ?? "").trim();
          if (t) {
            this.finalMessage = t;
            this.onActivity?.({ kind: "text", summary: snippet(t) });
          }
        }
      }
    }

    if (obj.event === "result" && obj.result) {
      const r = obj.result;
      if (typeof r.conversation_id === "string" && r.conversation_id) this.sessionRef = r.conversation_id;
      if (typeof r.response === "string" && r.response.trim()) this.finalMessage = r.response.trim();
      if (r.status && r.status !== "SUCCESS") {
        this.errorMessage = typeof r.error === "string" && r.error ? r.error : `agy status ${r.status}`;
        this.onActivity?.({ kind: "error", summary: snippet(this.errorMessage) });
      }
      const u = r.usage;
      if (u && typeof u === "object") {
        this.usage = {
          input_tokens: (u.input_tokens ?? 0) + (u.cache_read_tokens ?? 0),
          output_tokens: (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0),
        };
      }
    }
  }
}

/** agy tool parameters use CamelCase keys (CommandLine, TargetFile, …) the shared describer doesn't know. */
function describeParams(tool: string, params: any): string {
  if (params && typeof params === "object") {
    for (const k of ["CommandLine", "TargetFile", "AbsolutePath", "FilePath", "SearchPath", "Query", "Pattern", "Url", "DirectoryPath"]) {
      if (typeof params[k] === "string" && params[k]) return snippet(params[k]);
    }
  }
  return describeToolInput(tool, params);
}

// agy accepts a base model id plus `--effort` (e.g. gemini-4-neon + xhigh); the
// manager validated the level against the type's efforts.
function effortFlags(effort?: string): string[] {
  return effort ? ["--effort", effort] : [];
}

export const agyAdapter: Adapter = {
  harness: "agy",
  bin: "agy",

  buildSpawn({ prompt, model, effort }): BuildResult {
    return { args: ["-p", prompt, ...BASE_FLAGS, "--model", model, ...effortFlags(effort)] };
  },

  buildResume({ sessionRef, message, model, effort }): BuildResult {
    return { args: ["-p", message, "--conversation", sessionRef, ...BASE_FLAGS, "--model", model, ...effortFlags(effort)] };
  },

  newParser: () => new AgyParser(),
};
