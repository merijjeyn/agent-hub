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
  /** Thinking-effort levels the model accepts, lowest to highest. Empty = not configurable. */
  efforts: string[];
  /** Effort used when spawn_agent gives none; undefined leaves the harness default. */
  defaultEffort?: string;
}

/** Spawns default to this effort on every type that offers it. */
export const PREFERRED_DEFAULT_EFFORT = "xhigh";

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CODEX_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];

/**
 * Built-in types. Model ids were verified against the CLIs installed on this
 * machine (claude 2.1.269, codex 0.154.0, opencode 1.18.5); effort levels
 * against claude 2.1.294 (`--effort`), codex 0.159.3 (models_cache.json
 * supported_reasoning_levels) and opencode 1.18.31 (`opencode models
 * --verbose` variants). Override or add entries in ~/.agent-hub/types.toml
 * when ids churn, e.g.
 *
 *   [astra]
 *   harness = "codex"
 *   model = "gpt-6.3-astra"
 *   efforts = ["low", "medium", "high", "xhigh", "max", "ultra"]
 *   default_effort = "high"
 */
export const DEFAULT_TYPES: Record<string, Omit<AgentTypeDef, "defaultEffort">> = {
  fable: {
    harness: "claude",
    model: "fable",
    description: "Claude Code on the latest Fable model (Anthropic flagship). Strongest general reasoning; best for design, tricky debugging, review.",
    efforts: CLAUDE_EFFORTS,
  },
  opus: {
    harness: "claude",
    model: "claude-opus-5-5",
    description: "Claude Code on Claude Opus 5.5. Strong implementation and review from the Claude family at lower cost than fable.",
    efforts: CLAUDE_EFFORTS,
  },
  astra: {
    harness: "codex",
    model: "gpt-6.3-astra",
    description: "Codex on GPT-6.3 Astra (OpenAI flagship). Heavy implementation and long autonomous coding runs.",
    efforts: CODEX_EFFORTS,
  },
  sol: {
    harness: "codex",
    model: "gpt-6.2-sol",
    description: "Codex on GPT-6.2 Sol. Solid implementation at lower cost than astra.",
    efforts: CODEX_EFFORTS,
  },
  kimi: {
    harness: "opencode",
    model: "moonshotai/kimi-k3",
    description: "OpenCode on Kimi K3 (Moonshot). Good independent reviewer / second opinion from a different model family.",
    efforts: ["low", "high", "max"],
  },
  glm: {
    harness: "opencode",
    model: "opencode/glm-5.3",
    description: "OpenCode on GLM 5.3 (Zhipu). Fast and cheap; mechanical edits, scans, quick checks.",
    efforts: ["low", "high", "max"],
  },
  muse: {
    harness: "opencode",
    model: "opencode/muse-spark-1.3",
    description: "OpenCode on Muse Spark 1.3. Another model family for cross-checks and alternative takes.",
    efforts: ["minimal", "low", "medium", "high", "xhigh"],
  },
  // Antigravity CLI (`agy models`): the model ids are base names; effort goes via --effort.
  neon: {
    harness: "agy",
    model: "gemini-4-neon",
    description: "Antigravity CLI on Gemini 4 Neon (Google flagship). Strong reasoning and implementation from the Gemini family.",
    efforts: ["low", "medium", "high", "xhigh"],
  },
  carbon: {
    harness: "agy",
    model: "gemini-4-carbon",
    description: "Antigravity CLI on Gemini 4 Carbon. Mid-tier Gemini; balanced speed and quality.",
    efforts: ["low", "medium", "high"],
  },
  hydrogen: {
    harness: "agy",
    model: "gemini-4-hydrogen",
    description: "Antigravity CLI on Gemini 4 Hydrogen. Lightweight Gemini; fast, cheap mechanical work and quick checks.",
    efforts: ["low", "medium", "high", "xhigh"],
  },
};

export const TYPES_PATH = join(homedir(), ".agent-hub", "types.toml");

export function loadTypes(): Record<string, AgentTypeDef> {
  const types: Record<string, AgentTypeDef> = {};
  for (const [name, def] of Object.entries(DEFAULT_TYPES)) {
    types[name] = { ...def, defaultEffort: pickDefaultEffort(def.efforts) };
  }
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
    const efforts =
      Array.isArray(def.efforts) && def.efforts.every((e: unknown) => typeof e === "string")
        ? (def.efforts as string[])
        : base?.efforts ?? [];
    let defaultEffort = pickDefaultEffort(efforts);
    if (typeof def.default_effort === "string") {
      if (efforts.includes(def.default_effort)) defaultEffort = def.default_effort;
      else console.error(`[agent-hub] ${TYPES_PATH}: [${name}] default_effort "${def.default_effort}" is not in its efforts; ignoring it`);
    }
    types[name] = {
      harness,
      model,
      description:
        typeof def.description === "string" && def.description
          ? def.description
          : base?.description ?? `${harness} on ${model}`,
      efforts,
      defaultEffort,
    };
  }
  return types;
}

function pickDefaultEffort(efforts: string[]): string | undefined {
  return efforts.includes(PREFERRED_DEFAULT_EFFORT) ? PREFERRED_DEFAULT_EFFORT : undefined;
}

/** One-line-per-type summary used in tool descriptions. */
export function describeTypes(types: Record<string, AgentTypeDef>): string {
  return Object.entries(types)
    .map(([name, t]) => {
      const effort = t.efforts.length
        ? ` Efforts: ${t.efforts.join(", ")} (default ${t.defaultEffort ?? "the harness's own"}).`
        : "";
      return `${name} = ${t.harness}/${t.model}: ${t.description}${effort}`;
    })
    .join("\n");
}
