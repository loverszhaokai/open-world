// PEN-2334 (PEN-227 §2.2 plan B): on issue create, append the default acceptance checklist
// to the description. Source of truth = issue documents `checklist-*` on PEN-227; the
// first fenced `markdown` block of the matching document is the text to attach.
// Pure helpers + one DB read. Never throws into issue creation (callers treat null as "skip").
import { and, eq } from "drizzle-orm";
import { documents, issueDocuments, issues } from "@paperclipai/db";
import type { Db } from "@paperclipai/db";

export type ChecklistKind = "campaign-review" | "release-monitoring" | "amplitude-dashboard";

export const CHECKLIST_SOURCE_IDENTIFIER = "PEN-227";
export const CHECKLIST_KILL_SWITCH_ENV = "PAPERCLIP_ISSUE_CHECKLIST_AUTOATTACH";

const MANUAL_ALIASES: Record<string, ChecklistKind> = {
  campaign: "campaign-review",
  "campaign-review": "campaign-review",
  release: "release-monitoring",
  "release-monitoring": "release-monitoring",
  amplitude: "amplitude-dashboard",
  "amplitude-dashboard": "amplitude-dashboard",
};

const MANUAL_RE = /(?:^|\s)\/checklist\s+([a-z-]+)/i;
const RELEASE_EXCLUDE_RE = /发布车|门禁|worktree|OpenWorld|【上线】/i;

export function checklistMarker(kind: ChecklistKind): string {
  return `<!-- checklist:${kind} v1 -->`;
}

export function isChecklistAutoAttachEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[CHECKLIST_KILL_SWITCH_ENV]?.trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off");
}

/** `/checklist <kind>` in the text forces a kind; unknown kinds are ignored. */
export function parseManualChecklist(text: string | null | undefined): ChecklistKind | null {
  const m = text ? MANUAL_RE.exec(text) : null;
  return m ? (MANUAL_ALIASES[m[1]!.toLowerCase()] ?? null) : null;
}

/**
 * PEN-227 §2.3 rules, title only (same basis as the back-test and the attach-rate script).
 * At most one kind; Amplitude wins over campaign because it is more specific.
 */
export function classifyChecklistKind(title: string): ChecklistKind | null {
  if (/amplitude/i.test(title) && /dashboard|看板|chart/i.test(title)) return "amplitude-dashboard";
  if (/push|npp|sender/i.test(title) && /上线|发版|监控|release/i.test(title) && !RELEASE_EXCLUDE_RE.test(title)) {
    return "release-monitoring";
  }
  if (/campaign|投放|adset|lookalike|\bLAL\d|CPA|买量|appia/i.test(title)) return "campaign-review";
  return null;
}

export function extractFirstMarkdownBlock(body: string): string | null {
  const m = /^```markdown[^\n]*\n([\s\S]*?)\n```[ \t]*$/m.exec(body);
  const block = m?.[1]?.trim();
  return block ? block : null;
}

export function appendChecklist(description: string | null | undefined, kind: ChecklistKind, block: string): string | null {
  const marker = checklistMarker(kind);
  if (description?.includes(marker)) return null; // idempotent
  const base = (description ?? "").trimEnd();
  return `${base}${base ? "\n\n" : ""}${marker}\n${block}\n`;
}

export async function loadChecklistBlock(db: Db, companyId: string, kind: ChecklistKind): Promise<string | null> {
  const rows = await db
    .select({ body: documents.latestBody })
    .from(issueDocuments)
    .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
    .innerJoin(issues, eq(issueDocuments.issueId, issues.id))
    .where(and(
      eq(issues.companyId, companyId),
      eq(issues.identifier, CHECKLIST_SOURCE_IDENTIFIER),
      eq(issueDocuments.key, `checklist-${kind}`),
    ))
    .limit(1);
  return rows[0]?.body ? extractFirstMarkdownBlock(rows[0].body) : null;
}

export type ChecklistAttachment = { kind: ChecklistKind; trigger: "rule" | "manual"; description: string };

/** Returns the new description + what was attached, or null when nothing should change. */
export async function resolveChecklistAttachment(
  db: Db,
  companyId: string,
  input: { title: string; description?: string | null },
): Promise<ChecklistAttachment | null> {
  if (!isChecklistAutoAttachEnabled()) return null;
  try {
    const manual = parseManualChecklist(input.description);
    const kind = manual ?? classifyChecklistKind(input.title);
    if (!kind) return null;
    const block = await loadChecklistBlock(db, companyId, kind);
    if (!block) return null;
    const description = appendChecklist(input.description, kind, block);
    return description === null ? null : { kind, trigger: manual ? "manual" : "rule", description };
  } catch {
    return null; // best effort: a checklist problem must never fail issue creation
  }
}
