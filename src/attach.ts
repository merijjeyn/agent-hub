import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { workingTreeDiff } from "./git.js";
import type { AttachRequest } from "./types.js";

const MAX_FILE_BYTES = 80_000;
const MAX_DIFF_BYTES = 200_000;
const MAX_TOTAL_BYTES = 300_000;

function cap(text: string, max: number, what: string): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + `\n… [${what} truncated: ${text.length - max} more chars]`;
}

/**
 * Render the attachments the master asked for as a markdown section that is
 * appended to the child's prompt. Returns "" when nothing was attached.
 */
export function buildAttachment(cwd: string, attach: AttachRequest | undefined): string {
  if (!attach) return "";
  const sections: string[] = [];

  if (attach.diff) {
    const diff = workingTreeDiff(cwd);
    if (diff === undefined) {
      sections.push("### Working tree diff\n(not a git repository — no diff available)");
    } else if (!diff.trim()) {
      sections.push("### Working tree diff\n(working tree is clean — no uncommitted changes)");
    } else {
      sections.push(`### Working tree diff vs HEAD (uncommitted changes, untracked files included)\n\`\`\`diff\n${cap(diff, MAX_DIFF_BYTES, "diff")}\n\`\`\``);
    }
  }

  for (const f of attach.files ?? []) {
    const abs = isAbsolute(f) ? f : resolve(cwd, f);
    const label = relative(cwd, abs) || f;
    if (!existsSync(abs)) {
      sections.push(`### File: ${label}\n(not found)`);
      continue;
    }
    try {
      const size = statSync(abs).size;
      const content = readFileSync(abs, "utf8");
      sections.push(
        `### File: ${label} (${size} bytes)\n\`\`\`\n${cap(content, MAX_FILE_BYTES, "file")}\n\`\`\``
      );
    } catch (e) {
      sections.push(`### File: ${label}\n(unreadable: ${String((e as Error).message)})`);
    }
  }

  if (sections.length === 0) return "";
  const body = sections.join("\n\n");
  return `\n\n---\n## Attached context (inlined by the hub at the master's request)\n\n${cap(body, MAX_TOTAL_BYTES, "attachments")}`;
}
