import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, documents, goals, issueDocuments, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  buildObjectives,
  firstParagraphUnder,
  okrProgressService,
  parseAcquisitionDaily,
  parseMarkdownTables,
  parsePlatformReport,
  parseReadingDate,
  parseReportWindowEnd,
} from "../services/okr-progress.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// The 11-29 report exactly as the iteration bot published it on PEN-415.
const REPORT = readFileSync(new URL("./fixtures/okr-dashboard-report-2026-11-29.md", import.meta.url), "utf8");

const O1_DAILY = `说明一行。

| 指标 | 目标 | 当前 | 读数日期 | 状态 |
|---|---|---|---|---|
| 12 月日均 DNU · Android | 41K | 33.2K（近 7 天日均） | 2026-11-29 | ⚠️ |
| 12 月日均 DNU · iOS | 18K | 15.1K（近 7 天日均） | 2026-11-29 | ⚠️ |
| 全季花费（返点后、含预装） | $15.5M | 累计 $9.8M；照现速全季 $15.1M | 2026-11-28 | ✅ |
`;

function doc(body: string | null, overrides: Partial<{ identifier: string; documentKey: string; documentUpdatedAt: Date }> = {}) {
  return {
    issueId: "issue-1",
    identifier: overrides.identifier ?? "PEN-415",
    issueTitle: "OKR 仪表盘 2026-11-29",
    documentKey: overrides.documentKey ?? "report",
    body,
    documentUpdatedAt: overrides.documentUpdatedAt ?? new Date("2026-11-29T07:01:50.309Z"),
  };
}

describe("markdown helpers", () => {
  it("splits tables, strips inline markup and keeps escaped pipes in a cell", () => {
    const [table] = parseMarkdownTables("| a | b |\n|:---|---:|\n| **x** [PEN-1](/PEN/issues/PEN-1) | `y` \\| z |\n| only |\n");
    expect(table!.headers).toEqual(["a", "b"]);
    expect(table!.rows).toEqual([["x PEN-1", "y | z"], ["only", ""]]);
  });

  it("takes only the first paragraph under a heading", () => {
    expect(firstParagraphUnder("## 建议（≤3 条）\n\n第一段 **重点**\n续行\n\n第二段", "建议")).toBe("第一段 重点 续行");
    expect(firstParagraphUnder("## 别的\n\ntext", "建议")).toBeNull();
  });

  it("reads the window end and reading dates", () => {
    expect(parseReportWindowEnd(REPORT)?.toISOString()).toBe("2026-11-29T07:00:00.000Z");
    const now = new Date("2026-11-30T10:00:00.000Z");
    expect(parseReadingDate("2026-11-29", now)?.toISOString()).toBe("2026-11-29T23:59:59.000Z");
    expect(parseReadingDate("2026-11-29 01:30", now)?.toISOString()).toBe("2026-11-29T01:30:00.000Z");
    expect(parseReadingDate("11-29（近 7 天）", now)?.toISOString()).toBe("2026-11-29T23:59:59.000Z");
    // A year-less December date read in early January belongs to last year.
    expect(parseReadingDate("12-31", new Date("2027-01-01T05:00:00.000Z"))?.getUTCFullYear()).toBe(2026);
    expect(parseReadingDate("…", now)).toBeNull();
  });
});

describe("parsePlatformReport", () => {
  it("pulls the main table, the auxiliary table and the first suggestion paragraph from the real report", () => {
    const block = parsePlatformReport(doc(REPORT), new Date("2026-11-29T20:00:00.000Z"));
    expect(block.state).toBe("ok");
    expect(block.readAt).toBe("2026-11-29T07:00:00.000Z");
    expect(block.stale).toBe(false);
    expect(block.source?.href).toBe("/issues/PEN-415#document-report");
    expect(block.main!.headers).toEqual(["#", "指标", "本期", "plan 基线", "同口径回放 @11-24 00:10", "对比", "12-22 目标"]);
    expect(block.main!.rows).toHaveLength(19);
    expect(block.main!.rows[0]!.slice(0, 2)).toEqual(["★速度", "★速度：上线 issue 数 / 周"]);
    expect(block.main!.rows.find((row) => row[0] === "KR1.2")![5]).toBe("↑🔴");
    expect(block.auxiliary!.headers).toEqual(["#", "指标", "本期", "11-23 基线"]);
    expect(block.auxiliary!.rows.map((row) => row[0])).toEqual(["N", "I1", "D1", "R3", "U1"]);
    expect(block.suggestion).toMatch(/^本期相对 plan 基线变差（🔴）的只剩 KR1\.2 代码就绪 → 上线/);
    expect(block.suggestion).not.toContain("为什么慢");
  });

  it("goes stale 36h after the window end", () => {
    expect(parsePlatformReport(doc(REPORT), new Date("2026-11-30T19:00:00.000Z")).stale).toBe(false);
    expect(parsePlatformReport(doc(REPORT), new Date("2026-11-30T19:01:00.000Z")).stale).toBe(true);
  });

  it("falls back to a link when the header contract breaks", () => {
    const renamed = REPORT.replace("| # | 指标 | 本期 |", "| # | 名称 | 本期 |");
    const block = parsePlatformReport(doc(renamed), new Date("2026-11-29T20:00:00.000Z"));
    expect(block.state).toBe("unparsed");
    expect(block.main).toBeNull();
    expect(block.source?.href).toBe("/issues/PEN-415#document-report");
    expect(block.readAt).toBe("2026-11-29T07:00:00.000Z");
  });

  it("keeps the main table but flags a missing suggestion section", () => {
    const block = parsePlatformReport(doc(REPORT.split("## 建议")[0]!), new Date("2026-11-29T20:00:00.000Z"));
    expect(block.state).toBe("unparsed");
    expect(block.main).not.toBeNull();
    expect(block.note).toContain("建议");
  });

  it("reports a missing issue or document without throwing", () => {
    expect(parsePlatformReport(null, new Date()).state).toBe("missing");
    const noDoc = parsePlatformReport(doc(null), new Date());
    expect(noDoc.state).toBe("missing");
    expect(noDoc.source?.identifier).toBe("PEN-415");
  });
});

describe("parseAcquisitionDaily", () => {
  const o1 = (body: string | null, updatedAt = new Date("2026-11-30T01:00:00.000Z")) =>
    doc(body, { identifier: "PEN-445", documentKey: "o1-daily", documentUpdatedAt: updatedAt });

  it("reads the first table and dates the block by its oldest row", () => {
    const block = parseAcquisitionDaily(o1(O1_DAILY), new Date("2026-11-30T10:00:00.000Z"));
    expect(block.state).toBe("ok");
    expect(block.table!.rows).toHaveLength(3);
    expect(block.table!.rows[2]![2]).toBe("累计 $9.8M；照现速全季 $15.1M");
    expect(block.readAt).toBe("2026-11-28T23:59:59.000Z");
    expect(block.stale).toBe(false);
    expect(parseAcquisitionDaily(o1(O1_DAILY), new Date("2026-11-30T12:00:00.000Z")).stale).toBe(true);
    expect(block.source?.href).toBe("/issues/PEN-445#document-o1-daily");
  });

  it("uses the document time when a reading date can't be read", () => {
    const block = parseAcquisitionDaily(o1(O1_DAILY.replace("2026-11-28", "…")), new Date("2026-11-30T10:00:00.000Z"));
    expect(block.readAt).toBe("2026-11-30T01:00:00.000Z");
    expect(block.note).toContain("按文档更新时间");
  });

  it("degrades to a link when the table is missing or reordered", () => {
    expect(parseAcquisitionDaily(o1("还没有表"), new Date()).state).toBe("unparsed");
    expect(parseAcquisitionDaily(o1(O1_DAILY.replace("| 读数日期 |", "| 日期 |")), new Date()).state).toBe("unparsed");
    expect(parseAcquisitionDaily(o1(null), new Date()).state).toBe("missing");
  });
});

describe("buildObjectives", () => {
  const row = (id: string, title: string, parentId: string | null, ownerName: string | null = null) =>
    ({ id, title, status: "active", parentId, ownerAgentId: ownerName ? `a-${ownerName}` : null, ownerName });

  it("lists O1 then O2 with their KR children in number order", () => {
    const objectives = buildObjectives([
      row("o2", "26Q4 O2 · 打造业界领先的 agent 系统", null, "CAO"),
      row("o1", "26Q4 O1 · Q4 买量增长", null, "CEO"),
      row("o1-kr10", "KR10 · late", "o1"),
      row("o1-kr2", "KR2 · 预算调整", "o1", "HoPG"),
      row("o1-watch", "观察项 · 风险", "o1"),
      row("o1-kr1-1", "KR1.1 · nested", "o1-kr2"),
      row("o2-kr1", "KR1 · 换壳", "o2", "CAO"),
    ]);
    expect(objectives.map((o) => o.key)).toEqual(["O1", "O2"]);
    expect(objectives[0]!.keyResults.map((kr) => kr.id)).toEqual(["o1-kr2", "o1-kr10"]);
    expect(objectives[0]!.keyResults[0]!.ownerName).toBe("HoPG");
    expect(objectives[1]!.keyResults.map((kr) => kr.title)).toEqual(["KR1 · 换壳"]);
  });
});

describeEmbeddedPostgres("okr progress service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-okr-progress-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueDocuments);
    await db.delete(documents);
    await db.delete(goals);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("reads the newest done dashboard, the O1 daily doc and the goal tree of one company", async () => {
    const now = new Date("2026-11-29T20:00:00.000Z");
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Penguins", issuePrefix: "PEN" },
      { id: otherCompanyId, name: "Other", issuePrefix: "OTH" },
    ]);
    const hopg = randomUUID();
    await db.insert(agents).values({
      id: hopg, companyId, name: "HoPG", role: "engineer", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    const issue = (identifier: string, title: string, status: string, completedAt: string | null, company = companyId) => ({
      id: randomUUID(), companyId: company, identifier, title, status,
      completedAt: completedAt ? new Date(completedAt) : null,
    });
    const older = issue("PEN-361", "OKR 仪表盘 2026-11-28", "done", "2026-11-28T07:01:25.000Z");
    const latest = issue("PEN-415", "OKR 仪表盘 2026-11-29", "done", "2026-11-29T07:01:54.000Z");
    const open = issue("PEN-500", "OKR 仪表盘 2026-11-30", "in_progress", null);
    const lookalike = issue("PEN-228", "【W1·度量】OKR 仪表盘扩到 16 个 KR", "done", "2026-11-29T23:00:00.000Z");
    const foreign = issue("OTH-1", "OKR 仪表盘 2026-11-29", "done", "2026-11-29T19:00:00.000Z", otherCompanyId);
    const o1Daily = issue("PEN-445", "O1 每日读数", "in_progress", null);
    await db.insert(issues).values([older, latest, open, lookalike, foreign, o1Daily]);
    const attach = async (issueId: string, company: string, key: string, body: string, updatedAt: Date) => {
      const documentId = randomUUID();
      await db.insert(documents).values({ id: documentId, companyId: company, title: key, latestBody: body, updatedAt });
      await db.insert(issueDocuments).values({ companyId: company, issueId, documentId, key });
    };
    await attach(older.id, companyId, "report", REPORT.replace("2026-11-29 07:00", "2026-11-28 07:00"), new Date("2026-11-28T07:01:00.000Z"));
    await attach(latest.id, companyId, "report", REPORT, new Date("2026-11-29T07:01:50.000Z"));
    await attach(lookalike.id, companyId, "report", "| x |\n|---|\n| y |\n", now);
    await attach(foreign.id, otherCompanyId, "report", "foreign", now);
    await attach(o1Daily.id, companyId, "o1-daily", O1_DAILY, new Date("2026-11-29T01:00:00.000Z"));
    const o1 = randomUUID();
    await db.insert(goals).values([
      { id: o1, companyId, title: "26Q4 O1 · Q4 买量增长", level: "company", status: "active" },
      { companyId, title: "KR2 · 预算调整", level: "team", status: "active", parentId: o1, ownerAgentId: hopg },
      { companyId: otherCompanyId, title: "26Q4 O2 · 别家", level: "company", status: "active" },
    ]);

    const report = await okrProgressService(db).report(companyId, { readCondition: sql`true`, now });
    expect(report.o2.state).toBe("ok");
    expect(report.o2.source?.identifier).toBe("PEN-415");
    expect(report.o2.readAt).toBe("2026-11-29T07:00:00.000Z");
    expect(report.o1.state).toBe("ok");
    expect(report.o1.source?.identifier).toBe("PEN-445");
    expect(report.o1.table?.rows).toHaveLength(3);
    expect(report.objectives).toHaveLength(1);
    expect(report.objectives[0]!.keyResults).toEqual([
      expect.objectContaining({ title: "KR2 · 预算调整", ownerName: "HoPG", status: "active" }),
    ]);

    // A caller who can't read the issues sees neither document's contents.
    const hidden = await okrProgressService(db).report(companyId, { readCondition: sql`false`, now });
    expect(hidden.o2.state).toBe("missing");
    expect(hidden.o2.main).toBeNull();
    expect(hidden.o1.state).toBe("missing");
    expect(hidden.o1.source).toBeNull();
  });
});
