import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { RoleDef, Harness } from "./types.js";
import { HARNESSES } from "./types.js";

export const ROLES_PATH = join(homedir(), ".agent-hub", "roles.toml");

export const DEFAULT_ROLES_TOML = `# Agent Hub roles — map an intent to a harness + model.
# A master agent can spawn_agent({role: "reviewer", prompt: "..."}) instead of
# hardcoding harness/model. Edit freely; changes apply to new master sessions.

[designer]
harness = "claude"
model = "opus"
description = "Architecture and design work"
preamble = "You are acting as a software architect. Think through trade-offs and produce clear, decision-oriented output. Do not modify files unless explicitly asked."

[implementer]
harness = "codex"
model = "gpt-5.6-sol"
description = "Heavy implementation work (GPT-5.6 flagship)"

[implementer-fast]
harness = "codex"
model = "gpt-5.6-luna"
description = "Quick implementation and mechanical edits (GPT-5.6 fast tier)"

[reviewer]
harness = "opencode"
model = "moonshotai/kimi-k3"
description = "Code review with Kimi K3"
preamble = "You are a rigorous code reviewer. Report concrete findings with file:line references, ranked by severity. Do not modify files unless explicitly asked."

[sidekick]
harness = "pi"
provider = "openai-codex"
model = "gpt-5.6-luna"
description = "Minimal fast agent for small, scoped tasks"
`;

export function loadRoles(): Record<string, RoleDef> {
  const source = existsSync(ROLES_PATH) ? readFileSync(ROLES_PATH, "utf8") : DEFAULT_ROLES_TOML;
  const raw = parseToml(source) as Record<string, any>;
  const roles: Record<string, RoleDef> = {};
  for (const [name, def] of Object.entries(raw)) {
    if (typeof def !== "object" || def === null) continue;
    const harness = def.harness as Harness;
    if (!HARNESSES.includes(harness)) continue;
    roles[name] = {
      harness,
      model: typeof def.model === "string" && def.model ? def.model : undefined,
      provider: typeof def.provider === "string" && def.provider ? def.provider : undefined,
      preamble: typeof def.preamble === "string" && def.preamble ? def.preamble : undefined,
      description:
        typeof def.description === "string" && def.description ? def.description : undefined,
    };
  }
  return roles;
}
