#!/usr/bin/env node
// p50 / p90 of issue-detail "click → render" timings written by
// POST /api/telemetry/ui-timing (server/src/routes/ui-timing.ts).
//
//   node scripts/ui-timing-stats.mjs <path/to/ui-timing.jsonl> [--hours 24]
//
// The file is <logging.logDir>/ui-timing.jsonl (or PAPERCLIP_UI_TIMING_LOG), as
// resolved by the server; pass it explicitly or set PAPERCLIP_UI_TIMING_LOG.
//
// The running server serves the same numbers at GET /api/telemetry/ui-timing/stats?hours=24.
import fs from "node:fs";

const args = process.argv.slice(2);
const hoursIndex = args.indexOf("--hours");
const hours = hoursIndex >= 0 ? Number(args.splice(hoursIndex, 2)[1]) : 24;
const logPath = args[0] ?? process.env.PAPERCLIP_UI_TIMING_LOG;
if (!logPath) {
  console.error("usage: node scripts/ui-timing-stats.mjs <path/to/ui-timing.jsonl> [--hours 24]");
  process.exit(2);
}
const since = Date.now() - hours * 3_600_000;

const rows = [];
for (const file of [`${logPath}.1`, logPath]) {
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (Date.parse(row.at) >= since && !row.hidden) rows.push(row);
    } catch {}
  }
}

function pct(sorted, p) {
  if (sorted.length === 0) return "-";
  return Math.round(sorted[Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length))) - 1]);
}

function line(label, subset, field) {
  const values = subset.map((row) => row[field]).filter((v) => typeof v === "number").sort((a, b) => a - b);
  console.log(`${label.padEnd(28)} n=${String(values.length).padEnd(5)} p50=${String(pct(values, 50)).padEnd(7)} p90=${pct(values, 90)}`);
}

const warm = rows.filter((row) => !row.cold && (row.startSource === "click" || row.startSource === "navigate"));
const cold = rows.filter((row) => row.cold);
console.log(`${logPath} · last ${hours}h · ${rows.length} reports (hidden tabs excluded)\n`);
line("click → header (warm)", warm, "headerMs");
line("click → content (warm)", warm, "contentMs");
line("load → header (cold)", cold, "headerMs");
line("load → content (cold)", cold, "contentMs");
line("mount → content (no click)", rows.filter((row) => row.startSource === "mount"), "contentMs");
line("LCP (cold)", cold, "lcpMs");
line("nav click duration (inpMs)", rows, "inpMs");

const slowest = rows
  .filter((row) => typeof row.contentMs === "number")
  .sort((a, b) => b.contentMs - a.contentMs)
  .slice(0, 5);
if (slowest.length > 0) {
  console.log("\nslowest to content:");
  for (const row of slowest) {
    console.log(`  ${String(row.identifier ?? row.issueRef).padEnd(12)} ${String(Math.round(row.contentMs)).padStart(6)}ms  ${row.startSource.padEnd(8)} runs=${row.runCount ?? "-"} comments=${row.commentCount ?? "-"}  ${row.at}`);
  }
}
