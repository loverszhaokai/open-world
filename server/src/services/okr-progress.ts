import { and, desc, eq, inArray, isNull, like, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, documents, goals, issueDocuments, issues } from "@paperclipai/db";
import type {
  OkrProgressAcquisitionBlock,
  OkrProgressGoal,
  OkrProgressObjective,
  OkrProgressPlatformBlock,
  OkrProgressReport,
  OkrProgressSource,
  OkrProgressTable,
} from "@paperclipai/shared";

// "OKR 进度" card (PEN-446). Read-only: it parses two documents other agents
// write every day and lists the O1/O2 goal tree. The header contracts below
// are agreed with the writers (PEN-449 for the iteration bot, PEN-445 for
// HoPG); a document that doesn't match is shown as a link, never an error.
export const OKR_PROGRESS_STALE_AFTER_HOURS = 36;

// O2: the newest done issue titled "OKR 仪表盘 YYYY-MM-DD", document `report`.
export const OKR_DASHBOARD_TITLE_PREFIX = "OKR 仪表盘 ";
export const OKR_DASHBOARD_DOCUMENT_KEY = "report";
const PLATFORM_MAIN_REQUIRED = ["#", "指标", "本期", "对比"];
// The target column is named after its date ("12-22 目标"), so match the suffix.
const PLATFORM_TARGET_SUFFIX = "目标";
const PLATFORM_AUX_REQUIRED = ["#", "指标", "本期"];

// O1: HoPG's fixed daily-reading issue, document `o1-daily`, first table.
export const O1_DAILY_ISSUE_IDENTIFIER = "PEN-445";
export const O1_DAILY_DOCUMENT_KEY = "o1-daily";
const ACQUISITION_REQUIRED = ["指标", "目标", "当前", "读数日期", "状态"];

const OBJECTIVE_KEYS = ["O1", "O2"] as const;
const HOUR_MS = 60 * 60 * 1000;

type SourceDocument = {
  issueId: string;
  identifier: string | null;
  issueTitle: string;
  documentKey: string;
  body: string | null;
  documentUpdatedAt: Date | null;
};

/** Markdown inline → plain text: links keep their label, emphasis/code marks go. */
export function plainMarkdownText(value: string): string {
  return value
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\\\|/g, "|")
    .trim();
}

function splitRow(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return inner.split(/(?<!\\)\|/).map(plainMarkdownText);
}

const SEPARATOR_ROW = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

export type MarkdownTableWithPosition = OkrProgressTable & { startLine: number };

/** Every pipe table in the document, in order. Rows are padded/cut to the header width. */
export function parseMarkdownTables(body: string): MarkdownTableWithPosition[] {
  const lines = body.split(/\r?\n/);
  const tables: MarkdownTableWithPosition[] = [];
  for (let i = 0; i + 1 < lines.length; i += 1) {
    if (!lines[i]!.trim().startsWith("|") || !SEPARATOR_ROW.test(lines[i + 1]!.trim())) continue;
    const headers = splitRow(lines[i]!);
    const rows: string[][] = [];
    let j = i + 2;
    for (; j < lines.length && lines[j]!.trim().startsWith("|"); j += 1) {
      const cells = splitRow(lines[j]!);
      rows.push(headers.map((_, index) => cells[index] ?? ""));
    }
    tables.push({ headers, rows, startLine: i });
    i = j - 1;
  }
  return tables;
}

function hasHeaders(table: OkrProgressTable, required: string[]): boolean {
  return required.every((name) => table.headers.includes(name));
}

function stripPosition({ headers, rows }: MarkdownTableWithPosition): OkrProgressTable {
  return { headers, rows };
}

/** First paragraph under a heading whose text includes `heading`. */
export function firstParagraphUnder(body: string, heading: string): string | null {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => /^#{1,6}\s/.test(line) && line.includes(heading));
  if (start < 0) return null;
  const paragraph: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") {
      if (paragraph.length > 0) break;
      continue;
    }
    if (/^#{1,6}\s/.test(line)) break;
    paragraph.push(line.trim());
  }
  return paragraph.length > 0 ? plainMarkdownText(paragraph.join(" ")) : null;
}

/** "窗口终点 **T = 2026-11-29 07:00 UTC**" → that instant. */
export function parseReportWindowEnd(body: string): Date | null {
  const match = body.match(/T\s*=\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})\s*(?:UTC|Z)/);
  if (!match) return null;
  const [, y, mo, d, h, mi] = match.map(Number);
  return new Date(Date.UTC(y!, mo! - 1, d!, h!, mi!));
}

/**
 * A reading-date cell ("2026-11-29", "2026-11-29 01:30", "11-29（近 7 天）").
 * A bare date counts as the end of that UTC day, so a reading isn't called
 * stale while its day is still the latest one. Year-less dates take the year
 * that keeps them on or before `now`.
 */
export function parseReadingDate(cell: string, now: Date): Date | null {
  const full = cell.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
  const short = full ? null : cell.match(/(?<!\d)(\d{1,2})[-/](\d{1,2})(?!\d)/);
  if (!full && !short) return null;
  const year = full ? Number(full[1]) : now.getUTCFullYear();
  const month = Number(full ? full[2] : short![1]);
  const day = Number(full ? full[3] : short![2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const at = (y: number) =>
    full?.[4] != null
      ? new Date(Date.UTC(y, month - 1, day, Number(full[4]), Number(full[5])))
      : new Date(Date.UTC(y, month - 1, day, 23, 59, 59));
  let result = at(year);
  if (!full && result.getTime() - now.getTime() > 31 * 24 * HOUR_MS) result = at(year - 1);
  return result;
}

function sourceOf(doc: SourceDocument): OkrProgressSource {
  return {
    issueId: doc.issueId,
    identifier: doc.identifier,
    issueTitle: doc.issueTitle,
    documentKey: doc.documentKey,
    href: `/issues/${doc.identifier ?? doc.issueId}#document-${doc.documentKey}`,
  };
}

function isStale(readAt: Date | null, now: Date): boolean {
  return readAt == null || now.getTime() - readAt.getTime() > OKR_PROGRESS_STALE_AFTER_HOURS * HOUR_MS;
}

export function parsePlatformReport(doc: SourceDocument | null, now: Date): OkrProgressPlatformBlock {
  const empty = { main: null, auxiliary: null, suggestion: null };
  if (!doc) {
    return { ...empty, state: "missing", source: null, readAt: null, stale: true, note: "还没有 done 的「OKR 仪表盘」单" };
  }
  const source = sourceOf(doc);
  if (doc.body == null) {
    return { ...empty, state: "missing", source, readAt: null, stale: true, note: `${doc.identifier ?? "该单"} 上没有 report 文档` };
  }
  const readAt = parseReportWindowEnd(doc.body) ?? doc.documentUpdatedAt;
  const base = { source, readAt: readAt?.toISOString() ?? null, stale: isStale(readAt, now) };
  try {
    const tables = parseMarkdownTables(doc.body);
    const main = tables[0];
    if (
      !main
      || !hasHeaders(main, PLATFORM_MAIN_REQUIRED)
      || !main.headers.some((header) => header.endsWith(PLATFORM_TARGET_SUFFIX))
    ) {
      return { ...empty, ...base, state: "unparsed", note: "第一张表的表头和约定不一致" };
    }
    const lines = doc.body.split(/\r?\n/);
    const auxHeading = lines.findIndex((line) => /^#{1,6}\s/.test(line) && line.includes("辅助指标"));
    const auxiliary = auxHeading >= 0 ? tables.find((table) => table.startLine > auxHeading) : undefined;
    const auxOk = auxiliary != null && hasHeaders(auxiliary, PLATFORM_AUX_REQUIRED);
    const suggestion = firstParagraphUnder(doc.body, "建议");
    const problems = [!auxOk && "辅助指标表", suggestion == null && "建议"].filter(Boolean);
    return {
      ...base,
      state: problems.length > 0 ? "unparsed" : "ok",
      main: stripPosition(main),
      auxiliary: auxOk ? stripPosition(auxiliary!) : null,
      suggestion,
      note: problems.length > 0 ? `没认出：${problems.join("、")}` : null,
    };
  } catch {
    return { ...empty, ...base, state: "unparsed", note: "解析出错" };
  }
}

export function parseAcquisitionDaily(doc: SourceDocument | null, now: Date): OkrProgressAcquisitionBlock {
  if (!doc) {
    return { state: "missing", source: null, table: null, readAt: null, stale: true, note: `找不到 ${O1_DAILY_ISSUE_IDENTIFIER}` };
  }
  const source = sourceOf(doc);
  if (doc.body == null) {
    return { state: "missing", source, table: null, readAt: null, stale: true, note: `${O1_DAILY_DOCUMENT_KEY} 文档还没交` };
  }
  try {
    const table = parseMarkdownTables(doc.body)[0];
    if (!table || !hasHeaders(table, ACQUISITION_REQUIRED) || table.rows.length === 0) {
      const readAt = doc.documentUpdatedAt;
      return {
        state: "unparsed", source, table: null,
        readAt: readAt?.toISOString() ?? null, stale: isStale(readAt, now),
        note: "第一张表的表头和约定不一致",
      };
    }
    // The block is as old as its oldest row: one stale number makes it stale.
    const dateColumn = table.headers.indexOf("读数日期");
    const dates = table.rows
      .map((row) => parseReadingDate(row[dateColumn] ?? "", now))
      .filter((date): date is Date => date != null);
    const readAt = dates.length === table.rows.length
      ? new Date(Math.min(...dates.map((date) => date.getTime())))
      : doc.documentUpdatedAt;
    return {
      state: "ok", source, table: stripPosition(table),
      readAt: readAt?.toISOString() ?? null, stale: isStale(readAt, now),
      note: dates.length === table.rows.length ? null : "有行的读数日期认不出，按文档更新时间算",
    };
  } catch {
    const readAt = doc.documentUpdatedAt;
    return { state: "unparsed", source, table: null, readAt: readAt?.toISOString() ?? null, stale: isStale(readAt, now), note: "解析出错" };
  }
}

type GoalRow = {
  id: string;
  title: string;
  status: string;
  parentId: string | null;
  ownerAgentId: string | null;
  ownerName: string | null;
};

function krNumber(title: string): number {
  const match = title.match(/^KR\s*(\d+)/);
  return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
}

/** Top-level "… O1 …" / "… O2 …" goals and their direct KR children (by title). */
export function buildObjectives(rows: GoalRow[]): OkrProgressObjective[] {
  const toGoal = ({ id, title, status, ownerAgentId, ownerName }: GoalRow): OkrProgressGoal =>
    ({ id, title, status, ownerAgentId, ownerName });
  const objectives: OkrProgressObjective[] = [];
  for (const key of OBJECTIVE_KEYS) {
    const pattern = new RegExp(`(^|[^A-Za-z0-9])${key}([^A-Za-z0-9.]|$)`);
    const root = rows.find((row) => row.parentId == null && pattern.test(row.title));
    if (!root) continue;
    const keyResults = rows
      .filter((row) => row.parentId === root.id && Number.isFinite(krNumber(row.title)))
      .sort((a, b) => krNumber(a.title) - krNumber(b.title) || a.title.localeCompare(b.title))
      .map(toGoal);
    objectives.push({ ...toGoal(root), key, keyResults });
  }
  return objectives;
}

export function okrProgressService(db: Db) {
  async function loadPlatformDocument(companyId: string, readCondition: SQL<boolean>): Promise<SourceDocument | null> {
    const [row] = await db
      .select({
        issueId: issues.id,
        identifier: issues.identifier,
        issueTitle: issues.title,
        body: documents.latestBody,
        documentUpdatedAt: documents.updatedAt,
      })
      .from(issues)
      .leftJoin(issueDocuments, and(
        eq(issueDocuments.issueId, issues.id),
        eq(issueDocuments.key, OKR_DASHBOARD_DOCUMENT_KEY),
      ))
      .leftJoin(documents, eq(documents.id, issueDocuments.documentId))
      .where(and(
        eq(issues.companyId, companyId),
        readCondition,
        isNull(issues.hiddenAt),
        eq(issues.status, "done"),
        like(issues.title, `${OKR_DASHBOARD_TITLE_PREFIX}%`),
      ))
      .orderBy(desc(issues.completedAt))
      .limit(1);
    return row ? { ...row, documentKey: OKR_DASHBOARD_DOCUMENT_KEY } : null;
  }

  async function loadAcquisitionDocument(companyId: string, readCondition: SQL<boolean>): Promise<SourceDocument | null> {
    const [row] = await db
      .select({
        issueId: issues.id,
        identifier: issues.identifier,
        issueTitle: issues.title,
        body: documents.latestBody,
        documentUpdatedAt: documents.updatedAt,
      })
      .from(issues)
      .leftJoin(issueDocuments, and(
        eq(issueDocuments.issueId, issues.id),
        eq(issueDocuments.key, O1_DAILY_DOCUMENT_KEY),
      ))
      .leftJoin(documents, eq(documents.id, issueDocuments.documentId))
      .where(and(
        eq(issues.companyId, companyId),
        readCondition,
        eq(issues.identifier, O1_DAILY_ISSUE_IDENTIFIER),
      ))
      .limit(1);
    return row ? { ...row, documentKey: O1_DAILY_DOCUMENT_KEY } : null;
  }

  async function loadGoals(companyId: string): Promise<GoalRow[]> {
    const rows = await db
      .select({
        id: goals.id,
        title: goals.title,
        status: goals.status,
        parentId: goals.parentId,
        ownerAgentId: goals.ownerAgentId,
      })
      .from(goals)
      .where(eq(goals.companyId, companyId));
    const ownerIds = [...new Set(rows.map((row) => row.ownerAgentId).filter((id): id is string => id != null))];
    const owners = ownerIds.length > 0
      ? await db
        .select({ id: agents.id, name: agents.name })
        .from(agents)
        .where(and(eq(agents.companyId, companyId), inArray(agents.id, ownerIds)))
      : [];
    const names = new Map(owners.map((owner) => [owner.id, owner.name]));
    return rows.map((row) => ({ ...row, ownerName: row.ownerAgentId ? names.get(row.ownerAgentId) ?? null : null }));
  }

  return {
    report: async (
      companyId: string,
      options: { readCondition: SQL<boolean>; now?: Date },
    ): Promise<OkrProgressReport> => {
      const now = options.now ?? new Date();
      const [platform, acquisition, goalRows] = await Promise.all([
        loadPlatformDocument(companyId, options.readCondition),
        loadAcquisitionDocument(companyId, options.readCondition),
        loadGoals(companyId),
      ]);
      return {
        generatedAt: now.toISOString(),
        staleAfterHours: OKR_PROGRESS_STALE_AFTER_HOURS,
        o2: parsePlatformReport(platform, now),
        o1: parseAcquisitionDaily(acquisition, now),
        objectives: buildObjectives(goalRows),
      };
    },
  };
}
