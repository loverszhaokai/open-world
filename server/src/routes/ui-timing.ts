import fs from "node:fs";
import path from "node:path";
import express, { Router } from "express";
import { z } from "zod";
import { readConfigFile } from "../config-file.js";
import { resolveDefaultLogsDir, resolveHomeAwarePath } from "../home-paths.js";
import { logger } from "../middleware/logger.js";
import { assertBoard, assertBoardOrAgent } from "./authz.js";

// Issue-detail "click → render" timings beaconed by the board UI
// (ui/src/lib/issue-detail-performance.ts). Each accepted report becomes one
// `ui_timing_reported` log line and one JSONL row, which the stats route and
// scripts/ui-timing-stats.mjs aggregate into p50/p90.

const MAX_BODY_BYTES = 4 * 1024;
const MAX_LOG_BYTES = 20 * 1024 * 1024;
const MAX_DURATION_MS = 10 * 60_000;
const DEFAULT_STATS_HOURS = 24;

const durationMs = z.number().finite().min(0).max(MAX_DURATION_MS).nullable().optional();
const count = z.number().int().min(0).max(1_000_000).nullable().optional();

export const uiTimingReportSchema = z.object({
  v: z.literal(1),
  kind: z.literal("issue-detail"),
  issueRef: z.string().trim().min(1).max(200),
  issueId: z.string().trim().max(200).nullable().optional(),
  identifier: z.string().trim().max(200).nullable().optional(),
  startSource: z.enum(["click", "navigate", "document", "mount"]),
  cold: z.boolean(),
  hidden: z.boolean().optional(),
  reason: z.enum(["complete", "navigated", "left", "pagehide"]),
  headerMs: durationMs,
  contentMs: durationMs,
  runCount: count,
  commentCount: count,
  ttfbMs: durationMs,
  lcpMs: durationMs,
  // Longest interaction seen up to the report (sent at content paint), so in
  // practice the duration of the click that opened the issue, not page-lifetime INP.
  inpMs: durationMs,
});

export type UiTimingReport = z.infer<typeof uiTimingReportSchema>;

export type UiTimingRecord = UiTimingReport & {
  at: string;
  actorUserId: string | null;
};

export function resolveUiTimingSampleRate(raw = process.env.PAPERCLIP_UI_TIMING_SAMPLE_RATE): number {
  if (raw === undefined || raw.trim() === "") return 1;
  const value = Number(raw);
  if (!Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(0, value));
}

export function resolveUiTimingLogPath(): string {
  const override = process.env.PAPERCLIP_UI_TIMING_LOG?.trim();
  if (override) return resolveHomeAwarePath(override);
  let logDir: string | undefined;
  try {
    logDir = readConfigFile()?.logging?.logDir;
  } catch {
    logDir = undefined;
  }
  return path.join(logDir ? resolveHomeAwarePath(logDir) : resolveDefaultLogsDir(), "ui-timing.jsonl");
}

function parseBody(body: unknown): unknown {
  // sendBeacon posts text/plain so the browser never needs a preflight.
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  }
  return body;
}

function appendRecord(logPath: string, record: UiTimingRecord): void {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  try {
    if (fs.statSync(logPath).size > MAX_LOG_BYTES) fs.renameSync(logPath, `${logPath}.1`);
  } catch {
    // No file yet.
  }
  fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`);
}

const STATS_CACHE_MS = 30_000;
let recordsCache: { logPath: string; readAt: number; records: UiTimingRecord[] } | null = null;

/** Reads are synchronous and up to 2 × 20MB, so reuse them briefly across stats calls. */
function readUiTimingRecordsCached(logPath: string, nowMs: number): UiTimingRecord[] {
  if (recordsCache && recordsCache.logPath === logPath && nowMs - recordsCache.readAt < STATS_CACHE_MS) {
    return recordsCache.records;
  }
  const records = readUiTimingRecords(logPath);
  recordsCache = { logPath, readAt: nowMs, records };
  return records;
}

export function readUiTimingRecords(logPath: string): UiTimingRecord[] {
  const records: UiTimingRecord[] = [];
  for (const file of [`${logPath}.1`, logPath]) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line) as UiTimingRecord);
      } catch {
        // Skip a torn line.
      }
    }
  }
  return records;
}

/** Nearest-rank percentile over an ascending array. */
export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

function summarizeMetric(values: Array<number | null | undefined>) {
  const sorted = values
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value))
    .sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    max: sorted.length > 0 ? sorted[sorted.length - 1]! : null,
  };
}

export function summarizeUiTimings(records: UiTimingRecord[], options: { since?: Date } = {}) {
  const sinceMs = options.since?.getTime() ?? Number.NEGATIVE_INFINITY;
  // Hidden tabs throttle rAF, so their paint timings measure the user being away.
  const usable = records.filter((record) => Date.parse(record.at) >= sinceMs && !record.hidden);
  const group = (rows: UiTimingRecord[]) => ({
    reports: rows.length,
    clickToHeaderMs: summarizeMetric(rows.map((row) => row.headerMs)),
    clickToContentMs: summarizeMetric(rows.map((row) => row.contentMs)),
  });
  const bySource: Record<string, ReturnType<typeof group>> = {};
  for (const source of ["click", "navigate", "document", "mount"] as const) {
    const rows = usable.filter((record) => record.startSource === source);
    if (rows.length > 0) bySource[source] = group(rows);
  }
  return {
    since: options.since?.toISOString() ?? null,
    ...group(usable),
    // Warm = SPA navigation measured from the click; cold = full page load from navigation start.
    warm: group(usable.filter((record) => !record.cold && (record.startSource === "click" || record.startSource === "navigate"))),
    cold: group(usable.filter((record) => record.cold)),
    bySource,
    webVitals: {
      ttfbMs: summarizeMetric(usable.map((row) => row.ttfbMs)),
      lcpMs: summarizeMetric(usable.map((row) => row.lcpMs)),
      inpMs: summarizeMetric(usable.map((row) => row.inpMs)),
    },
    // The log is instance-wide and readable by any board user or agent, so no
    // issue identifiers here; scripts/ui-timing-stats.mjs on the host shows them.
    slowest: [...usable]
      .filter((row) => typeof row.contentMs === "number")
      .sort((a, b) => (b.contentMs ?? 0) - (a.contentMs ?? 0))
      .slice(0, 5)
      .map((row) => ({
        at: row.at,
        startSource: row.startSource,
        headerMs: row.headerMs ?? null,
        contentMs: row.contentMs ?? null,
        runCount: row.runCount ?? null,
        commentCount: row.commentCount ?? null,
      })),
  };
}

export function uiTimingRoutes(options: {
  logPath?: string;
  sampleRate?: number;
  random?: () => number;
  now?: () => Date;
} = {}) {
  const router = Router();
  const logPath = options.logPath ?? resolveUiTimingLogPath();
  const sampleRate = options.sampleRate ?? resolveUiTimingSampleRate();
  const random = options.random ?? Math.random;
  const now = options.now ?? (() => new Date());

  router.post(
    "/telemetry/ui-timing",
    express.text({ type: "text/plain", limit: MAX_BODY_BYTES }),
    (req, res) => {
      assertBoard(req);
      const parsed = uiTimingReportSchema.safeParse(parseBody(req.body));
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid ui timing report" });
        return;
      }
      if (sampleRate <= 0 || random() >= sampleRate) {
        res.status(204).end();
        return;
      }
      const record: UiTimingRecord = {
        ...parsed.data,
        at: now().toISOString(),
        actorUserId: req.actor.type === "board" ? req.actor.userId ?? null : null,
      };
      logger.info({ event: "ui_timing_reported", ...record, sampleRate }, "ui timing reported");
      try {
        appendRecord(logPath, record);
        if (recordsCache?.logPath === logPath) recordsCache = null;
      } catch (error) {
        logger.warn({ err: error, logPath }, "failed to append ui timing record");
      }
      res.status(204).end();
    },
  );

  router.get("/telemetry/ui-timing/stats", (req, res) => {
    assertBoardOrAgent(req);
    const hoursRaw = Number(req.query.hours);
    const hours = Number.isFinite(hoursRaw) && hoursRaw > 0 ? Math.min(hoursRaw, 24 * 90) : DEFAULT_STATS_HOURS;
    const nowMs = now().getTime();
    const since = new Date(nowMs - hours * 3_600_000);
    res.json({ sampleRate, ...summarizeUiTimings(readUiTimingRecordsCached(logPath, nowMs), { since }) });
  });

  return router;
}
