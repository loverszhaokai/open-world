import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  forecastTrains,
  parseAllowRedline,
  parseQueue,
  parseReleasesTable,
  releaseTrainService,
  versionFor,
  type RollCallEntry,
} from "../services/release-train.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// Trimmed copies of releases/ as of pc-2026.11.30-00 (PEN-460).
const QUEUE = `# 发车点名
#   @班次 = 最早哪一班上车
PEN-225  @pc-2026.11.28-16  # @45a3b2ce0f
PEN-256  @pc-2026.11.30-08  # @de018e9972；顺延
PEN-162  @pc-2026.11.30-08  # @13f689374f
PEN-183  @pc-2026.11.30-16  # auth 红线单独一班
PEN-452  @pc-2026.12.01-00  # @bf441f4c0b，三张合一
PEN-224  @pc-2026.12.01-08  needs=PEN-183  # base 是 PEN-183
# PEN-394 已并入 PEN-452（PEN-456）：随 PEN-452 一起上。原行：PEN-394  @pc-2026.12.01-00
PEN-247  @pc-2026.12.02-00  # migration+auth 单独一班
`;

const ALLOW = `# 已放行的红线项
PEN-246 e9e5daa87e  # Kai 11-24
PEN-183 9ad2aa3ef8  # CAO+CEO PEN-362
`;

const RELEASES = `# Paperclip 发布车版本日志

| 版本 | 上车 issue | approved_sha | 门禁 / 测试结果 | 上线时间 | commit | 红线 |
|---|---|---|---|---|---|---|
| pc-2026.11.23-08 | — | — | 未发车·没有跑（train.sh 无定时触发） | 未上线 | 线上仍 a80c7bcd70 | — |
| pc-2026.11.24-00 | PEN-182, PEN-183（顺延） | x | 【已被下一行取代】未发车 | 未上线 | 线上仍 a80c7bcd70 | — |
| pc-2026.11.24-00 | PEN-182 | PEN-182@a848223d3f | typecheck ✅ | 2026-11-24 02:36 UTC | b8b6311f33 | 无红线 |
| pc-2026.11.24-08 | — | — | 空车（候选都被顺延；顺延 PEN-246: 红线 migration auth data-delete，08 班不带; ） | — | — | 无红线 |
| hotfix-2026.11.26-2243（车外） | PEN-268 | c3af2d500d | 车外上线 | 2026-11-26 22:43 UTC | beda53b5f5 | 无红线 |
| pc-2026.11.28-08 | — | — | 空车（load 2.41 / mem 107G / disk 86G） | — | — | 无红线 |
| pc-2026.11.28-16 | PEN-255, PEN-225 | x | typecheck ✅ | 2026-11-28 16:31 UTC | 962133ca66 | 无红线 |
| pc-2026.11.29-16 | PEN-154 | PEN-154@6ca68ad8c6 | typecheck ✅；顺延 PEN-256: 本班是红线项 PEN-154 单独一班; | 2026-11-29 16:25 UTC | d9ee9d160a | Kai 已确认：PEN-154 auth |
| pc-2026.11.30-00 | PEN-246 | PEN-246@e9e5daa87e | typecheck ✅ | 2026-11-30 00:24 UTC | 0175aa608e | Kai 已确认 |
`;

const ROLL_CALL: RollCallEntry[] = [
  { issue: "PEN-256", head: "de018e9972043b", eligible: false, reason: "排在 pc-2026.11.30-08 班", source: "in_review", inBase: false, declaredRedlineHits: [] },
  { issue: "PEN-246", head: "e9e5daa87e", eligible: true, reason: null, source: "in_review", inBase: false, declaredRedlineHits: ["migration"] },
  { issue: "PEN-224", head: "1bf515e01c7b", eligible: false, reason: "排在 pc-2026.12.01-08 班", source: "in_review", inBase: false, declaredRedlineHits: [] },
  { issue: "PEN-183", head: "9ad2aa3ef8937", eligible: false, reason: "排在 pc-2026.11.30-16 班", source: "in_review", inBase: false, declaredRedlineHits: ["auth"] },
  { issue: "PEN-162", head: "13f689374f", eligible: false, reason: "排在 pc-2026.11.30-08 班", source: "queue", inBase: false, declaredRedlineHits: [] },
  { issue: "PEN-452", head: "bf441f4c0b", eligible: false, reason: "排在 pc-2026.12.01-00 班", source: "queue", inBase: false, declaredRedlineHits: [] },
  { issue: "PEN-247", head: "df306ff09abe", eligible: false, reason: "no APPROVED for head df306ff09abe881b (approved: none)", source: "queue", inBase: false, declaredRedlineHits: ["auth", "migration"] },
  { issue: "PEN-225", head: "45a3b2ce0f", eligible: true, source: "queue", inBase: true, declaredRedlineHits: [] },
  { issue: "PEN-222", head: "10065dc6c3", eligible: false, reason: "没点名（不是 in_review→上线官，也不在 QUEUE）", source: "sweep", inBase: null, declaredRedlineHits: [] },
  { issue: "PEN-223", head: null, eligible: false, looseDelivery: true, reason: "DELIVERY 脚本读不出（要 branch: / head: 两行）", source: "sweep" },
  { issue: "PEN-500", head: null, eligible: false, reason: "no DELIVERY block", source: "sweep" },
  { issue: "PEN-394", head: "164f2ba1f7", eligible: false, reason: "没点名（不是 in_review→上线官，也不在 QUEUE）", source: "sweep", inBase: false, declaredRedlineHits: [] },
];

function forecast(now: string, overrides: Partial<Parameters<typeof forecastTrains>[0]> = {}) {
  return forecastTrains({
    now: new Date(now),
    queue: parseQueue(QUEUE),
    allowRedline: parseAllowRedline(ALLOW),
    runs: parseReleasesTable(RELEASES),
    rollCall: ROLL_CALL,
    trainDirs: new Set(),
    ...overrides,
  });
}

const byId = (result: ReturnType<typeof forecast>) => new Map(result.tickets.map((ticket) => [ticket.identifier, ticket]));

describe("release train files", () => {
  it("parses QUEUE like train_lib.read_queue, plus 已并入 comment lines", () => {
    const queue = parseQueue(QUEUE);
    expect(queue.entries.get("PEN-224")).toMatchObject({ slot: "pc-2026.12.01-08", needs: ["PEN-183"] });
    expect(queue.entries.get("PEN-452")?.slot).toBe("pc-2026.12.01-00");
    expect(queue.entries.has("PEN-394")).toBe(false);
    expect(queue.mergedInto.get("PEN-394")).toBe("PEN-452");
  });

  it("parses ALLOW_REDLINE, skipping the header", () => {
    expect(parseAllowRedline(ALLOW)).toEqual(new Map([["PEN-246", ["e9e5daa87e"]], ["PEN-183", ["9ad2aa3ef8"]]]));
  });

  it("keeps the last row per train, skips off-train rows and cuts the empty / not-run reason", () => {
    const runs = parseReleasesTable(RELEASES);
    expect(runs.map((run) => run.version)).toEqual([
      "pc-2026.11.23-08", "pc-2026.11.24-00", "pc-2026.11.24-08", "pc-2026.11.28-08",
      "pc-2026.11.28-16", "pc-2026.11.29-16", "pc-2026.11.30-00",
    ]);
    const get = (version: string) => runs.find((run) => run.version === version)!;
    expect(get("pc-2026.11.24-00")).toMatchObject({
      outcome: "shipped", tickets: ["PEN-182"], commit: "b8b6311f33", deployedAt: "2026-11-24T02:36:00.000Z",
    });
    expect(get("pc-2026.11.24-08")).toMatchObject({
      outcome: "empty", tickets: [], reason: "候选都被顺延：PEN-246: 红线 migration auth data-delete，08 班不带",
    });
    expect(get("pc-2026.11.28-08").reason).toBe("没有可上车的单（load 2.41 / mem 107G / disk 86G）");
    expect(get("pc-2026.11.23-08")).toMatchObject({ outcome: "not_run", reason: "没有跑（train.sh 无定时触发）" });
    expect(get("pc-2026.11.29-16")).toMatchObject({ outcome: "shipped", tickets: ["PEN-154"] });
  });

  it("names the train a moment belongs to", () => {
    expect(versionFor(new Date("2026-11-30T07:59:59Z"))).toBe("pc-2026.11.30-00");
    expect(versionFor(new Date("2026-11-30T16:00:00Z"))).toBe("pc-2026.11.30-16");
  });
});

describe("forecastTrains", () => {
  it("reproduces the pc-2026.11.30-00 receipt: 08 two plain, 16 red line alone, then 452, then 224 after 183", () => {
    const result = forecast("2026-11-30T00:40:00Z");
    expect(result.upcoming.slice(0, 5).map((slot) => [slot.version, slot.tickets, slot.redline])).toEqual([
      ["pc-2026.11.30-08", ["PEN-256", "PEN-162"], false],
      ["pc-2026.11.30-16", ["PEN-183"], true],
      ["pc-2026.12.01-00", ["PEN-452"], false],
      ["pc-2026.12.01-08", ["PEN-224"], false],
      ["pc-2026.12.01-16", [], false],
    ]);
    const tickets = byId(result);
    expect(tickets.has("PEN-225")).toBe(false); // shipped 11-28-16
    expect(tickets.has("PEN-246")).toBe(false); // shipped 11-30-00
    expect(tickets.has("PEN-500")).toBe(false); // just a comment mentioning DELIVERY
    expect(tickets.get("PEN-247")).toMatchObject({ state: "blocked", note: "缺 APPROVED df306ff09a" });
    expect(tickets.get("PEN-222")).toMatchObject({ state: "not_queued" });
    expect(tickets.get("PEN-223")).toMatchObject({ state: "blocked", note: "DELIVERY 脚本读不出（要 branch: / head: 两行）" });
    expect(tickets.get("PEN-394")).toMatchObject({ state: "merged", version: "pc-2026.12.01-00", note: "并入 PEN-452，跟它一起上" });
    expect(tickets.get("PEN-183")).toMatchObject({ state: "scheduled", version: "pc-2026.11.30-16", note: null });
  });

  it("caps plain tickets per train and pushes the overflow to the next one", () => {
    const queue = parseQueue(`${QUEUE}PEN-601  @pc-2026.11.30-08\n`);
    const result = forecast("2026-11-30T00:40:00Z", { queue });
    const tickets = byId(result);
    expect(tickets.get("PEN-601")).toMatchObject({
      state: "scheduled", version: "pc-2026.12.01-00", unverified: true,
      note: "QUEUE 行是上一班点名之后加的，DELIVERY / APPROVED 发车时才核对",
    });
  });

  it("never puts a red line on an 08 train and holds an uncleared one", () => {
    const rollCall = ROLL_CALL.map((entry) =>
      entry.issue === "PEN-183" ? { ...entry, reason: "排在 pc-2026.11.30-08 班" } : entry);
    const queue = parseQueue(QUEUE.replace("PEN-183  @pc-2026.11.30-16", "PEN-183  @pc-2026.11.30-08"));
    const cleared = byId(forecast("2026-11-30T00:40:00Z", { rollCall, queue }));
    expect(cleared.get("PEN-183")?.version).toBe("pc-2026.11.30-16");
    expect(cleared.get("PEN-183")?.note).toBe("QUEUE 写的是 pc-2026.11.30-08，那班已过或排满，顺延");

    const held = byId(forecast("2026-11-30T00:40:00Z", { allowRedline: new Map() }));
    expect(held.get("PEN-183")).toMatchObject({ state: "blocked", version: null });
    expect(held.get("PEN-224")).toMatchObject({ state: "waiting", note: "等 PEN-183 先上线" });
  });

  it("shows the current train as running until its row is written", () => {
    const result = forecast("2026-11-30T08:10:00Z", { trainDirs: new Set(["pc-2026.11.30-08"]) });
    expect(result.upcoming[0]).toMatchObject({ version: "pc-2026.11.30-08", running: true });
  });
});

describeEmbeddedPostgres("release train service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let dir = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-release-train-");
    db = createDb(tempDb.connectionString);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-train-"));
    fs.writeFileSync(path.join(dir, "QUEUE"), QUEUE);
    fs.writeFileSync(path.join(dir, "ALLOW_REDLINE"), ALLOW);
    fs.writeFileSync(path.join(dir, "RELEASES.md"), RELEASES);
    fs.mkdirSync(path.join(dir, "pc-2026.11.29-16"));
    fs.writeFileSync(path.join(dir, "pc-2026.11.29-16", "candidates.json"), "[]");
    fs.mkdirSync(path.join(dir, "pc-2026.11.30-00"));
    fs.writeFileSync(path.join(dir, "pc-2026.11.30-00", "candidates.json"), JSON.stringify(ROLL_CALL));
  }, 20_000);

  afterEach(async () => {
    await db.delete(issues);
    await db.delete(companies);
  });

  afterAll(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await tempDb?.cleanup();
  });

  it("shows only this company's readable tickets, with live titles and statuses", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Penguins", issuePrefix: "PEN" },
      { id: otherCompanyId, name: "Other", issuePrefix: "OTH" },
    ]);
    const issue = (identifier: string, title: string, status: string, company = companyId) => ({
      id: randomUUID(), companyId: company, identifier, title, status,
    });
    await db.insert(issues).values([
      issue("PEN-256", "额度账本", "in_review"),
      issue("PEN-162", "项目活动", "blocked"),
      issue("PEN-183", "鉴权", "in_review"),
      issue("PEN-154", "双层报告", "done"),
      issue("PEN-246", "成本回填", "done"),
      issue("PEN-247", "红线单", "done", otherCompanyId),
    ]);
    const svc = releaseTrainService(db, { releasesDir: dir });
    const now = new Date("2026-11-30T00:40:00Z");

    const report = await svc.report(companyId, { readCondition: sql<boolean>`true`, now });
    expect(report.available).toBe(true);
    expect(report.rollCallFrom).toBe("pc-2026.11.30-00");
    expect(report.nextTrain).toMatchObject({ version: "pc-2026.11.30-08", tickets: ["PEN-256", "PEN-162"] });
    expect(report.tickets.map((ticket) => ticket.identifier).sort()).toEqual(["PEN-162", "PEN-183", "PEN-256"]);
    expect(report.tickets.find((ticket) => ticket.identifier === "PEN-162")).toMatchObject({ title: "项目活动", status: "blocked" });
    expect(report.recentTrains.map((run) => [run.version, run.tickets])).toEqual([
      ["pc-2026.11.30-00", ["PEN-246"]],
      ["pc-2026.11.29-16", ["PEN-154"]],
      ["pc-2026.11.28-16", []],
    ]);

    const hidden = await svc.report(companyId, { readCondition: sql<boolean>`false`, now });
    expect(hidden.available).toBe(false);
    expect(hidden.tickets).toEqual([]);

    const other = await svc.report(otherCompanyId, { readCondition: sql<boolean>`true`, now });
    expect(other.tickets.map((ticket) => ticket.identifier)).toEqual(["PEN-247"]);
  });

  it("is unavailable without a release dir", async () => {
    const svc = releaseTrainService(db, { releasesDir: path.join(dir, "missing") });
    const report = await svc.report(randomUUID(), { readCondition: sql<boolean>`true` });
    expect(report).toMatchObject({ available: false, tickets: [], recentTrains: [] });
  });
});
