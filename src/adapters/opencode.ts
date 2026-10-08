import type { Usage } from "../types.js";
import type { Adapter, BuildResult, RunParser, ActivityEvent } from "./types.js";
import { addUsage, describeToolInput, snippet, tryJson } from "./types.js";

// OpenCode inherits the full parent env into stdio MCP servers, so the
// AGENT_HUB_CHILD env marker (set by the manager on every child) is what
// disables hub tools in opencode children. --dangerously-skip-permissions is
// the auto-approve flag on 1.1x.
const BASE_FLAGS = ["--format", "json", "--dangerously-skip-permissions"];

// Event shapes (opencode 1.18.x, `opencode run --format json`):
//   {type:"step_start"|"step_finish",sessionID,part:{tokens:{input,output,reasoning,cache},cost,reason}}
//   {type:"tool_use",sessionID,part:{tool,state:{status,input,title,error?}}}
//   {type:"text",sessionID,part:{messageID,text}}
//   {type:"error",message|...}
class OpencodeParser implements RunParser {
  sessionRef?: string;
  finalMessage?: string;
  errorMessage?: string;
  usage?: Usage;
  onActivity?: (a: ActivityEvent) => void;
  private parts = new Map<string, string[]>();
  private lastMessageId?: string;

  feed(line: string): void {
    const obj = tryJson(line);
    if (!obj) return;
    if (typeof obj.sessionID === "string") this.sessionRef = obj.sessionID;
    const part = obj.part;

    if (obj.type === "tool_use" && part?.type === "tool") {
      const tool = String(part.tool ?? "tool");
      const state = part.state ?? {};
      if (state.status === "error") {
        this.onActivity?.({ kind: "error", summary: `${tool}: ${snippet(state.error ?? "failed")}` });
      } else {
        const desc =
          typeof state.title === "string" && state.title
            ? snippet(state.title)
            : describeToolInput(tool, state.input);
        this.onActivity?.({ kind: "tool", summary: `${tool}: ${desc}` });
      }
    }

    if (obj.type === "text" && part?.type === "text" && typeof part.text === "string") {
      const mid = String(part.messageID ?? "?");
      const list = this.parts.get(mid) ?? [];
      list.push(part.text);
      this.parts.set(mid, list);
      this.lastMessageId = mid;
      this.finalMessage = list.join("\n");
      if (part.text.trim()) this.onActivity?.({ kind: "text", summary: snippet(part.text) });
    }

    if (obj.type === "step_finish" && part?.tokens && typeof part.tokens === "object") {
      const t = part.tokens;
      this.usage = addUsage(this.usage, {
        input_tokens: (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0),
        output_tokens: (t.output ?? 0) + (t.reasoning ?? 0),
        ...(typeof part.cost === "number" ? { cost_usd: part.cost } : {}),
      });
    }

    if (obj.type === "error") {
      this.errorMessage =
        typeof obj.message === "string"
          ? obj.message
          : typeof obj.error?.message === "string"
            ? obj.error.message
            : JSON.stringify(obj).slice(0, 500);
      this.onActivity?.({ kind: "error", summary: snippet(this.errorMessage) });
    }
  }
}

// OpenCode exposes reasoning effort as a model "variant" (`opencode models --verbose`).
function effortFlags(effort?: string): string[] {
  return effort ? ["--variant", effort] : [];
}

export const opencodeAdapter: Adapter = {
  harness: "opencode",
  bin: "opencode",

  buildSpawn({ prompt, model, effort }): BuildResult {
    return { args: ["run", prompt, ...BASE_FLAGS, "-m", model, ...effortFlags(effort)] };
  },

  buildResume({ sessionRef, message, model, effort }): BuildResult {
    return { args: ["run", message, "--session", sessionRef, ...BASE_FLAGS, "-m", model, ...effortFlags(effort)] };
  },

  newParser: () => new OpencodeParser(),
};
