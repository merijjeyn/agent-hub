import type { Adapter } from "./types.js";
import type { Harness } from "../types.js";
import { agyAdapter } from "./agy.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { opencodeAdapter } from "./opencode.js";

export const adapters: Record<Harness, Adapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  opencode: opencodeAdapter,
  agy: agyAdapter,
};

export type { Adapter } from "./types.js";
