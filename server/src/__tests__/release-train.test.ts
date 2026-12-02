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
  issueTrainStatus,
  loadTrainState,
  parseAllowRedline,
  parseDeferred,
  parseQueue,
  parseReleasesTable,
  releaseTrainService,
  versionFor,
  type RollCallEntry,
} from "../services/release-train.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// Trimmed sample release-train files as of pc-2026.11.30-00, including the
// 17:00 red-line train.
const QUEUE = `# 发车点名
#   @班次 = 最早哪一班上车
ACME-225  @pc-2026.11.28-16  # @45a3b2ce0f
ACME-256  @pc-2026.11.30-08  # @de018e9972；顺延
ACME-162  @pc-2026.11.30-08  # @13f689374f
ACME-183  @pc-2026.11.30-17  # auth 红线专班
ACME-452  @pc-2026.12.01-00  # @bf441f4c0b，三张合一
ACME-224  @pc-2026.12.01-08  needs=ACME-183  # base 是 ACME-183
# ACME-394 已并入 ACME-452：随 ACME-452 一起上。原行：ACME-394  @pc-2026.12.01-00
ACME-247  @pc-2026.12.02-17  # migration+auth 红线专班
`;

const ALLOW = `# 已放行的红线项
ACME-246 e9e5daa87e  # board 11-24
ACME-183 9ad2aa3ef8  # board, release officer
`;

const RELEASES = `# Paperclip 发布车版本日志

| 版本 | 上车 issue | approved_sha | 门禁 / 测试结果 | 上线时间 | commit | 红线 |
|---|---|---|---|---|---|---|
| pc-2026.11.23-08 | — | — | 未发车·没有跑（train.sh 无定时触发） | 未上线 | 线上仍 a80c7bcd70 | — |
| pc-2026.11.24-00 | ACME-182, ACME-183（顺延） | x | 【已被下一行取代】未发车 | 未上线 | 线上仍 a80c7bcd70 | — |
| pc-2026.11.24-00 | ACME-182 | ACME-182@a848223d3f | typecheck ✅ | 2026-11-24 02:36 UTC | b8b6311f33 | 无红线 |
| pc-2026.11.24-08 | — | — | 空车（候选都被顺延；顺延 ACME-246: 红线 migration auth data-delete，08 班不带; ） | — | — | 无红线 |
| hotfix-2026.11.26-2243（车外） | ACME-268 | c3af2d500d | 车外上线 | 2026-11-26 22:43 UTC | beda53b5f5 | 无红线 |
| pc-2026.11.28-08 | — | — | 空车（load 2.41 / mem 107G / disk 86G） | — | — | 无红线 |
| pc-2026.11.28-16 | ACME-255, ACME-225 | x | typecheck ✅ | 2026-11-28 16:31 UTC | 962133ca66 | 无红线 |
| pc-2026.11.29-16 | ACME-154 | ACME-154@6ca68ad8c6 | typecheck ✅；顺延 ACME-256: 本班是红线项 ACME-154 单独一班; | 2026-11-29 16:25 UTC | d9ee9d160a | 已确认：ACME-154 auth |
| pc-2026.11.30-00 | ACME-246 | ACME-246@e9e5daa87e | typecheck ✅ | 2026-11-30 00:24 UTC | 0175aa608e | 已确认 |
`;

const ROLL_CALL: RollCallEntry[] = [
  { issue: "ACME-256", head: "de018e9972043b", eligible: false, reason: "排在 pc-2026.11.30-08 班", source: "in_review", inBase: false, declaredRedlineHits: [] },
  { issue: "ACME-246", head: "e9e5daa87e", eligible: true, reason: null, source: "in_review", inBase: false, declaredRedlineHits: ["migration"] },
  { issue: "ACME-224", head: "1bf515e01c7b", eligible: false, reason: "排在 pc-2026.12.01-08 班", source: "in_review", inBase: false, declaredRedlineHits: [] },
  { issue: "ACME-183", head: "9ad2aa3ef8937", eligible: false, reason: "排在 pc-2026.11.30-17 班", source: "in_review", inBase: false, declaredRedlineHits: ["auth"] },
  { issue: "ACME-162", head: "13f689374f", eligible: false, reason: "排在 pc-2026.11.30-08 班", source: "queue", inBase: false, declaredRedlineHits: [] },
  { issue: "ACME-452", head: "bf441f4c0b", eligible: false, reason: "排在 pc-2026.12.01-00 班", source: "queue", inBase: false, declaredRedlineHits: [] },
  { issue: "ACME-247", head: "df306ff09abe", eligible: false, reason: "no APPROVED for head df306ff09abe881b (approved: none)", source: "queue", inBase: false, declaredRedlineHits: ["auth", "migration"] },
  { issue: "ACME-225", head: "45a3b2ce0f", eligible: true, source: "queue", inBase: true, declaredRedlineHits: [] },
  { issue: "ACME-222", head: "10065dc6c3", eligible: false, reason: "没点名（不是 in_review→上线官，也不在 QUEUE）", source: "sweep", inBase: null, declaredRedlineHits: [] },
  { issue: "ACME-223", head: null, eligible: false, looseDelivery: true, reason: "DELIVERY 脚本读不出（要 branch: / head: 两行）", source: "sweep" },
  { issue: "ACME-500", head: null, eligible: false, reason: "no DELIVERY block", source: "sweep" },
  { issue: "ACME-394", head: "164f2ba1f7", eligible: false, reason: "没点名（不是 in_review→上线官，也不在 QUEUE）", source: "sweep", inBase: false, declaredRedlineHits: [] },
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
    expect(queue.entries.get("ACME-224")).toMatchObject({ slot: "pc-2026.12.01-08", needs: ["ACME-183"] });
    expect(queue.entries.get("ACME-452")?.slot).toBe("pc-2026.12.01-00");
    expect(queue.entries.get("ACME-183")?.slot).toBe("pc-2026.11.30-17");
    expect(queue.entries.has("ACME-394")).toBe(false);
    expect(queue.mergedInto.get("ACME-394")).toBe("ACME-452");
  });

  it("parses ALLOW_REDLINE, skipping the header", () => {
    expect(parseAllowRedline(ALLOW)).toEqual(new Map([["ACME-246", ["e9e5daa87e"]], ["ACME-183", ["9ad2aa3ef8"]]]));
  });

  it("keeps the last row per train, skips off-train rows and cuts the empty / not-run reason", () => {
    const runs = parseReleasesTable(RELEASES);
    expect(runs.map((run) => run.version)).toEqual([
      "pc-2026.11.23-08", "pc-2026.11.24-00", "pc-2026.11.24-08", "pc-2026.11.28-08",
      "pc-2026.11.28-16", "pc-2026.11.29-16", "pc-2026.11.30-00",
    ]);
    const get = (version: string) => runs.find((run) => run.version === version)!;
    expect(get("pc-2026.11.24-00")).toMatchObject({
      outcome: "shipped", tickets: ["ACME-182"], commit: "b8b6311f33", deployedAt: "2026-11-24T02:36:00.000Z",
    });
    expect(get("pc-2026.11.24-08")).toMatchObject({
      outcome: "empty", tickets: [], reason: "候选都被顺延：ACME-246: 红线 migration auth data-delete，08 班不带",
    });
    expect(get("pc-2026.11.28-08").reason).toBe("没有可上车的单（load 2.41 / mem 107G / disk 86G）");
    expect(get("pc-2026.11.23-08")).toMatchObject({ outcome: "not_run", reason: "没有跑（train.sh 无定时触发）" });
    expect(get("pc-2026.11.29-16")).toMatchObject({
      outcome: "shipped", tickets: ["ACME-154"], deferred: [{ issue: "ACME-256", reason: "本班是红线项 ACME-154 单独一班" }],
    });
    expect(get("pc-2026.11.24-08").deferred).toEqual([{ issue: "ACME-246", reason: "红线 migration auth data-delete，08 班不带" }]);
    expect(get("pc-2026.11.30-00").deferred).toEqual([]);
  });

  it("reads train.sh's per-ticket deferrals", () => {
    expect(parseDeferred("空车（候选都被顺延；顺延 ACME-1: 红线 auth，普通班不带，排 17:00 红线专班; ACME-2: 超出每班上限 5 张; ）"))
      .toEqual([
        { issue: "ACME-1", reason: "红线 auth，普通班不带，排 17:00 红线专班" },
        { issue: "ACME-2", reason: "超出每班上限 5 张" },
      ]);
    expect(parseDeferred("typecheck ✅ smoke ✅")).toEqual([]);
  });

  it("names the train a moment belongs to", () => {
    expect(versionFor(new Date("2026-11-30T07:59:59Z"))).toBe("pc-2026.11.30-00");
    expect(versionFor(new Date("2026-11-30T16:00:00Z"))).toBe("pc-2026.11.30-16");
    expect(versionFor(new Date("2026-11-30T17:30:00Z"))).toBe("pc-2026.11.30-17");
    expect(versionFor(new Date("2026-11-30T18:00:00Z"))).toBe("pc-2026.11.30-16");
  });
});

describe("forecastTrains", () => {
  it("reproduces QUEUE: 08 plain, red line on the 17:00 train, then 452, then 224 after 183", () => {
    const result = forecast("2026-11-30T00:40:00Z");
    expect(result.upcoming).toHaveLength(12);
    expect(result.upcoming.slice(0, 7).map((slot) => [slot.version, slot.tickets, slot.redline])).toEqual([
      ["pc-2026.11.30-08", ["ACME-256", "ACME-162"], false],
      ["pc-2026.11.30-16", [], false],
      ["pc-2026.11.30-17", ["ACME-183"], true],
      ["pc-2026.12.01-00", ["ACME-452"], false],
      ["pc-2026.12.01-08", ["ACME-224"], false],
      ["pc-2026.12.01-16", [], false],
      ["pc-2026.12.01-17", [], true],
    ]);
    const tickets = byId(result);
    expect(tickets.has("ACME-225")).toBe(false); // shipped 11-28-16
    expect(tickets.has("ACME-246")).toBe(false); // shipped 11-30-00
    expect(tickets.has("ACME-500")).toBe(false); // just a comment mentioning DELIVERY
    expect(tickets.get("ACME-247")).toMatchObject({ state: "blocked", note: "缺 APPROVED df306ff09a" });
    expect(tickets.get("ACME-222")).toMatchObject({ state: "not_queued" });
    expect(tickets.get("ACME-223")).toMatchObject({ state: "blocked", note: "DELIVERY 脚本读不出（要 branch: / head: 两行）" });
    expect(tickets.get("ACME-394")).toMatchObject({ state: "merged", version: "pc-2026.12.01-00", note: "并入 ACME-452，跟它一起上" });
    expect(tickets.get("ACME-183")).toMatchObject({ state: "scheduled", version: "pc-2026.11.30-17", note: null });
  });

  it("caps plain tickets at 5 per train and pushes the overflow to the next plain one", () => {
    const extra = ["ACME-601", "ACME-602", "ACME-603", "ACME-604"].map((ident) => `${ident}  @pc-2026.11.30-08\n`).join("");
    const result = forecast("2026-11-30T00:40:00Z", { queue: parseQueue(`${QUEUE}${extra}`) });
    expect(result.upcoming[0]!.tickets).toEqual(["ACME-256", "ACME-162", "ACME-601", "ACME-602", "ACME-603"]);
    expect(byId(result).get("ACME-604")).toMatchObject({
      state: "scheduled", version: "pc-2026.11.30-16", unverified: true,
      note: "QUEUE 行是上一班点名之后加的，DELIVERY / APPROVED 发车时才核对",
    });
  });

  it("puts a red line only on the 17:00 train, alone, and holds an uncleared one", () => {
    const rollCall = ROLL_CALL.map((entry) =>
      entry.issue === "ACME-183" ? { ...entry, reason: "排在 pc-2026.11.30-08 班" } : entry);
    const queue = parseQueue(QUEUE.replace("ACME-183  @pc-2026.11.30-17", "ACME-183  @pc-2026.11.30-08"));
    const cleared = byId(forecast("2026-11-30T00:40:00Z", { rollCall, queue }));
    expect(cleared.get("ACME-183")?.version).toBe("pc-2026.11.30-17");
    expect(cleared.get("ACME-183")?.note).toBe("QUEUE 写的是 pc-2026.11.30-08，那班已过或排满，顺延");

    const twoRed = forecast("2026-11-30T00:40:00Z", {
      queue: parseQueue(`${QUEUE}ACME-602  @pc-2026.11.30-17\n`),
      rollCall: [...ROLL_CALL, { issue: "ACME-602", head: "aaaaaaaaaa", eligible: true, source: "queue", inBase: false, declaredRedlineHits: ["deps"] }],
      allowRedline: new Map([...parseAllowRedline(ALLOW), ["ACME-602", ["aaaaaaaaaa"]]]),
    });
    expect(byId(twoRed).get("ACME-602")).toMatchObject({ state: "scheduled", version: "pc-2026.12.01-17" });

    const held = byId(forecast("2026-11-30T00:40:00Z", { allowRedline: new Map() }));
    expect(held.get("ACME-183")).toMatchObject({ state: "blocked", version: null });
    expect(held.get("ACME-224")).toMatchObject({ state: "waiting", note: "等 ACME-183 先上线" });
  });

  it("shows the current train as running until its row is written", () => {
    const result = forecast("2026-11-30T08:10:00Z", { trainDirs: new Set(["pc-2026.11.30-08"]) });
    expect(result.upcoming[0]).toMatchObject({ version: "pc-2026.11.30-08", running: true });

    const evening = forecast("2026-11-30T17:20:00Z", { trainDirs: new Set(["pc-2026.11.30-16", "pc-2026.11.30-17"]) });
    expect(evening.upcoming.slice(0, 3).map((slot) => [slot.version, slot.running])).toEqual([
      ["pc-2026.11.30-16", true],
      ["pc-2026.11.30-17", true],
      ["pc-2026.12.01-00", false],
    ]);
  });

  it("counts a folded-in ticket as shipped once the ticket it went with ships", () => {
    const runs = parseReleasesTable(`${RELEASES}| pc-2026.12.01-00 | ACME-452 | x | typecheck ✅ | 2026-12-01 00:25 UTC | 1234567890 | 无红线 |\n`);
    expect(byId(forecast("2026-12-01T01:00:00Z", { runs })).has("ACME-394")).toBe(false);
  });
});

describe("issueTrainStatus", () => {
  const state = (runs = parseReleasesTable(RELEASES)) => {
    const queue = parseQueue(QUEUE);
    const input = {
      now: new Date("2026-11-30T00:40:00Z"), queue, allowRedline: parseAllowRedline(ALLOW),
      runs, rollCall: ROLL_CALL, trainDirs: new Set<string>(),
    };
    return { runs, queue, rollCall: ROLL_CALL, rollCallFrom: "pc-2026.11.30-00", forecast: forecastTrains(input) };
  };

  it("says which train it shipped on", () => {
    expect(issueTrainStatus(state(), "ACME-246")).toMatchObject({
      state: "shipped", version: "pc-2026.11.30-00", deployedAt: "2026-11-30T00:24:00.000Z", commit: "0175aa608e",
    });
  });

  it("gives the forecast train and the last time train.sh deferred it", () => {
    expect(issueTrainStatus(state(), "ACME-256")).toMatchObject({
      state: "scheduled", version: "pc-2026.11.30-08", departsAt: "2026-11-30T08:00:00.000Z",
      lastDeferred: { version: "pc-2026.11.29-16", reason: "本班是红线项 ACME-154 单独一班" },
    });
    expect(issueTrainStatus(state(), "ACME-183")).toMatchObject({ state: "scheduled", version: "pc-2026.11.30-17", redline: ["auth"] });
  });

  it("uses train_lib's roll-call reason when it isn't on a train", () => {
    expect(issueTrainStatus(state(), "ACME-247")).toMatchObject({ state: "blocked", note: "缺 APPROVED df306ff09a" });
    expect(issueTrainStatus(state(), "ACME-223")).toMatchObject({ state: "blocked", note: "DELIVERY 脚本读不出（要 branch: / head: 两行）" });
    expect(issueTrainStatus(state(), "ACME-222")).toMatchObject({ state: "not_queued" });
    expect(issueTrainStatus(state(), "ACME-224")).toMatchObject({ state: "scheduled", needs: ["ACME-183"], version: "pc-2026.12.01-08" });
  });

  it("follows a folded-in ticket to the train of the one it went with", () => {
    expect(issueTrainStatus(state(), "ACME-394")).toMatchObject({ state: "merged", version: "pc-2026.12.01-00", note: "并入 ACME-452，跟它一起上" });
    const shipped = state(parseReleasesTable(`${RELEASES}| pc-2026.12.01-00 | ACME-452 | x | typecheck ✅ | 2026-12-01 00:25 UTC | 1234567890 | 无红线 |\n`));
    expect(issueTrainStatus(shipped, "ACME-394")).toMatchObject({
      state: "shipped", version: "pc-2026.12.01-00", commit: "1234567890", note: "并入 ACME-452，跟它一起上的",
    });
  });

  it("is none for a ticket the train has never seen", () => {
    expect(issueTrainStatus(state(), "ACME-999")).toMatchObject({ state: "none", version: null, note: null });
    expect(issueTrainStatus(state(), "ACME-500").state).toBe("none");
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
      { id: companyId, name: "Acme", issuePrefix: "ACME" },
      { id: otherCompanyId, name: "Other", issuePrefix: "OTH" },
    ]);
    const issue = (identifier: string, title: string, status: string, company = companyId) => ({
      id: randomUUID(), companyId: company, identifier, title, status,
    });
    await db.insert(issues).values([
      issue("ACME-256", "额度账本", "in_review"),
      issue("ACME-162", "项目活动", "blocked"),
      issue("ACME-183", "鉴权", "in_review"),
      issue("ACME-154", "双层报告", "done"),
      issue("ACME-246", "成本回填", "done"),
      issue("ACME-247", "红线单", "done", otherCompanyId),
    ]);
    const svc = releaseTrainService(db, { releasesDir: dir });
    const now = new Date("2026-11-30T00:40:00Z");

    const report = await svc.report(companyId, { readCondition: sql<boolean>`true`, now });
    expect(report.available).toBe(true);
    expect(report.rollCallFrom).toBe("pc-2026.11.30-00");
    expect(report.nextTrain).toMatchObject({ version: "pc-2026.11.30-08", tickets: ["ACME-256", "ACME-162"] });
    expect(report.tickets.map((ticket) => ticket.identifier).sort()).toEqual(["ACME-162", "ACME-183", "ACME-256"]);
    expect(report.tickets.find((ticket) => ticket.identifier === "ACME-162")).toMatchObject({ title: "项目活动", status: "blocked" });
    expect(report.recentTrains.map((run) => [run.version, run.tickets])).toEqual([
      ["pc-2026.11.30-00", ["ACME-246"]],
      ["pc-2026.11.29-16", ["ACME-154"]],
      ["pc-2026.11.28-16", []],
    ]);

    const hidden = await svc.report(companyId, { readCondition: sql<boolean>`false`, now });
    expect(hidden.available).toBe(false);
    expect(hidden.tickets).toEqual([]);

    const other = await svc.report(otherCompanyId, { readCondition: sql<boolean>`true`, now });
    expect(other.tickets.map((ticket) => ticket.identifier)).toEqual(["ACME-247"]);
  });

  it("gives one readable ticket its train line, and nothing for another company's or a hidden one", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Acme", issuePrefix: "ACME" },
      { id: otherCompanyId, name: "Other", issuePrefix: "OTH" },
    ]);
    await db.insert(issues).values([
      { id: randomUUID(), companyId, identifier: "ACME-256", title: "额度账本", status: "in_review" },
      { id: randomUUID(), companyId: otherCompanyId, identifier: "ACME-247", title: "红线单", status: "done" },
    ]);
    const svc = releaseTrainService(db, { releasesDir: dir });
    const now = new Date("2026-11-30T00:40:00Z");
    const open = { readCondition: sql<boolean>`true`, now };

    expect(await svc.issueStatus(companyId, "ACME-256", open)).toMatchObject({
      available: true, state: "scheduled", version: "pc-2026.11.30-08", rollCallFrom: "pc-2026.11.30-00",
    });
    expect(await svc.issueStatus(companyId, "ACME-247", open)).toMatchObject({ available: false, state: "none", note: null });
    expect(await svc.issueStatus(companyId, "ACME-256", { readCondition: sql<boolean>`false`, now }))
      .toMatchObject({ available: false, state: "none" });
    expect(await loadTrainState(path.join(dir, "missing"), now)).toBeNull();
  });

  it("is unavailable without a release dir", async () => {
    const svc = releaseTrainService(db, { releasesDir: path.join(dir, "missing") });
    const report = await svc.report(randomUUID(), { readCondition: sql<boolean>`true` });
    expect(report).toMatchObject({ available: false, tickets: [], recentTrains: [] });
  });
});
