#!/usr/bin/env node
// End-to-end smoke test for agent-hub: drives the MCP server over stdio the
// same way a master harness would. Needs pi installed with openai-codex auth
// (cheapest/fastest child). Usage: node scripts/smoke.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, "dist", "index.js");
let failures = 0;

function check(name, cond, detail = "") {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !detail ? "" : ` — ${detail}`}`);
  if (!cond) failures++;
}

function parse(res) {
  return JSON.parse(res.content[0].text);
}

async function connect(cwd, extraEnv = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, "serve"],
    cwd,
    env: { ...process.env, ...extraEnv },
    stderr: "ignore",
  });
  const client = new Client({ name: "smoke", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

// --- setup: scratch git workspace -------------------------------------------
const ws = mkdtempSync(join(tmpdir(), "hub-smoke-"));
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: ws });
execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: ws });
console.log(`workspace: ${ws}\n`);

// --- master mode -------------------------------------------------------------
console.log("master mode:");
const master = await connect(ws);
const tools = (await master.listTools()).tools.map((t) => t.name).sort();
check(
  "exposes all orchestration tools",
  ["agent_status", "get_result", "hub_guide", "kill_agent", "list_roles", "send_to_agent", "spawn_agent"].every(
    (t) => tools.includes(t)
  ),
  `got: ${tools.join(", ")}`
);

const roles = parse(await master.callTool({ name: "list_roles", arguments: {} }));
check("list_roles returns roles + hint", Boolean(roles.roles?.implementer && roles.hint));

const spawned = parse(
  await master.callTool({
    name: "spawn_agent",
    arguments: {
      harness: "pi",
      provider: "openai-codex",
      model: "gpt-5.6-luna",
      prompt: "Reply with exactly: HUB_OK — do not use any tools.",
      wait: true,
    },
  })
);
check("spawn_agent(pi, wait) completes", spawned.state === "done", JSON.stringify(spawned));
check("child replied HUB_OK", (spawned.last_message ?? "").includes("HUB_OK"), spawned.last_message);
check("result includes hint", typeof spawned.hint === "string" && spawned.hint.length > 0);

const followup = parse(
  await master.callTool({
    name: "send_to_agent",
    arguments: {
      agent_id: spawned.agent_id,
      message: "Now reply with exactly: HUB_OK2 — no tools.",
      wait: true,
    },
  })
);
check("send_to_agent resumes session", (followup.last_message ?? "").includes("HUB_OK2"), JSON.stringify(followup));
check("turn counter incremented", followup.turns === 2, `turns=${followup.turns}`);

const wt = parse(
  await master.callTool({
    name: "spawn_agent",
    arguments: {
      harness: "pi",
      provider: "openai-codex",
      model: "gpt-5.6-luna",
      prompt: "Using your bash or write tool, create a file named hello.txt containing exactly HELLO in the current directory, then reply DONE.",
      isolation: "worktree",
      wait: true,
    },
  })
);
const helloPath = wt.worktree ? join(wt.worktree.path, "hello.txt") : "";
check("worktree spawn completes", wt.state === "done", JSON.stringify(wt));
check(
  "child edited file inside its worktree",
  Boolean(helloPath && existsSync(helloPath) && readFileSync(helloPath, "utf8").includes("HELLO")),
  helloPath
);
check("workspace root untouched", !existsSync(join(ws, "hello.txt")));

const status = parse(await master.callTool({ name: "agent_status", arguments: {} }));
check("agent_status lists both children", status.agents?.length === 2, JSON.stringify(status.agents));

const transcript = join(ws, ".context", "agents", spawned.agent_id, "transcript.jsonl");
check("transcript persisted under .context", existsSync(transcript), transcript);

await master.close();

// --- child mode (depth cap) --------------------------------------------------
console.log("\nchild mode (AGENT_HUB_CHILD=1):");
const child = await connect(ws, { AGENT_HUB_CHILD: "1" });
const childTools = (await child.listTools()).tools.map((t) => t.name);
check("spawn tools absent", !childTools.includes("spawn_agent"), `got: ${childTools.join(", ")}`);
check("only hub_info exposed", childTools.length === 1 && childTools[0] === "hub_info", childTools.join(","));
await child.close();

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
