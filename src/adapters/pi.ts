import { randomUUID } from "node:crypto";
import type { Adapter, BuildResult, RunParser } from "./types.js";
import { tryJson } from "./types.js";

// pi is yolo by default (no permission system) and has no MCP client, so
// there is nothing to strip for the depth cap. --session-id lets the hub
// assign the session id up front ("creating it if missing"), so resume never
// depends on parsing.
class PiParser implements RunParser {
  sessionRef?: string;
  finalMessage?: string;
  errorMessage?: string;

  feed(line: string): void {
    const obj = tryJson(line);
    if (!obj) return;
    if (obj.type === "session" && typeof obj.id === "string") this.sessionRef = obj.id;
    if (obj.type === "message_end" && obj.message?.role === "assistant") {
      const msg = obj.message;
      const text = (Array.isArray(msg.content) ? msg.content : [])
        .filter((c: any) => c?.type === "text" && typeof c.text === "string")
        .map((c: any) => c.text)
        .join("\n");
      if (msg.stopReason === "error") {
        this.errorMessage = String(msg.errorMessage ?? "pi run failed");
      } else if (text) {
        this.finalMessage = text;
      }
    }
  }
}

function modelArgs(provider?: string, model?: string): string[] {
  const args: string[] = [];
  if (provider) args.push("--provider", provider);
  if (model) args.push("--model", model);
  return args;
}

export const piAdapter: Adapter = {
  harness: "pi",
  bin: "pi",

  buildSpawn({ prompt, model, provider }): BuildResult {
    const id = randomUUID();
    return {
      args: ["-p", "--mode", "json", "--session-id", id, ...modelArgs(provider, model), prompt],
      assignSessionRef: id,
    };
  },

  buildResume({ sessionRef, message, model, provider }): BuildResult {
    return {
      args: [
        "-p",
        "--mode",
        "json",
        "--session-id",
        sessionRef,
        ...modelArgs(provider, model),
        message,
      ],
    };
  },

  newParser: () => new PiParser(),
};
