import { and, desc, eq, inArray, isNull, like, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, documents, goals, issueDocuments, issues } from "@paperclipai/db";
import type {
  KaiRequestItem,
  KaiRequestStatus,
  OkrProgressAcquisitionBlock,
  OkrProgressFraction,
  OkrProgressKaiRequestsBlock,
  OkrProgressGoal,
  OkrProgressGoalCompletionBlock,
  OkrProgressGoalCompletionRow,
  OkrProgressObjective,
  OkrProgressPlatformBlock,
  OkrProgressReport,
  OkrProgressSource,
  OkrProgressTable,
} from "@paperclipai/shared";

// "OKR 进度" card (PEN-446). Read-only: it parses documents other agents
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
// Per-goal "完成了多少" (PEN-545): the first table under "### 目标完成度" in the
// same report, one row per goal. Contract in PEN-544 report §4; "a / b" cells
// split on " / ", 里程碑 is "无" when there is no plan checklist.
const GOAL_COMPLETION_HEADING = "目标完成度";
const GOAL_COMPLETION_REQUIRED = [
  "目标", "指标到线", "单做完 / 接", "非例行做完 / 接", "例行做完 / 接", "近 7 天做完", "近 7 天上线", "里程碑",
];

// O1: HoPG's fixed daily-reading issue, document `o1-daily`, first table.
export const O1_DAILY_ISSUE_IDENTIFIER = "PEN-445";
export const O1_DAILY_DOCUMENT_KEY = "o1-daily";
const ACQUISITION_REQUIRED = ["指标", "目标", "当前", "读数日期", "状态"];

// O2 · Kai 的需求 (PEN-529): the iteration bot's `kai-requests` document on
// PEN-528, first table. Contract in PEN-529 (11-30 23:35): fixed headers, four
// status values, "更新时间 **YYYY-MM-DD HH:MM UTC**" above the table. It is
// refreshed with the 07:00 UTC dashboard run, so 26h = one cycle plus slack.
export const KAI_REQUESTS_ISSUE_IDENTIFIER = "PEN-528";
export const KAI_REQUESTS_DOCUMENT_KEY = "kai-requests";
export const KAI_REQUESTS_STALE_AFTER_HOURS = 26;
const KAI_REQUESTS_REQUIRED = ["提出日期", "原话大意", "单号", "上线日", "提出→上线天数"];
// The status header carries its allowed values: "现状(待做/在做/已上线/不做)".
const KAI_REQUESTS_STATUS_PREFIX = "现状";
const KAI_REQUEST_STATUSES: readonly KaiRequestStatus[] = ["待做", "在做", "已上线", "不做"];
const KAI_REQUEST_OPEN: readonly KaiRequestStatus[] = ["待做", "在做"];

const OBJECTIVE_KEYS = ["O1", "O2"] as const;
/** "26Q4 O2 · …" matches O2; "O2.1" or "KO2" don't. */
const objectivePattern = (key: string) => new RegExp(`(^|[^A-Za-z0-9])${key}([^A-Za-z0-9.]|$)`);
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

function isStale(readAt: Date | null, now: Date, afterHours = OKR_PROGRESS_STALE_AFTER_HOURS): boolean {
  return readAt == null || now.getTime() - readAt.getTime() > afterHours * HOUR_MS;
}

/** "更新时间 **2026-11-30 23:55 UTC**" → that instant. */
export function parseKaiRequestsUpdatedAt(body: string): Date | null {
  const match = body.match(/更新时间\s*\**\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})\s*(?:UTC|Z)/);
  if (!match) return null;
  const [, y, mo, d, h, mi] = match.map(Number);
  return new Date(Date.UTC(y!, mo! - 1, d!, h!, mi!));
}

/** Median of a non-empty list; the mean of the middle two for an even count. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function nullableCell(cell: string): string | null {
  const value = cell.trim();
  return value === "" || value === "—" || value === "-" ? null : value;
}

export function parseKaiRequests(doc: SourceDocument | null, now: Date): OkrProgressKaiRequestsBlock {
  const empty = { openCount: null, medianDays: null, items: [], staleAfterHours: KAI_REQUESTS_STALE_AFTER_HOURS };
  if (!doc) {
    return { ...empty, state: "missing", source: null, readAt: null, stale: true, note: `找不到 ${KAI_REQUESTS_ISSUE_IDENTIFIER}` };
  }
  const source = sourceOf(doc);
  if (doc.body == null) {
    return { ...empty, state: "missing", source, readAt: null, stale: true, note: `${KAI_REQUESTS_DOCUMENT_KEY} 文档还没交` };
  }
  const readAt = parseKaiRequestsUpdatedAt(doc.body) ?? doc.documentUpdatedAt;
  const base = {
    source,
    readAt: readAt?.toISOString() ?? null,
    stale: isStale(readAt, now, KAI_REQUESTS_STALE_AFTER_HOURS),
  };
  try {
    const table = parseMarkdownTables(doc.body)[0];
    const statusColumn = table ? table.headers.findIndex((header) => header.startsWith(KAI_REQUESTS_STATUS_PREFIX)) : -1;
    if (!table || statusColumn < 0 || !hasHeaders(table, KAI_REQUESTS_REQUIRED)) {
      return { ...empty, ...base, state: "unparsed", note: "第一张表的表头和约定不一致" };
    }
    const column = (name: string) => table.headers.indexOf(name);
    const items: KaiRequestItem[] = [];
    for (const row of table.rows) {
      const status = row[statusColumn]!.trim() as KaiRequestStatus;
      if (!KAI_REQUEST_STATUSES.includes(status)) {
        return { ...empty, ...base, state: "unparsed", note: `现状「${row[statusColumn]}」不在约定的四个值里` };
      }
      const days = nullableCell(row[column("提出→上线天数")]!);
      items.push({
        identifier: row[column("单号")]!,
        summary: row[column("原话大意")]!,
        proposedOn: row[column("提出日期")]!,
        status,
        shippedOn: nullableCell(row[column("上线日")]!),
        days: days != null && /^\d+$/.test(days) ? Number(days) : null,
      });
    }
    const shippedDays = items
      .filter((item) => item.status === "已上线" && item.days != null)
      .map((item) => item.days!);
    const isOpen = (item: KaiRequestItem) => KAI_REQUEST_OPEN.includes(item.status);
    const openCount = items.filter(isOpen).length;
    const medianDays = median(shippedDays);
    // The two summary lines above the table are only a cross-check; the table wins.
    const statedOpen = doc.body.match(/还没上线[：:]\s*\**\s*(\d+)\s*条/);
    const statedMedian = doc.body.match(/中位天数[：:]\s*\**\s*(\d+(?:\.\d+)?)\s*天/);
    const mismatches = [
      statedOpen && Number(statedOpen[1]) !== openCount && `还没上线写 ${statedOpen[1]} 条`,
      statedMedian && medianDays != null && Number(statedMedian[1]) !== medianDays && `中位写 ${statedMedian[1]} 天`,
    ].filter(Boolean);
    return {
      ...base,
      state: "ok",
      staleAfterHours: KAI_REQUESTS_STALE_AFTER_HOURS,
      openCount,
      medianDays,
      items: [...items.filter(isOpen), ...items.filter((item) => !isOpen(item))],
      note: mismatches.length > 0 ? `文档摘要和表格对不上（${mismatches.join("、")}），按表格算` : null,
    };
  } catch {
    return { ...empty, ...base, state: "unparsed", note: "解析出错" };
  }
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

/** "81 / 101" → { done: 81, total: 101 }; anything else → null. */
export function parseFraction(cell: string): OkrProgressFraction | null {
  const match = cell.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  return match ? { done: Number(match[1]), total: Number(match[2]) } : null;
}

function parseCount(cell: string): number | null {
  return /^\d+$/.test(cell.trim()) ? Number(cell.trim()) : null;
}

function objectiveKeyOf(title: string): OkrProgressGoalCompletionRow["key"] {
  return OBJECTIVE_KEYS.find((key) => objectivePattern(key).test(title)) ?? null;
}

/** The "目标完成度" table of the dashboard report; same source and age as the O2 block. */
export function parseGoalCompletion(doc: SourceDocument | null, now: Date): OkrProgressGoalCompletionBlock {
  if (!doc) {
    return { state: "missing", source: null, rows: [], readAt: null, stale: true, note: "还没有 done 的「OKR 仪表盘」单" };
  }
  const source = sourceOf(doc);
  if (doc.body == null) {
    return { state: "missing", source, rows: [], readAt: null, stale: true, note: `${doc.identifier ?? "该单"} 上没有 report 文档` };
  }
  const readAt = parseReportWindowEnd(doc.body) ?? doc.documentUpdatedAt;
  const base = { source, readAt: readAt?.toISOString() ?? null, stale: isStale(readAt, now) };
  try {
    const lines = doc.body.split(/\r?\n/);
    const heading = lines.findIndex((line) => /^#{1,6}\s/.test(line) && line.includes(GOAL_COMPLETION_HEADING));
    if (heading < 0) {
      return { ...base, state: "missing", rows: [], note: "report 里还没有「目标完成度」块" };
    }
    const table = parseMarkdownTables(doc.body).find((candidate) => candidate.startLine > heading);
    if (!table || !hasHeaders(table, GOAL_COMPLETION_REQUIRED)) {
      return { ...base, state: "unparsed", rows: [], note: "「目标完成度」表头和约定不一致" };
    }
    const cell = (row: string[], name: string) => row[table.headers.indexOf(name)] ?? "";
    const rows: OkrProgressGoalCompletionRow[] = [];
    for (const row of table.rows) {
      const issueCounts = parseFraction(cell(row, "单做完 / 接"));
      if (!issueCounts) {
        return { ...base, state: "unparsed", rows: [], note: `「单做完 / 接」读不出：${cell(row, "单做完 / 接")}` };
      }
      const milestones = cell(row, "里程碑").trim();
      rows.push({
        goal: cell(row, "目标"),
        key: objectiveKeyOf(cell(row, "目标")),
        metrics: parseFraction(cell(row, "指标到线")),
        issues: issueCounts,
        nonRoutine: parseFraction(cell(row, "非例行做完 / 接")),
        routine: parseFraction(cell(row, "例行做完 / 接")),
        done7d: parseCount(cell(row, "近 7 天做完")),
        shipped7d: parseCount(cell(row, "近 7 天上线")),
        milestones: milestones === "" || milestones === "无" || milestones === "—" ? null : milestones,
      });
    }
    return { ...base, state: "ok", rows, note: null };
  } catch {
    return { ...base, state: "unparsed", rows: [], note: "解析出错" };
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
    const pattern = objectivePattern(key);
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

  /** One document on a fixed issue (O1 daily, kai-requests). */
  async function loadFixedDocument(
    companyId: string,
    readCondition: SQL<boolean>,
    identifier: string,
    documentKey: string,
  ): Promise<SourceDocument | null> {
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
        eq(issueDocuments.key, documentKey),
      ))
      .leftJoin(documents, eq(documents.id, issueDocuments.documentId))
      .where(and(
        eq(issues.companyId, companyId),
        readCondition,
        eq(issues.identifier, identifier),
      ))
      .limit(1);
    return row ? { ...row, documentKey } : null;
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
      const [platform, acquisition, kaiRequests, goalRows] = await Promise.all([
        loadPlatformDocument(companyId, options.readCondition),
        loadFixedDocument(companyId, options.readCondition, O1_DAILY_ISSUE_IDENTIFIER, O1_DAILY_DOCUMENT_KEY),
        loadFixedDocument(companyId, options.readCondition, KAI_REQUESTS_ISSUE_IDENTIFIER, KAI_REQUESTS_DOCUMENT_KEY),
        loadGoals(companyId),
      ]);
      return {
        generatedAt: now.toISOString(),
        staleAfterHours: OKR_PROGRESS_STALE_AFTER_HOURS,
        o2: parsePlatformReport(platform, now),
        o1: parseAcquisitionDaily(acquisition, now),
        kaiRequests: parseKaiRequests(kaiRequests, now),
        goalCompletion: parseGoalCompletion(platform, now),
        objectives: buildObjectives(goalRows),
      };
    },
  };
}
