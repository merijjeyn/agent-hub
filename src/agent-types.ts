import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { Harness } from "./types.js";
import { HARNESSES } from "./types.js";

/** A spawnable agent "type": a fixed harness + model pairing the master picks by name. */
export interface AgentTypeDef {
  harness: Harness;
  model: string;
  description: string;
}

/**
 * Built-in types. Model ids were verified against the CLIs installed on this
 * machine (claude 2.1.269, codex 0.154.0, opencode 1.18.5). Override or add
 * entries in ~/.agent-hub/types.toml when ids churn, e.g.
 *
 *   [astra]
 *   harness = "codex"
 *   model = "gpt-6.1-astra"
 */
export const DEFAULT_TYPES: Record<string, AgentTypeDef> = {
  fable: {
    harness: "claude",
    model: "fable",
    description: "Claude Code on the latest Fable model (Anthropic flagship). Strongest general reasoning; best for design, tricky debugging, review.",
  },
  opus: {
    harness: "claude",
    model: "claude-opus-5-5",
    description: "Claude Code on Claude Opus 5.5. Strong implementation and review from the Claude family at lower cost than fable.",
  },
  astra: {
    harness: "codex",
    model: "gpt-6-astra",
    description: "Codex on GPT-6 Astra (OpenAI flagship). Heavy implementation and long autonomous coding runs.",
  },
  sol: {
    harness: "codex",
    model: "gpt-5.6-sol",
    description: "Codex on GPT-5.6 Sol. Solid implementation at lower cost than astra.",
  },
  kimi: {
    harness: "opencode",
    model: "moonshotai/kimi-k3",
    description: "OpenCode on Kimi K3 (Moonshot). Good independent reviewer / second opinion from a different model family.",
  },
  glm: {
    harness: "opencode",
    model: "opencode/glm-5.3",
    description: "OpenCode on GLM 5.3 (Zhipu). Fast and cheap; mechanical edits, scans, quick checks.",
  },
  muse: {
    harness: "opencode",
    model: "opencode/muse-spark-1.3",
    description: "OpenCode on Muse Spark 1.3. Another model family for cross-checks and alternative takes.",
  },
};

export const TYPES_PATH = join(homedir(), ".agent-hub", "types.toml");

export function loadTypes(): Record<string, AgentTypeDef> {
  const types: Record<string, AgentTypeDef> = { ...DEFAULT_TYPES };
  if (!existsSync(TYPES_PATH)) return types;
  let raw: Record<string, any>;
  try {
    raw = parseToml(readFileSync(TYPES_PATH, "utf8")) as Record<string, any>;
  } catch (e) {
    console.error(`[agent-hub] ignoring unreadable ${TYPES_PATH}: ${String((e as Error).message)}`);
    return types;
  }
  for (const [name, def] of Object.entries(raw)) {
    if (typeof def !== "object" || def === null) continue;
    const base = types[name];
    const harness = (def.harness ?? base?.harness) as Harness | undefined;
    const model = typeof def.model === "string" && def.model ? def.model : base?.model;
    if (!harness || !HARNESSES.includes(harness) || !model) continue;
    types[name] = {
      harness,
      model,
      description:
        typeof def.description === "string" && def.description
          ? def.description
          : base?.description ?? `${harness} on ${model}`,
    };
  }
  return types;
}

/** One-line-per-type summary used in tool descriptions. */
export function describeTypes(types: Record<string, AgentTypeDef>): string {
  return Object.entries(types)
    .map(([name, t]) => `${name} = ${t.harness}/${t.model}: ${t.description}`)
    .join("\n");
}
