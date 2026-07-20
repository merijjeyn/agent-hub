import type { Adapter, BuildResult, RunParser } from "./types.js";
import { tryJson } from "./types.js";

// OpenCode inherits the full parent env into stdio MCP servers, so the
// AGENT_HUB_CHILD env marker (set by the manager on every child) is what
// disables hub tools in opencode children. --dangerously-skip-permissions is
// the auto-approve flag on 1.14.x (newer versions alias it as --auto).
const BASE_FLAGS = ["--format", "json", "--dangerously-skip-permissions"];

class OpencodeParser implements RunParser {
  sessionRef?: string;
  finalMessage?: string;
  errorMessage?: string;
  private parts = new Map<string, string[]>();
  private lastMessageId?: string;

  feed(line: string): void {
    const obj = tryJson(line);
    if (!obj) return;
    if (typeof obj.sessionID === "string") this.sessionRef = obj.sessionID;
    if (obj.type === "text" && obj.part?.type === "text" && typeof obj.part.text === "string") {
      const mid = String(obj.part.messageID ?? "?");
      const list = this.parts.get(mid) ?? [];
      list.push(obj.part.text);
      this.parts.set(mid, list);
      this.lastMessageId = mid;
    }
    if (obj.type === "error") {
      this.errorMessage =
        typeof obj.message === "string" ? obj.message : JSON.stringify(obj).slice(0, 500);
    }
    if (this.lastMessageId) {
      this.finalMessage = (this.parts.get(this.lastMessageId) ?? []).join("\n");
    }
  }
}

export const opencodeAdapter: Adapter = {
  harness: "opencode",
  bin: "opencode",

  buildSpawn({ prompt, model }): BuildResult {
    const args = ["run", prompt, ...BASE_FLAGS];
    if (model) args.push("-m", model);
    return { args };
  },

  buildResume({ sessionRef, message, model }): BuildResult {
    const args = ["run", message, "--session", sessionRef, ...BASE_FLAGS];
    if (model) args.push("-m", model);
    return { args };
  },

  newParser: () => new OpencodeParser(),
};
