import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_ROLES_TOML, ROLES_PATH } from "./roles.js";

const NUDGE_START = "<!-- agent-hub:start -->";
const NUDGE_END = "<!-- agent-hub:end -->";

const NUDGE = `${NUDGE_START}
## Agent Hub — cross-harness delegation

You have MCP tools from \`agent-hub\` for spawning and conversing with CHILD
coding agents on other harnesses/models (claude, codex → GPT-5.6, opencode →
Kimi K3, pi). Prefer delegating when a different model fits the subtask
(design vs implementation vs review), when you want a second opinion from
another model family, or to run work in parallel.

Quick start: hub_guide() for patterns → list_roles() → spawn_agent({role:"implementer", prompt:"…"})
→ poll agent_status → get_result → iterate with send_to_agent. Children run
fully autonomously in the current workspace and their edits land in the
working tree. Do not tell children to spawn agents (nesting is capped at 1).
${NUDGE_END}`;

function entryPath(): string {
  // dist/install.js → dist/index.js
  return join(dirname(fileURLToPath(import.meta.url)), "index.js");
}

function upsertNudge(file: string): string {
  mkdirSync(dirname(file), { recursive: true });
  let content = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (content.includes(NUDGE_START)) {
    const start = content.indexOf(NUDGE_START);
    const end = content.indexOf(NUDGE_END) + NUDGE_END.length;
    content = content.slice(0, start) + NUDGE + content.slice(end);
  } else {
    content = content.trimEnd() + (content.trim() ? "\n\n" : "") + NUDGE + "\n";
  }
  writeFileSync(file, content);
  return file;
}

function removeNudge(file: string): boolean {
  if (!existsSync(file)) return false;
  const content = readFileSync(file, "utf8");
  if (!content.includes(NUDGE_START)) return false;
  const start = content.indexOf(NUDGE_START);
  const end = content.indexOf(NUDGE_END) + NUDGE_END.length;
  writeFileSync(file, (content.slice(0, start) + content.slice(end)).replace(/\n{3,}/g, "\n\n"));
  return true;
}

function run(cmd: string, args: string[]): { ok: boolean; out: string } {
  try {
    const out = execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, out: out.trim() };
  } catch (e: any) {
    return { ok: false, out: String(e?.stderr ?? e?.message ?? e).trim() };
  }
}

function opencodeConfigPath(): string {
  return join(homedir(), ".config", "opencode", "opencode.json");
}

function installOpencode(node: string, entry: string): string {
  const p = opencodeConfigPath();
  mkdirSync(dirname(p), { recursive: true });
  let cfg: any = {};
  if (existsSync(p)) {
    copyFileSync(p, p + ".agent-hub.bak");
    cfg = JSON.parse(readFileSync(p, "utf8"));
  }
  cfg.mcp = cfg.mcp ?? {};
  cfg.mcp["agent-hub"] = { type: "local", command: [node, entry, "serve"], enabled: true };
  writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
  return p;
}

function uninstallOpencode(): boolean {
  const p = opencodeConfigPath();
  if (!existsSync(p)) return false;
  const cfg = JSON.parse(readFileSync(p, "utf8"));
  if (!cfg.mcp?.["agent-hub"]) return false;
  delete cfg.mcp["agent-hub"];
  writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
  return true;
}

export function install(): void {
  const node = process.execPath;
  const entry = entryPath();
  console.log(`agent-hub install\n  server command: ${node} ${entry} serve\n`);

  // Roles file (only if missing — never clobber user edits).
  if (!existsSync(ROLES_PATH)) {
    mkdirSync(dirname(ROLES_PATH), { recursive: true });
    writeFileSync(ROLES_PATH, DEFAULT_ROLES_TOML);
    console.log(`  roles    wrote defaults to ${ROLES_PATH}`);
  } else {
    console.log(`  roles    kept existing ${ROLES_PATH}`);
  }

  // Claude Code (user scope → all projects/workspaces).
  run("claude", ["mcp", "remove", "-s", "user", "agent-hub"]);
  const claude = run("claude", ["mcp", "add", "-s", "user", "agent-hub", "--", node, entry, "serve"]);
  console.log(`  claude   ${claude.ok ? "registered (user scope)" : "FAILED: " + claude.out}`);

  // Codex (global config.toml).
  run("codex", ["mcp", "remove", "agent-hub"]);
  const codex = run("codex", ["mcp", "add", "agent-hub", "--", node, entry, "serve"]);
  console.log(`  codex    ${codex.ok ? "registered (~/.codex/config.toml)" : "FAILED: " + codex.out}`);

  // OpenCode (global opencode.json).
  try {
    const p = installOpencode(node, entry);
    console.log(`  opencode registered (${p})`);
  } catch (e: any) {
    console.log(`  opencode FAILED: ${String(e?.message ?? e)}`);
  }

  // Nudge blocks in each harness's global instructions.
  for (const f of [
    join(homedir(), ".claude", "CLAUDE.md"),
    join(homedir(), ".codex", "AGENTS.md"),
    join(homedir(), ".config", "opencode", "AGENTS.md"),
  ]) {
    console.log(`  nudge    ${upsertNudge(f)}`);
  }

  console.log(`\nDone. New harness sessions pick this up automatically (restart any open ones).
Verify with: agent-hub doctor   (or: node ${entry} doctor)`);
}

export function uninstall(): void {
  const claude = run("claude", ["mcp", "remove", "-s", "user", "agent-hub"]);
  console.log(`  claude   ${claude.ok ? "removed" : claude.out}`);
  const codex = run("codex", ["mcp", "remove", "agent-hub"]);
  console.log(`  codex    ${codex.ok ? "removed" : codex.out}`);
  console.log(`  opencode ${uninstallOpencode() ? "removed" : "no entry found"}`);
  for (const f of [
    join(homedir(), ".claude", "CLAUDE.md"),
    join(homedir(), ".codex", "AGENTS.md"),
    join(homedir(), ".config", "opencode", "AGENTS.md"),
  ]) {
    if (removeNudge(f)) console.log(`  nudge    removed from ${f}`);
  }
  console.log(`Roles file left in place: ${ROLES_PATH}`);
}
