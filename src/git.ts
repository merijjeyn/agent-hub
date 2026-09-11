import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Changes, FileChange } from "./types.js";

const MAX_STAT_LINES = 60;

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  return execFileSync("git", args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  }).trimEnd();
}

export function isGitRepo(cwd: string): boolean {
  try {
    return git(cwd, ["rev-parse", "--is-inside-work-tree"]) === "true";
  } catch {
    return false;
  }
}

function hasHead(cwd: string): boolean {
  try {
    git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Hash the current working tree (tracked + untracked, honoring .gitignore)
 * into a tree object without touching the real index or working tree. Two
 * snapshots can then be diffed to see exactly what a child changed, even in
 * a shared workspace that already had uncommitted edits before it started.
 */
export function snapshotTree(cwd: string): string | undefined {
  if (!isGitRepo(cwd)) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-index-"));
  const env = { GIT_INDEX_FILE: join(dir, "index") };
  try {
    if (hasHead(cwd)) git(cwd, ["read-tree", "HEAD"], env);
    // The hub's own bookkeeping (.context/agents/…) must never count as a
    // child's change, whether or not the workspace gitignores it.
    git(cwd, ["add", "-A", "--", ".", ":(exclude).context"], env);
    return git(cwd, ["write-tree"], env);
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseNameStatus(out: string): FileChange[] {
  const files: FileChange[] = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const status = parts[0].charAt(0);
    // Renames/copies list old and new path; report the new one.
    const path = parts[parts.length - 1];
    files.push({ status, path });
  }
  return files;
}

/** Diff two tree objects produced by snapshotTree. */
export function diffTrees(cwd: string, base: string, head: string): Changes {
  if (base === head) return { files: [], stat: "" };
  try {
    const files = parseNameStatus(git(cwd, ["diff-tree", "-r", "-M", "--name-status", base, head]));
    let stat = git(cwd, ["diff-tree", "-r", "-M", "--stat=100", base, head]);
    const lines = stat.split("\n");
    if (lines.length > MAX_STAT_LINES) {
      stat = [...lines.slice(0, MAX_STAT_LINES - 1), `… ${lines.length - MAX_STAT_LINES} more files`, lines[lines.length - 1]].join("\n");
    }
    return { files, stat };
  } catch {
    return { files: [], stat: "" };
  }
}

/** Changes in cwd since a snapshot taken earlier with snapshotTree. */
export function changesSince(cwd: string, base: string | undefined): Changes | undefined {
  if (!base) return undefined;
  const head = snapshotTree(cwd);
  if (!head) return undefined;
  return diffTrees(cwd, base, head);
}

/** Unified diff of the working tree (including untracked files) against HEAD. */
export function workingTreeDiff(cwd: string): string | undefined {
  const tree = snapshotTree(cwd);
  if (!tree) return undefined;
  try {
    if (!hasHead(cwd)) {
      // No commits yet: everything is new; diff against the empty tree.
      const empty = git(cwd, ["hash-object", "-t", "tree", "/dev/null"]);
      return git(cwd, ["diff-tree", "-r", "-p", "-M", empty, tree]);
    }
    return git(cwd, ["diff-tree", "-r", "-p", "-M", "HEAD", tree]);
  } catch {
    return undefined;
  }
}
