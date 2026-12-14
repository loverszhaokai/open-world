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
  TRAIN_HOURS,
  versionDepartsAt,
  versionFor,
  type RollCallEntry,
} from "../services/release-train.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// Trimmed copies of releases/ as of pc-2026.11.30-00 (PEN-460), with PEN-462's
// 17:00 red-line train (PEN-183 / PEN-247 moved to -17).
const QUEUE = `# 发车点名
#   @班次 = 最早哪一班上车
PEN-225  @pc-2026.11.28-16  # @45a3b2ce0f
PEN-256  @pc-2026.11.30-08  # @de018e9972；顺延
PEN-162  @pc-2026.11.30-08  # @13f689374f
PEN-183  @pc-2026.11.30-17  # auth 红线专班
PEN-452  @pc-2026.12.01-00  # @bf441f4c0b，三张合一
PEN-224  @pc-2026.12.01-08  needs=PEN-183  # base 是 PEN-183
# PEN-394 已并入 PEN-452（PEN-456）：随 PEN-452 一起上。原行：PEN-394  @pc-2026.12.01-00
PEN-247  @pc-2026.12.02-17  # migration+auth 红线专班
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
  { issue: "PEN-183", head: "9ad2aa3ef8937", eligible: false, reason: "排在 pc-2026.11.30-17 班", source: "in_review", inBase: false, declaredRedlineHits: ["auth"] },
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
    expect(queue.entries.get("PEN-183")?.slot).toBe("pc-2026.11.30-17");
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
    expect(get("pc-2026.11.29-16")).toMatchObject({
      outcome: "shipped", tickets: ["PEN-154"], deferred: [{ issue: "PEN-256", reason: "本班是红线项 PEN-154 单独一班" }],
    });
    expect(get("pc-2026.11.24-08").deferred).toEqual([{ issue: "PEN-246", reason: "红线 migration auth data-delete，08 班不带" }]);
    expect(get("pc-2026.11.30-00").deferred).toEqual([]);
  });

  it("reads train.sh's per-ticket deferrals", () => {
    expect(parseDeferred("空车（候选都被顺延；顺延 PEN-1: 红线 auth，普通班不带，排 17:00 红线专班; PEN-2: 超出每班上限 5 张; ）"))
      .toEqual([
        { issue: "PEN-1", reason: "红线 auth，普通班不带，排 17:00 红线专班" },
        { issue: "PEN-2", reason: "超出每班上限 5 张" },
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

// PEN-473 的按需加开班。这五班是 2026-12-09 ～ 12-11 真跑过的（releases/pc-2026.12.*），
// train.sh:87 的 ver 正则收任意整点，所以它们和固定班一样是真的发车（PEN-1881）。
const EXTRA_TRAINS = ["pc-2026.12.09-21", "pc-2026.12.10-01", "pc-2026.12.10-03", "pc-2026.12.10-09", "pc-2026.12.11-20"];
const EXTRA_ROW = "| pc-2026.12.11-20 | PEN-1689 | PEN-1689@b6c2842131 | typecheck ✅ smoke ✅；回滚 rollback.sh pc-2026.12.11-20 | 2026-12-11 20:23 UTC | 72ba4810cb | 无红线 |\n";

describe("加开班（PEN-473 extra trains）", () => {
  it("reads any whole hour the way train.sh does, and the four fixed hours unchanged", () => {
    expect(versionDepartsAt("pc-2026.12.11-20")).toEqual(new Date("2026-12-11T20:00:00.000Z"));
    expect(EXTRA_TRAINS.filter((version) => versionDepartsAt(version) === null)).toEqual([]);
    // 旧路径：00 / 08 / 16 普通班 + 17 红线专班一个不少、一字不变。
    expect(TRAIN_HOURS.map((hour) => versionDepartsAt(`pc-2026.12.11-${String(hour).padStart(2, "0")}`))).toEqual([
      new Date("2026-12-11T00:00:00.000Z"),
      new Date("2026-12-11T08:00:00.000Z"),
      new Date("2026-12-11T16:00:00.000Z"),
      new Date("2026-12-11T17:00:00.000Z"),
    ]);
    // 和 train.sh 一样挡住越界 / 不是两位整点的，以及车外上线那种行。
    expect(versionDepartsAt("pc-2026.12.11-24")).toBeNull();
    expect(versionDepartsAt("pc-2026.12.11-7")).toBeNull();
    expect(versionDepartsAt("hotfix-2026.11.26-2243（车外）")).toBeNull();
  });

  it("keeps the extra train's RELEASES.md row, so what it shipped stops showing as waiting", () => {
    const runs = parseReleasesTable(`${RELEASES}${EXTRA_ROW}`);
    expect(runs.map((run) => run.version)).toEqual([
      "pc-2026.11.23-08", "pc-2026.11.24-00", "pc-2026.11.24-08", "pc-2026.11.28-08",
      "pc-2026.11.28-16", "pc-2026.11.29-16", "pc-2026.11.30-00", "pc-2026.12.11-20",
    ]);
    expect(runs.at(-1)).toMatchObject({
      version: "pc-2026.12.11-20", outcome: "shipped", tickets: ["PEN-1689"], commit: "72ba4810cb",
      departsAt: "2026-12-11T20:00:00.000Z", deployedAt: "2026-12-11T20:23:00.000Z", deferred: [],
    });

    // 卡片把加开班读丢的后果：PEN-1689 明明上线了，还挂在「已审未上线」里，运力看着比实际紧。
    const queue = parseQueue(`${QUEUE}PEN-1689  @pc-2026.12.11-16\n`);
    expect(byId(forecast("2026-12-11T21:00:00Z", { runs, queue })).has("PEN-1689")).toBe(false);
  });

  it("slots a running extra train in by departure, taking the fixed train it brings forward", () => {
    const queue = parseQueue(`${QUEUE}PEN-1689  @pc-2026.12.12-00\n`);
    const result = forecast("2026-12-11T20:10:00Z", { queue, trainDirs: new Set(["pc-2026.12.11-20"]) });
    // 17 班是「发了车、还没写 RELEASES.md 行」的那种，20:00 的加开班排在它后面、12-12 00 前面。
    expect(result.upcoming.slice(0, 3).map((slot) => [slot.version, slot.running, slot.redline])).toEqual([
      ["pc-2026.12.11-17", false, true],
      ["pc-2026.12.11-20", true, false],
      ["pc-2026.12.12-00", false, false],
    ]);
    // 加开班提前发的是 12-12 00 班，所以 @pc-2026.12.12-00 的单跟着它走
    // （train_lib.extra_gate 的 TRAIN_SLOT_CAP = next_fixed(now, (0, 8, 16))）。
    expect(result.upcoming[1]!.tickets).toContain("PEN-1689");
    expect(byId(result).get("PEN-1689")).toMatchObject({ state: "scheduled", version: "pc-2026.12.11-20" });
    // 加开班不带红线：PEN-183 还是只上 17:00 专班。
    expect(result.upcoming[1]!.tickets).not.toContain("PEN-183");
    expect(byId(result).get("PEN-183")).toMatchObject({ state: "scheduled", version: "pc-2026.12.11-17" });

    // 没有 train dir（= 这班压根没起）就不该凭空多出一班，PEN-1689 顺延回固定班。
    const noDir = forecast("2026-12-11T20:10:00Z", { queue });
    expect(noDir.upcoming.map((slot) => slot.version)).not.toContain("pc-2026.12.11-20");
    expect(byId(noDir).get("PEN-1689")).toMatchObject({ state: "scheduled", version: "pc-2026.12.12-00" });
  });
});

describe("forecastTrains", () => {
  it("reproduces QUEUE after PEN-462: 08 plain, red line on the 17:00 train, then 452, then 224 after 183", () => {
    const result = forecast("2026-11-30T00:40:00Z");
    expect(result.upcoming).toHaveLength(12);
    expect(result.upcoming.slice(0, 7).map((slot) => [slot.version, slot.tickets, slot.redline])).toEqual([
      ["pc-2026.11.30-08", ["PEN-256", "PEN-162"], false],
      ["pc-2026.11.30-16", [], false],
      ["pc-2026.11.30-17", ["PEN-183"], true],
      ["pc-2026.12.01-00", ["PEN-452"], false],
      ["pc-2026.12.01-08", ["PEN-224"], false],
      ["pc-2026.12.01-16", [], false],
      ["pc-2026.12.01-17", [], true],
    ]);
    const tickets = byId(result);
    expect(tickets.has("PEN-225")).toBe(false); // shipped 11-28-16
    expect(tickets.has("PEN-246")).toBe(false); // shipped 11-30-00
    expect(tickets.has("PEN-500")).toBe(false); // just a comment mentioning DELIVERY
    expect(tickets.get("PEN-247")).toMatchObject({ state: "blocked", note: "缺 APPROVED df306ff09a" });
    expect(tickets.get("PEN-222")).toMatchObject({ state: "not_queued" });
    expect(tickets.get("PEN-223")).toMatchObject({ state: "blocked", note: "DELIVERY 脚本读不出（要 branch: / head: 两行）" });
    expect(tickets.get("PEN-394")).toMatchObject({ state: "merged", version: "pc-2026.12.01-00", note: "并入 PEN-452，跟它一起上" });
    expect(tickets.get("PEN-183")).toMatchObject({ state: "scheduled", version: "pc-2026.11.30-17", note: null });
  });

  it("caps plain tickets at 5 per train and pushes the overflow to the next plain one", () => {
    const extra = ["PEN-601", "PEN-602", "PEN-603", "PEN-604"].map((ident) => `${ident}  @pc-2026.11.30-08\n`).join("");
    const result = forecast("2026-11-30T00:40:00Z", { queue: parseQueue(`${QUEUE}${extra}`) });
    expect(result.upcoming[0]!.tickets).toEqual(["PEN-256", "PEN-162", "PEN-601", "PEN-602", "PEN-603"]);
    expect(byId(result).get("PEN-604")).toMatchObject({
      state: "scheduled", version: "pc-2026.11.30-16", unverified: true,
      note: "QUEUE 行是上一班点名之后加的，DELIVERY / APPROVED 发车时才核对",
    });
  });

  it("puts a red line only on the 17:00 train, alone, and holds an uncleared one", () => {
    const rollCall = ROLL_CALL.map((entry) =>
      entry.issue === "PEN-183" ? { ...entry, reason: "排在 pc-2026.11.30-08 班" } : entry);
    const queue = parseQueue(QUEUE.replace("PEN-183  @pc-2026.11.30-17", "PEN-183  @pc-2026.11.30-08"));
    const cleared = byId(forecast("2026-11-30T00:40:00Z", { rollCall, queue }));
    expect(cleared.get("PEN-183")?.version).toBe("pc-2026.11.30-17");
    expect(cleared.get("PEN-183")?.note).toBe("QUEUE 写的是 pc-2026.11.30-08，那班已过或排满，顺延");

    const twoRed = forecast("2026-11-30T00:40:00Z", {
      queue: parseQueue(`${QUEUE}PEN-602  @pc-2026.11.30-17\n`),
      rollCall: [...ROLL_CALL, { issue: "PEN-602", head: "aaaaaaaaaa", eligible: true, source: "queue", inBase: false, declaredRedlineHits: ["deps"] }],
      allowRedline: new Map([...parseAllowRedline(ALLOW), ["PEN-602", ["aaaaaaaaaa"]]]),
    });
    expect(byId(twoRed).get("PEN-602")).toMatchObject({ state: "scheduled", version: "pc-2026.12.01-17" });

    const held = byId(forecast("2026-11-30T00:40:00Z", { allowRedline: new Map() }));
    expect(held.get("PEN-183")).toMatchObject({ state: "blocked", version: null });
    expect(held.get("PEN-224")).toMatchObject({ state: "waiting", note: "等 PEN-183 先上线" });
  });

  // PEN-1857: @slot is the earliest train a ticket may board, so a red-line train with nothing it
  // can carry pulls the next cleared red-line ticket forward (train_lib.pull_up) instead of running
  // empty. One per train, cleared only, parking spots excluded, and nobody lands later than before.
  describe("pulls a cleared red line forward onto an empty red-line train", () => {
    // PEN-183 already rides 11-30-17, so 12-01-17 is the first red-line train that would run empty.
    const redline = (ident: string, head: string, slot: string, extra = "") => ({
      queue: `${QUEUE}${ident}  @${slot}${extra ? `  ${extra}` : ""}\n`,
      roll: { issue: ident, head, eligible: true, source: "queue", inBase: false, declaredRedlineHits: ["deps"] } as RollCallEntry,
    });
    const run = (
      parts: { queue: string; roll: RollCallEntry }[],
      allow: [string, string[]][],
      queueText?: string,
    ) => forecast("2026-11-30T00:40:00Z", {
      queue: parseQueue(queueText ?? `${QUEUE}${parts.map((p) => p.queue.slice(QUEUE.length)).join("")}`),
      rollCall: [...ROLL_CALL, ...parts.map((p) => p.roll)],
      allowRedline: new Map([...parseAllowRedline(ALLOW), ...allow]),
    });

    it("takes the next cleared ticket, leaves everyone else on their own train", () => {
      const a = redline("PEN-701", "aaaaaaaaaa", "pc-2026.12.03-17");
      const b = redline("PEN-702", "bbbbbbbbbb", "pc-2026.12.02-17");
      const result = run([a, b], [["PEN-701", ["aaaaaaaaaa"]], ["PEN-702", ["bbbbbbbbbb"]]]);
      // 12-01-17 was empty: the earliest-slotted cleared ticket (PEN-702 @12-02-17) comes forward,
      // PEN-701 keeps its own 12-03-17 — nothing is pushed back.
      expect(result.upcoming.filter((slot) => slot.redline).map((slot) => [slot.version, slot.tickets]))
        .toEqual([
          ["pc-2026.11.30-17", ["PEN-183"]],
          ["pc-2026.12.01-17", ["PEN-702"]],
          ["pc-2026.12.02-17", ["PEN-701"]],
        ]);
      expect(byId(result).get("PEN-702")).toMatchObject({
        state: "scheduled",
        version: "pc-2026.12.01-17",
        note: "QUEUE 写的是 pc-2026.12.02-17，这班之前的 17 红线专班空车，提前到 pc-2026.12.01-17（一班仍一张）",
      });
      // Baseline: no pull-up means 12-01-17 runs empty and both keep their QUEUE slot.
      const plain = run([a, b], []);
      expect(plain.upcoming.filter((slot) => slot.redline).map((slot) => slot.tickets))
        .toEqual([["PEN-183"], [], []]);
    });

    // The train breaks a same-slot tie by PEN-1880 wait time (train_lib.pullup_rank, which
    // explicitly refuses 行序即优先级). The forecast can't read a clearance time, so it approximates
    // with QUEUE line order — this pins the mirror's approximation, not the train's rule, and the
    // two can name different tickets once one slot holds two cleared candidates.
    it("breaks a same-slot tie by QUEUE line order (mirror approximation, not the train's rule)", () => {
      const first = redline("PEN-703", "cccccccccc", "pc-2026.12.04-17");
      const second = redline("PEN-704", "dddddddddd", "pc-2026.12.04-17");
      const result = run([first, second], [["PEN-703", ["cccccccccc"]], ["PEN-704", ["dddddddddd"]]]);
      expect(result.upcoming.find((slot) => slot.version === "pc-2026.12.01-17")?.tickets).toEqual(["PEN-703"]);
      expect(result.upcoming.find((slot) => slot.version === "pc-2026.12.02-17")?.tickets).toEqual(["PEN-704"]);
    });

    it("leaves an uncleared one, a parked one and a plain one where they are", () => {
      const uncleared = redline("PEN-705", "eeeeeeeeee", "pc-2026.12.03-17");
      expect(run([uncleared], []).upcoming.find((slot) => slot.version === "pc-2026.12.01-17")?.tickets).toEqual([]);
      expect(byId(run([uncleared], [])).get("PEN-705")).toMatchObject({ state: "blocked", version: null });

      const parked = redline("PEN-706", "ffffffffff", "pc-2099.12.31-00");
      const parkedResult = run([parked], [["PEN-706", ["ffffffffff"]]]);
      expect(parkedResult.upcoming.find((slot) => slot.version === "pc-2026.12.01-17")?.tickets).toEqual([]);
      expect(byId(parkedResult).get("PEN-706")?.version).toBeNull();

      // PEN-224 is a plain ticket queued for 12-01-08; the red-line train must not take it.
      expect(run([], []).upcoming.find((slot) => slot.version === "pc-2026.12.01-17")?.tickets).toEqual([]);
    });

    it("does not pull up a ticket still waiting on needs=, or one another ticket folded into", () => {
      const needs = redline("PEN-707", "7777777777", "pc-2026.12.03-17", "needs=PEN-452");
      const waiting = run([needs], [["PEN-707", ["7777777777"]]]);
      // PEN-452 rides 12-01-00, before 12-01-17, so the pull-up is only blocked on the empty 11-30-17... which
      // PEN-183 already has. The first red-line train after PEN-452 lands may take it.
      expect(waiting.upcoming.find((slot) => slot.version === "pc-2026.12.01-17")?.tickets).toEqual(["PEN-707"]);
      const early = redline("PEN-708", "8888888888", "pc-2026.12.03-17", "needs=PEN-247");
      // PEN-247 has no APPROVED, so it never ships inside the horizon: PEN-708 stays put.
      const held = run([early], [["PEN-708", ["8888888888"]]]);
      expect(held.upcoming.filter((slot) => slot.redline).map((slot) => slot.tickets)).toEqual([["PEN-183"], [], []]);
      expect(byId(held).get("PEN-708")).toMatchObject({ state: "waiting", note: "等 PEN-247 先上线" });

      // PEN-710 folded into PEN-709, so PEN-709 keeps its own 12-02-17 instead of being pulled up to 12-01-17.
      const host = redline("PEN-709", "9999999999", "pc-2026.12.02-17");
      const folded = run([host], [["PEN-709", ["9999999999"]]],
        `${QUEUE}PEN-709  @pc-2026.12.02-17\n# PEN-710 已并入 PEN-709（PEN-831）。原行：PEN-710  @pc-2026.12.02-17\n`);
      expect(folded.upcoming.find((slot) => slot.version === "pc-2026.12.01-17")?.tickets).toEqual([]);
      expect(byId(folded).get("PEN-709")).toMatchObject({ state: "scheduled", version: "pc-2026.12.02-17", note: null });
      expect(byId(folded).get("PEN-710")).toMatchObject({ state: "merged", version: "pc-2026.12.02-17" });
      // Without the fold it would have come forward to the empty 12-01-17.
      expect(run([host], [["PEN-709", ["9999999999"]]]).upcoming
        .find((slot) => slot.version === "pc-2026.12.01-17")?.tickets).toEqual(["PEN-709"]);
    });

    // A 已并入 comment stays in QUEUE forever, so a host whose folded ticket has already shipped is
    // no longer carrying anything — train_lib recomputes the fold every run and pulls the host up.
    // The forecast has to agree, or it understates the train (r1, review ③-4).
    it("pulls up a host whose folded ticket already shipped", () => {
      const host = redline("PEN-711", "1111111111", "pc-2026.12.02-17");
      const shippedFold = run([host], [["PEN-711", ["1111111111"]]],
        `${QUEUE}PEN-711  @pc-2026.12.02-17\n# PEN-182 已并入 PEN-711（PEN-182 随 pc-2026.11.24-00 上线）\n`);
      expect(shippedFold.upcoming.find((slot) => slot.version === "pc-2026.12.01-17")?.tickets).toEqual(["PEN-711"]);
    });

    // PEN-1857 opt-out: some clearance cards name the train itself (PEN-1102's card 900d9274 ③
    // 「只排 pc-2026.12.13-17 单独一班」). `pin` on the QUEUE line says `@slot` is exact, not an
    // earliest, so the pull-up has to leave it where the card put it.
    it("does not pull up a ticket whose QUEUE line says pin", () => {
      const pinned = redline("PEN-712", "1212121212", "pc-2026.12.02-17", "pin");
      const held = run([pinned], [["PEN-712", ["1212121212"]]]);
      expect(held.upcoming.filter((slot) => slot.redline).map((slot) => [slot.version, slot.tickets])).toEqual([
        ["pc-2026.11.30-17", ["PEN-183"]],
        ["pc-2026.12.01-17", []],
        ["pc-2026.12.02-17", ["PEN-712"]],
      ]);
      expect(byId(held).get("PEN-712")).toMatchObject({ state: "scheduled", version: "pc-2026.12.02-17", note: null });
      // The same ticket without `pin` comes forward — the token is the only thing holding it.
      const free = redline("PEN-712", "1212121212", "pc-2026.12.02-17");
      expect(run([free], [["PEN-712", ["1212121212"]]]).upcoming
        .find((slot) => slot.version === "pc-2026.12.01-17")?.tickets).toEqual(["PEN-712"]);
    });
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
    const runs = parseReleasesTable(`${RELEASES}| pc-2026.12.01-00 | PEN-452 | x | typecheck ✅ | 2026-12-01 00:25 UTC | 1234567890 | 无红线 |\n`);
    expect(byId(forecast("2026-12-01T01:00:00Z", { runs })).has("PEN-394")).toBe(false);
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
    expect(issueTrainStatus(state(), "PEN-246")).toMatchObject({
      state: "shipped", version: "pc-2026.11.30-00", deployedAt: "2026-11-30T00:24:00.000Z", commit: "0175aa608e",
    });
  });

  it("gives the forecast train and the last time train.sh deferred it", () => {
    expect(issueTrainStatus(state(), "PEN-256")).toMatchObject({
      state: "scheduled", version: "pc-2026.11.30-08", departsAt: "2026-11-30T08:00:00.000Z",
      lastDeferred: { version: "pc-2026.11.29-16", reason: "本班是红线项 PEN-154 单独一班" },
    });
    expect(issueTrainStatus(state(), "PEN-183")).toMatchObject({ state: "scheduled", version: "pc-2026.11.30-17", redline: ["auth"] });
  });

  it("uses train_lib's roll-call reason when it isn't on a train", () => {
    expect(issueTrainStatus(state(), "PEN-247")).toMatchObject({ state: "blocked", note: "缺 APPROVED df306ff09a" });
    expect(issueTrainStatus(state(), "PEN-223")).toMatchObject({ state: "blocked", note: "DELIVERY 脚本读不出（要 branch: / head: 两行）" });
    expect(issueTrainStatus(state(), "PEN-222")).toMatchObject({ state: "not_queued" });
    expect(issueTrainStatus(state(), "PEN-224")).toMatchObject({ state: "scheduled", needs: ["PEN-183"], version: "pc-2026.12.01-08" });
  });

  it("follows a folded-in ticket to the train of the one it went with", () => {
    expect(issueTrainStatus(state(), "PEN-394")).toMatchObject({ state: "merged", version: "pc-2026.12.01-00", note: "并入 PEN-452，跟它一起上" });
    const shipped = state(parseReleasesTable(`${RELEASES}| pc-2026.12.01-00 | PEN-452 | x | typecheck ✅ | 2026-12-01 00:25 UTC | 1234567890 | 无红线 |\n`));
    expect(issueTrainStatus(shipped, "PEN-394")).toMatchObject({
      state: "shipped", version: "pc-2026.12.01-00", commit: "1234567890", note: "并入 PEN-452，跟它一起上的",
    });
  });

  it("is none for a ticket the train has never seen", () => {
    expect(issueTrainStatus(state(), "PEN-999")).toMatchObject({ state: "none", version: null, note: null });
    expect(issueTrainStatus(state(), "PEN-500").state).toBe("none");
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

  it("gives one readable ticket its train line, and nothing for another company's or a hidden one", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Penguins", issuePrefix: "PEN" },
      { id: otherCompanyId, name: "Other", issuePrefix: "OTH" },
    ]);
    await db.insert(issues).values([
      { id: randomUUID(), companyId, identifier: "PEN-256", title: "额度账本", status: "in_review" },
      { id: randomUUID(), companyId: otherCompanyId, identifier: "PEN-247", title: "红线单", status: "done" },
    ]);
    const svc = releaseTrainService(db, { releasesDir: dir });
    const now = new Date("2026-11-30T00:40:00Z");
    const open = { readCondition: sql<boolean>`true`, now };

    expect(await svc.issueStatus(companyId, "PEN-256", open)).toMatchObject({
      available: true, state: "scheduled", version: "pc-2026.11.30-08", rollCallFrom: "pc-2026.11.30-00",
    });
    expect(await svc.issueStatus(companyId, "PEN-247", open)).toMatchObject({ available: false, state: "none", note: null });
    expect(await svc.issueStatus(companyId, "PEN-256", { readCondition: sql<boolean>`false`, now }))
      .toMatchObject({ available: false, state: "none" });
    expect(await loadTrainState(path.join(dir, "missing"), now)).toBeNull();
  });

  it("is unavailable without a release dir", async () => {
    const svc = releaseTrainService(db, { releasesDir: path.join(dir, "missing") });
    const report = await svc.report(randomUUID(), { readCondition: sql<boolean>`true` });
    expect(report).toMatchObject({ available: false, tickets: [], recentTrains: [] });
  });
});
