import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentManager } from "./manager.js";
import type { Harness } from "./types.js";
import { HARNESSES } from "./types.js";

// Known-good cheap configurations per harness, verified against this machine.
const DOCTOR_CONFIG: Record<Harness, { model?: string; provider?: string }> = {
  claude: { model: "haiku" },
  codex: { model: "gpt-5.6-luna" },
  opencode: {}, // user's default model
  pi: { provider: "openai-codex", model: "gpt-5.6-luna" },
};

interface DoctorResult {
  harness: Harness;
  ok: boolean;
  spawnMs?: number;
  resumeMs?: number;
  sessionRef?: string;
  error?: string;
}

async function checkHarness(manager: AgentManager, harness: Harness): Promise<DoctorResult> {
  const cfg = DOCTOR_CONFIG[harness];
  try {
    const t0 = Date.now();
    const spawned = await manager.spawn({
      harness,
      ...cfg,
      prompt: "Reply with exactly: HUB_OK — do not use any tools.",
      wait: true,
      timeout_minutes: 5,
    });
    let meta = await manager.waitFor(spawned.id);
    const spawnMs = Date.now() - t0;
    if (meta.state !== "done" || !meta.lastMessage?.includes("HUB_OK")) {
      return {
        harness,
        ok: false,
        spawnMs,
        sessionRef: meta.sessionRef,
        error: meta.error ?? `state=${meta.state}, last message: ${meta.lastMessage ?? "(none)"}`,
      };
    }
    const t1 = Date.now();
    await manager.send(meta.id, "Now reply with exactly: HUB_OK2 — no tools.", true);
    meta = await manager.waitFor(meta.id);
    const resumeMs = Date.now() - t1;
    if (meta.state !== "done" || !meta.lastMessage?.includes("HUB_OK2")) {
      return {
        harness,
        ok: false,
        spawnMs,
        resumeMs,
        sessionRef: meta.sessionRef,
        error: `resume failed: ${meta.error ?? meta.lastMessage ?? `state=${meta.state}`}`,
      };
    }
    return { harness, ok: true, spawnMs, resumeMs, sessionRef: meta.sessionRef };
  } catch (e: any) {
    return { harness, ok: false, error: String(e?.message ?? e) };
  }
}

export async function doctor(only?: string[]): Promise<void> {
  const targets = HARNESSES.filter((h) => !only?.length || only.includes(h));
  const root = mkdtempSync(join(tmpdir(), "agent-hub-doctor-"));
  const manager = new AgentManager(root);
  console.log(`agent-hub doctor — scratch dir: ${root}`);
  console.log(`checking: ${targets.join(", ")} (spawn + follow-up turn each)\n`);

  const results = await Promise.all(targets.map((h) => checkHarness(manager, h)));

  let allOk = true;
  for (const r of results) {
    const status = r.ok ? "PASS" : "FAIL";
    const timing = r.ok ? ` spawn ${((r.spawnMs ?? 0) / 1000).toFixed(1)}s, resume ${((r.resumeMs ?? 0) / 1000).toFixed(1)}s` : "";
    console.log(`  ${status}  ${r.harness.padEnd(8)}${timing}`);
    if (!r.ok) {
      allOk = false;
      console.log(`        ${r.error}`);
    }
  }
  console.log(
    allOk
      ? "\nAll harnesses healthy."
      : "\nSome harnesses failed — transcripts in the scratch dir above have details."
  );
  process.exitCode = allOk ? 0 : 1;
}
