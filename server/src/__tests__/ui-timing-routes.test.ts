import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/index.js";
import {
  percentile,
  readUiTimingRecords,
  resolveUiTimingSampleRate,
  summarizeUiTimings,
  uiTimingRoutes,
  type UiTimingRecord,
} from "../routes/ui-timing.js";

const board = { type: "board", userId: "user-1", source: "session", isInstanceAdmin: true, companyIds: ["c1"] };
const agent = { type: "agent", agentId: "agent-1", companyId: "c1" };

const report = {
  v: 1,
  kind: "issue-detail",
  issueRef: "PEN-1567",
  issueId: "11111111-1111-4111-8111-111111111111",
  identifier: "PEN-1567",
  startSource: "click",
  cold: false,
  hidden: false,
  reason: "complete",
  headerMs: 182.4,
  contentMs: 911.2,
  runCount: 6,
  commentCount: 24,
  ttfbMs: null,
  lcpMs: null,
  inpMs: 48,
};

let dir: string;
let logPath: string;

function createApp(actor: Record<string, unknown>, options: { sampleRate?: number; random?: () => number } = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor as never;
    next();
  });
  app.use("/api", uiTimingRoutes({ logPath, now: () => new Date("2026-12-09T22:00:00.000Z"), ...options }));
  app.use(errorHandler);
  return app;
}

describe("ui timing routes", () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-timing-"));
    logPath = path.join(dir, "logs", "ui-timing.jsonl");
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("accepts a text/plain beacon from the board and appends one JSONL record", async () => {
    const res = await request(createApp(board))
      .post("/api/telemetry/ui-timing")
      .set("Content-Type", "text/plain;charset=UTF-8")
      .send(JSON.stringify(report));

    expect(res.status).toBe(204);
    const records = readUiTimingRecords(logPath);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      ...report,
      at: "2026-12-09T22:00:00.000Z",
      actorUserId: "user-1",
    });
  });

  it("also accepts an application/json body", async () => {
    const res = await request(createApp(board)).post("/api/telemetry/ui-timing").send(report);
    expect(res.status).toBe(204);
    expect(readUiTimingRecords(logPath)).toHaveLength(1);
  });

  it("rejects malformed and out-of-range reports", async () => {
    const app = createApp(board);
    const bad = await request(app).post("/api/telemetry/ui-timing").set("Content-Type", "text/plain").send("{nope");
    expect(bad.status).toBe(400);
    const huge = await request(app)
      .post("/api/telemetry/ui-timing")
      .set("Content-Type", "text/plain")
      .send(JSON.stringify({ ...report, headerMs: 99_999_999 }));
    expect(huge.status).toBe(400);
    expect(readUiTimingRecords(logPath)).toHaveLength(0);
  });

  it("only takes reports from board users", async () => {
    const res = await request(createApp(agent))
      .post("/api/telemetry/ui-timing")
      .set("Content-Type", "text/plain")
      .send(JSON.stringify(report));
    expect(res.status).toBe(403);
  });

  it("drops reports outside the configured sample", async () => {
    const res = await request(createApp(board, { sampleRate: 0.25, random: () => 0.5 }))
      .post("/api/telemetry/ui-timing")
      .set("Content-Type", "text/plain")
      .send(JSON.stringify(report));
    expect(res.status).toBe(204);
    expect(readUiTimingRecords(logPath)).toHaveLength(0);
  });

  it("serves p50 / p90 stats to agents", async () => {
    const app = createApp(board);
    for (const [headerMs, contentMs] of [[100, 400], [200, 800], [300, 1200], [400, 1600]]) {
      await request(app)
        .post("/api/telemetry/ui-timing")
        .set("Content-Type", "text/plain")
        .send(JSON.stringify({ ...report, headerMs, contentMs }));
    }
    const res = await request(createApp(agent)).get("/api/telemetry/ui-timing/stats?hours=1");
    expect(res.status).toBe(200);
    expect(res.body.reports).toBe(4);
    expect(res.body.warm.clickToHeaderMs).toMatchObject({ n: 4, p50: 200, p90: 400 });
    expect(res.body.warm.clickToContentMs).toMatchObject({ n: 4, p50: 800, p90: 1600 });
    expect(res.body.slowest[0]).toMatchObject({ contentMs: 1600, runCount: 6 });
    expect(res.body.slowest[0]).not.toHaveProperty("issue");
  });
});

describe("ui timing summaries", () => {
  const base = { ...report, at: "2026-12-09T21:00:00.000Z", actorUserId: null } as UiTimingRecord;

  it("splits warm and cold loads and ignores hidden tabs and old rows", () => {
    const summary = summarizeUiTimings(
      [
        { ...base, headerMs: 100, contentMs: 300 },
        { ...base, startSource: "document", cold: true, headerMs: 900, contentMs: 2000, lcpMs: 950 },
        { ...base, hidden: true, headerMs: 60_000, contentMs: 60_000 },
        { ...base, at: "2026-12-01T00:00:00.000Z", headerMs: 5, contentMs: 5 },
      ],
      { since: new Date("2026-12-09T00:00:00.000Z") },
    );
    expect(summary.reports).toBe(2);
    expect(summary.warm.clickToContentMs).toMatchObject({ n: 1, p50: 300 });
    expect(summary.cold.clickToHeaderMs).toMatchObject({ n: 1, p50: 900 });
    expect(summary.webVitals.lcpMs).toMatchObject({ n: 1, p50: 950 });
    expect(Object.keys(summary.bySource).sort()).toEqual(["click", "document"]);
  });

  it("uses nearest-rank percentiles", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([10], 90)).toBe(10);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
  });

  it("parses the sample-rate env", () => {
    expect(resolveUiTimingSampleRate(undefined)).toBe(1);
    expect(resolveUiTimingSampleRate("0.2")).toBe(0.2);
    expect(resolveUiTimingSampleRate("7")).toBe(1);
    expect(resolveUiTimingSampleRate("-1")).toBe(0);
    expect(resolveUiTimingSampleRate("abc")).toBe(1);
  });
});
