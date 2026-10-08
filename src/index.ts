#!/usr/bin/env node
import { serve } from "./server.js";
import { doctor } from "./doctor.js";
import { install, uninstall } from "./install.js";

const cmd = process.argv[2] ?? "serve";

switch (cmd) {
  case "serve":
    await serve();
    break;
  case "doctor":
    await doctor(process.argv.slice(3));
    break;
  case "install":
    install();
    break;
  case "uninstall":
    uninstall();
    break;
  default:
    console.log(`agent-hub — personal cross-harness agent orchestration layer

Usage:
  agent-hub serve               Run the MCP stdio server (what harnesses invoke)
  agent-hub doctor [type...]    Smoke-test spawn + follow-up on each agent type
                                (fable, opus, astra, sol, kimi, glm, muse)
  agent-hub install             Register in claude/codex/opencode global config
                                and add usage nudges to their instructions files
  agent-hub uninstall           Undo install`);
    if (cmd !== "help" && cmd !== "--help" && cmd !== "-h") process.exitCode = 1;
}
