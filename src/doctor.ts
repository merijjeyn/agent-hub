import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentManager } from "./manager.js";
import { loadTypes } from "./agent-types.js";

interface DoctorResult {
  type: string;
  model: string;
  ok: boolean;
  spawnMs?: number;
  resumeMs?: number;
  error?: string;
}

async function checkType(manager: AgentManager, type: string, model: string): Promise<DoctorResult> {
  try {
    const t0 = Date.now();
    const spawned = await manager.spawn({
      type,
      prompt: "Reply with exactly: HUB_OK — do not use any tools.",
      timeout_minutes: 5,
    });
    let meta = await manager.waitFor(spawned.id);
    const spawnMs = Date.now() - t0;
    if (meta.state !== "done" || !meta.lastMessage?.includes("HUB_OK")) {
      return {
        type,
        model,
        ok: false,
        spawnMs,
        error: meta.error ?? `state=${meta.state}, last message: ${meta.lastMessage ?? "(none)"}`,
      };
    }
    const t1 = Date.now();
    await manager.send(meta.id, "Now reply with exactly: HUB_OK2 — no tools.");
    meta = await manager.waitFor(meta.id);
    const resumeMs = Date.now() - t1;
    if (meta.state !== "done" || !meta.lastMessage?.includes("HUB_OK2")) {
      return {
        type,
        model,
        ok: false,
        spawnMs,
        resumeMs,
        error: `resume failed: ${meta.error ?? meta.lastMessage ?? `state=${meta.state}`}`,
      };
    }
    return { type, model, ok: true, spawnMs, resumeMs };
  } catch (e: any) {
    return { type, model, ok: false, error: String(e?.message ?? e) };
  }
}

export async function doctor(only?: string[]): Promise<void> {
  const types = loadTypes();
  const targets = Object.keys(types).filter((t) => !only?.length || only.includes(t));
  const unknown = (only ?? []).filter((t) => !types[t]);
  if (unknown.length) {
    console.error(`unknown type(s): ${unknown.join(", ")}. Known: ${Object.keys(types).join(", ")}`);
    process.exitCode = 1;
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "agent-hub-doctor-"));
  process.env.AGENT_HUB_MAX_CONCURRENT ||= String(targets.length);
  const manager = new AgentManager(root);
  console.log(`agent-hub doctor — scratch dir: ${root}`);
  console.log(`checking: ${targets.join(", ")} (spawn + follow-up turn each)\n`);

  const results = await Promise.all(targets.map((t) => checkType(manager, t, `${types[t].harness}/${types[t].model}${types[t].defaultEffort ? ` @${types[t].defaultEffort}` : ""}`)));

  let allOk = true;
  for (const r of results) {
    const status = r.ok ? "PASS" : "FAIL";
    const timing = r.ok
      ? ` spawn ${((r.spawnMs ?? 0) / 1000).toFixed(1)}s, resume ${((r.resumeMs ?? 0) / 1000).toFixed(1)}s`
      : "";
    console.log(`  ${status}  ${r.type.padEnd(7)} ${r.model.padEnd(36)}${timing}`);
    if (!r.ok) {
      allOk = false;
      console.log(`        ${r.error}`);
    }
  }
  console.log(
    allOk
      ? "\nAll types healthy."
      : "\nSome types failed — transcripts in the scratch dir above have details."
  );
  process.exitCode = allOk ? 0 : 1;
}
