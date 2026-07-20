import type { Adapter, BuildResult, RunParser } from "./types.js";
import { tryJson } from "./types.js";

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

class ClaudeParser implements RunParser {
  sessionRef?: string;
  finalMessage?: string;
  errorMessage?: string;

  feed(line: string): void {
    const obj = tryJson(line);
    if (!obj) return;
    if (typeof obj.session_id === "string") this.sessionRef = obj.session_id;
    if (obj.type === "result") {
      if (typeof obj.result === "string") this.finalMessage = obj.result;
      if (obj.is_error) {
        this.errorMessage =
          typeof obj.result === "string" ? obj.result : String(obj.subtype ?? "unknown error");
      }
    }
  }
}

export const claudeAdapter: Adapter = {
  harness: "claude",
  bin: "claude",

  buildSpawn({ prompt, model }): BuildResult {
    const args = ["-p", prompt, ...BASE_FLAGS];
    if (model) args.push("--model", model);
    return { args };
  },

  buildResume({ sessionRef, message, model }): BuildResult {
    const args = ["-p", message, "--resume", sessionRef, ...BASE_FLAGS];
    if (model) args.push("--model", model);
    return { args };
  },

  newParser: () => new ClaudeParser(),
};
