#!/usr/bin/env node
// End-to-end smoke test for agent-hub: drives the MCP server over stdio the
// same way a master harness would. Uses the cheapest type (glm via OpenCode
// Zen) for real child runs. Usage: node scripts/smoke.mjs [type]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, "dist", "index.js");
const TYPE = process.argv[2] ?? "glm";
const { loadTypes } = await import(join(root, "dist", "agent-types.js"));
const TYPE_DEF = loadTypes()[TYPE];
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
writeFileSync(join(ws, "README.md"), "# smoke\n");
execFileSync("git", ["add", "-A"], { cwd: ws });
execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: ws });
writeFileSync(join(ws, "notes.txt"), "uncommitted note\n"); // for attach.diff
console.log(`workspace: ${ws}\ntype: ${TYPE}\n`);

// --- master mode -------------------------------------------------------------
console.log("master mode:");
const master = await connect(ws);
const tools = (await master.listTools()).tools.map((t) => t.name).sort();
check(
  "exposes exactly the orchestration tools",
  JSON.stringify(tools) ===
    JSON.stringify(["agent_log", "agent_status", "get_result", "kill_agent", "send_to_agent", "spawn_agent", "wait_for_agents"]),
  `got: ${tools.join(", ")}`
);
const spawnTool = (await master.listTools()).tools.find((t) => t.name === "spawn_agent");
check("spawn_agent description lists types", /fable.*opus.*astra.*sol.*kimi.*glm.*muse/s.test(spawnTool.description));

check("spawn_agent description lists efforts and defaults", /fable = claude\/fable:.*Efforts: low, medium, high, xhigh, max \(default xhigh\)/.test(spawnTool.description), spawnTool.description.split("\n").find((l) => l.startsWith("fable")));

// effort validation: rejected before anything is launched
const rejected = await master.callTool({ name: "spawn_agent", arguments: { type: "glm", prompt: "unused", effort: "xhigh" } });
const rejectedBody = parse(rejected);
check("effort a type lacks is rejected", rejected.isError === true && /not available for type "glm"/.test(rejectedBody.error), JSON.stringify(rejectedBody));
check("rejection lists the valid efforts", /Valid efforts for glm: low, high, max/.test(rejectedBody.hint ?? ""), JSON.stringify(rejectedBody));
const bogus = await master.callTool({ name: "spawn_agent", arguments: { type: "fable", prompt: "unused", effort: "bogus" } });
check("unknown effort is rejected", bogus.isError === true && /Valid efforts for fable: low, medium, high, xhigh, max/.test(parse(bogus).hint ?? ""), JSON.stringify(parse(bogus)));
const afterRejects = parse(await master.callTool({ name: "agent_status", arguments: {} }));
check("rejected spawns leave no agents behind", (afterRejects.agents ?? []).length === 0, JSON.stringify(afterRejects));

// spawn + wait (attach.diff exercised; explicit effort = the type's lowest)
const EXPLICIT_EFFORT = TYPE_DEF.efforts[0];
const spawned = parse(
  await master.callTool({
    name: "spawn_agent",
    arguments: {
      type: TYPE,
      prompt: "Reply with exactly: HUB_OK — do not use any tools.",
      attach: { diff: true, files: ["README.md"] },
      ...(EXPLICIT_EFFORT ? { effort: EXPLICIT_EFFORT } : {}),
      wait: true,
    },
  })
);
check("spawn_agent(wait) completes", spawned.state === "done", JSON.stringify(spawned));
check("child replied HUB_OK", (spawned.last_message ?? "").includes("HUB_OK"), spawned.last_message);
check("no file changes reported", spawned.changes === "no files changed in this turn", JSON.stringify(spawned.changes));
check("usage captured", spawned.usage_this_turn?.input_tokens > 0, JSON.stringify(spawned.usage_this_turn));
if (EXPLICIT_EFFORT) {
  check("explicit effort recorded", spawned.effort === EXPLICIT_EFFORT, `effort=${spawned.effort}`);
}

// follow-up
const followup = parse(
  await master.callTool({
    name: "send_to_agent",
    arguments: { agent_id: spawned.agent_id, message: "Now reply with exactly: HUB_OK2 — no tools.", wait: true },
  })
);
check("send_to_agent resumes session", (followup.last_message ?? "").includes("HUB_OK2"), JSON.stringify(followup));
check("turn counter incremented", followup.turns === 2, `turns=${followup.turns}`);
check("cumulative usage present", followup.usage_total?.input_tokens >= followup.usage_this_turn?.input_tokens);
if (EXPLICIT_EFFORT) {
  const turns = readFileSync(join(ws, ".context", "agents", spawned.agent_id, "transcript.jsonl"), "utf8")
    .split("\n").filter((l) => l.includes('"hub.turn"')).map((l) => JSON.parse(l).argv);
  const hasEffort = (argv) => argv.some((a, i) => (a === EXPLICIT_EFFORT && /^--(effort|variant)$/.test(argv[i - 1])) || a === `model_reasoning_effort="${EXPLICIT_EFFORT}"`);
  check("effort passed to the harness on both turns", turns.length === 2 && turns.every(hasEffort), JSON.stringify(turns).slice(0, 600));
}

// async spawn in a worktree + wait_for_agents + change tracking + log
const wt = parse(
  await master.callTool({
    name: "spawn_agent",
    arguments: {
      type: TYPE,
      prompt: "Using your bash or write tool, create a file named hello.txt containing exactly HELLO in the current directory, then reply DONE.",
      isolation: "worktree",
    },
  })
);
check("worktree spawn returns immediately", wt.state === "queued" || wt.state === "running", JSON.stringify(wt));
check("omitted effort uses the type default", wt.effort === TYPE_DEF.defaultEffort, `effort=${wt.effort}, default=${TYPE_DEF.defaultEffort}`);
const status = parse(await master.callTool({ name: "agent_status", arguments: { agent_id: wt.agent_id } }));
check("agent_status has progress fields", typeof status.elapsed_s === "number" && typeof status.activity_count === "number", JSON.stringify(status));

const waited = parse(await master.callTool({ name: "wait_for_agents", arguments: { agent_ids: [wt.agent_id], timeout_seconds: 300 } }));
const fin = waited.finished?.[0];
check("wait_for_agents returns the finished child", fin?.agent_id === wt.agent_id && fin.state === "done", JSON.stringify(waited).slice(0, 600));
const helloPath = fin?.worktree ? join(fin.worktree.path, "hello.txt") : "";
check(
  "child edited file inside its worktree",
  Boolean(helloPath && existsSync(helloPath) && readFileSync(helloPath, "utf8").includes("HELLO")),
  helloPath
);
check("workspace root untouched", !existsSync(join(ws, "hello.txt")));
check("changes list hello.txt as added", Array.isArray(fin?.changes?.files) && fin.changes.files.some((f) => /^A hello\.txt$/.test(f)), JSON.stringify(fin?.changes));

const log = parse(await master.callTool({ name: "agent_log", arguments: { agent_id: wt.agent_id } }));
check("agent_log has a tool entry", log.entries?.some((e) => /tool\]/.test(e)), JSON.stringify(log.entries));

const all = parse(await master.callTool({ name: "agent_status", arguments: {} }));
check("agent_status lists both children", all.agents?.length === 2, JSON.stringify(all.agents));

const none = parse(await master.callTool({ name: "wait_for_agents", arguments: { timeout_seconds: 5 } }));
check("wait_for_agents with nothing running returns immediately", none.finished?.length === 0 && none.timed_out === false, JSON.stringify(none));

const transcript = join(ws, ".context", "agents", spawned.agent_id, "transcript.jsonl");
check("transcript persisted under .context", existsSync(transcript), transcript);
check("activity log persisted", existsSync(join(ws, ".context", "agents", wt.agent_id, "activity.jsonl")));

await master.close();

// --- child mode (depth cap) --------------------------------------------------
console.log("\nchild mode (AGENT_HUB_CHILD=1):");
const child = await connect(ws, { AGENT_HUB_CHILD: "1" });
const childTools = (await child.listTools()).tools.map((t) => t.name);
check("spawn tools absent", !childTools.includes("spawn_agent"), `got: ${childTools.join(", ")}`);
check("only hub_info exposed", childTools.length === 1 && childTools[0] === "hub_info", childTools.join(","));
await child.close();

// --- orphan reconciliation ---------------------------------------------------
console.log("\norphan handling:");
const orphanDir = join(ws, ".context", "agents", "glm-dead00");
execFileSync("mkdir", ["-p", orphanDir]);
writeFileSync(
  join(orphanDir, "meta.json"),
  JSON.stringify({ id: "glm-dead00", type: "glm", harness: "opencode", model: "x", cwd: ws, workspace: ws, isolation: "shared", state: "running", pid: 999999, turns: 1, timeoutMinutes: 30, startedAt: new Date().toISOString(), activityCount: 0 })
);
const m2 = await connect(ws);
const orphan = parse(await m2.callTool({ name: "agent_status", arguments: { agent_id: "glm-dead00" } }));
check("dead 'running' agent from another session is marked failed", orphan.state === "failed" && /orphan/i.test(orphan.error ?? ""), JSON.stringify(orphan));
await m2.close();

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
