import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TYPES_PATH } from "./agent-types.js";

const NUDGE_START = "<!-- agent-hub:start -->";
const NUDGE_END = "<!-- agent-hub:end -->";

/** Per-call MCP timeout we ask Codex/OpenCode masters to allow, so wait_for_agents can block. */
const TOOL_TIMEOUT_SEC = 3600;

const NUDGE = `${NUDGE_START}
## Agent Hub — child agents on other models

The \`agent-hub\` MCP server lets you hand a self-contained task to a CHILD coding
agent on another model and keep working. spawn_agent({type, prompt}) — types:
fable / opus (Claude Code, Fable / Opus 5.5), astra / sol (Codex, GPT-6.3 / GPT-6.2),
kimi / glm / muse (OpenCode), neon / carbon / hydrogen (Antigravity, Gemini 4);
optional effort sets thinking effort (default xhigh where the type has it).
Then wait_for_agents to collect results
(on Claude Code the call is auto-backgrounded and the result arrives as a task
notification).

Good uses: a parallel implementation slice, a review or second opinion from a
different model family, a long mechanical job. Don't delegate what you can
finish faster yourself. Children start with no context (write the prompt like a
ticket: goal, files, constraints, done-when), run auto-approved in this
workspace, and their edits land in your working tree. Never ask a child to
spawn agents.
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

// ---- codex ------------------------------------------------------------------

function codexConfigPath(): string {
  return join(homedir(), ".codex", "config.toml");
}

/**
 * `codex mcp add` writes the server block but not a per-call timeout (default
 * 60s, far too short for wait_for_agents). Patch the block textually so the
 * rest of the user's config is untouched, and drop stale per-tool approval
 * blocks left over from older hub versions.
 */
function patchCodexConfig(): string {
  const p = codexConfigPath();
  if (!existsSync(p)) return "config.toml not found";
  let text = readFileSync(p, "utf8");
  // Remove [mcp_servers.agent-hub.tools.*] blocks (each ends at the next header).
  text = text.replace(/\n?\[mcp_servers\.agent-hub\.tools\.[^\]]+\]\n(?:(?!\[)[^\n]*\n?)*/g, "\n");
  const header = "[mcp_servers.agent-hub]";
  const start = text.indexOf(header);
  if (start === -1) return "server block not found";
  const bodyStart = start + header.length;
  const nextHeader = text.slice(bodyStart).search(/\n\[/);
  const bodyEnd = nextHeader === -1 ? text.length : bodyStart + nextHeader;
  let body = text.slice(bodyStart, bodyEnd);
  if (/^\s*tool_timeout_sec\s*=/m.test(body)) {
    body = body.replace(/^(\s*tool_timeout_sec\s*=\s*)[^\n]*/m, `$1${TOOL_TIMEOUT_SEC}`);
  } else {
    body = body.trimEnd() + `\ntool_timeout_sec = ${TOOL_TIMEOUT_SEC}\n`;
  }
  text = text.slice(0, bodyStart) + body + text.slice(bodyEnd);
  writeFileSync(p, text.replace(/\n{3,}/g, "\n\n"));
  return `tool_timeout_sec = ${TOOL_TIMEOUT_SEC}`;
}

// ---- opencode ---------------------------------------------------------------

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
  // OpenCode's default MCP request timeout is 5 seconds; raise it so blocking
  // hub calls (wait:true, wait_for_agents) survive.
  cfg.mcp["agent-hub"] = {
    type: "local",
    command: [node, entry, "serve"],
    enabled: true,
    timeout: TOOL_TIMEOUT_SEC * 1000,
  };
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

// ---- entry points -----------------------------------------------------------

const NUDGE_FILES = () => [
  join(homedir(), ".claude", "CLAUDE.md"),
  join(homedir(), ".codex", "AGENTS.md"),
  join(homedir(), ".config", "opencode", "AGENTS.md"),
];

export function install(): void {
  const node = process.execPath;
  const entry = entryPath();
  console.log(`agent-hub install\n  server command: ${node} ${entry} serve\n`);

  // Claude Code (user scope → all projects/workspaces). Long hub calls are
  // auto-backgrounded by Claude Code itself (>= 2.1.212); nothing to configure.
  run("claude", ["mcp", "remove", "-s", "user", "agent-hub"]);
  const claude = run("claude", ["mcp", "add", "-s", "user", "agent-hub", "--", node, entry, "serve"]);
  console.log(`  claude   ${claude.ok ? "registered (user scope)" : "FAILED: " + claude.out}`);

  // Codex (global config.toml).
  run("codex", ["mcp", "remove", "agent-hub"]);
  const codex = run("codex", ["mcp", "add", "agent-hub", "--", node, entry, "serve"]);
  console.log(`  codex    ${codex.ok ? `registered (~/.codex/config.toml, ${patchCodexConfig()})` : "FAILED: " + codex.out}`);

  // OpenCode (global opencode.json).
  try {
    const p = installOpencode(node, entry);
    console.log(`  opencode registered (${p}, timeout ${TOOL_TIMEOUT_SEC}s)`);
  } catch (e: any) {
    console.log(`  opencode FAILED: ${String(e?.message ?? e)}`);
  }

  for (const f of NUDGE_FILES()) console.log(`  nudge    ${upsertNudge(f)}`);

  console.log(`\n  types    built in (fable, opus, astra, sol, kimi, glm, muse, neon, carbon, hydrogen); override ids in ${TYPES_PATH}`);
  console.log(`\nDone. New harness sessions pick this up automatically (restart any open ones).
Verify with: node ${entry} doctor`);
}

export function uninstall(): void {
  const claude = run("claude", ["mcp", "remove", "-s", "user", "agent-hub"]);
  console.log(`  claude   ${claude.ok ? "removed" : claude.out}`);
  const codex = run("codex", ["mcp", "remove", "agent-hub"]);
  console.log(`  codex    ${codex.ok ? "removed" : codex.out}`);
  console.log(`  opencode ${uninstallOpencode() ? "removed" : "no entry found"}`);
  for (const f of NUDGE_FILES()) {
    if (removeNudge(f)) console.log(`  nudge    removed from ${f}`);
  }
}
