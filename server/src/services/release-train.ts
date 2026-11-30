import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues } from "@paperclipai/db";
import type {
  ReleaseTrainReport,
  ReleaseTrainRun,
  ReleaseTrainSlot,
  ReleaseTrainTicket,
} from "@paperclipai/shared";
import { resolvePaperclipHomeDir } from "../home-paths.js";

// "发车表" card (PEN-460). Read-only view of the release train files that
// releases/bin/train.sh and train_lib.py write: QUEUE (who boards when),
// ALLOW_REDLINE (cleared red lines), RELEASES.md (one row per train) and the
// newest pc-*/candidates.json (the last roll call: DELIVERY / APPROVED / red
// line per ticket). The forecast replays train.sh's boarding rules; the train
// itself re-checks everything when it departs, so this is a prediction.

export const TRAIN_HOURS = [0, 8, 16] as const;
/** train.sh TRAIN_MAX_PER_SLOT default: at most this many plain tickets per train. */
export const TRAIN_MAX_PER_SLOT = 2;
/** Three days of trains. */
export const TRAIN_HORIZON_SLOTS = 9;
/** pc-train.service TimeoutStartSec: a train without a row this long after departure didn't run. */
const TRAIN_RUNNING_GRACE_MS = 4 * 60 * 60 * 1000;
const RECENT_TRAINS = 3;

const IDENT = /[A-Z]+-\d+/g;
const VERSION = /^pc-(\d{4})\.(\d{2})\.(\d{2})-(00|08|16)$/;

export function resolveReleasesDir(): string {
  const override = process.env.PAPERCLIP_RELEASES_DIR?.trim();
  if (override) return path.resolve(override);
  return path.resolve(resolvePaperclipHomeDir(), "..", "releases");
}

export function versionDepartsAt(version: string): Date | null {
  const m = version.match(VERSION);
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4])));
}

export function versionFor(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const hour = Math.floor(date.getUTCHours() / 8) * 8;
  return `pc-${date.getUTCFullYear()}.${pad(date.getUTCMonth() + 1)}.${pad(date.getUTCDate())}-${pad(hour)}`;
}

export type QueueEntry = { slot: string | null; needs: string[]; line: number };
export type QueueFile = { entries: Map<string, QueueEntry>; mergedInto: Map<string, string> };

/**
 * Same grammar as train_lib.read_queue: `PEN-N [@pc-…] [needs=PEN-M,…] # note`.
 * Comment lines `# PEN-N 已并入 PEN-M …` record a ticket folded into another one.
 */
export function parseQueue(text: string): QueueFile {
  const entries = new Map<string, QueueEntry>();
  const mergedInto = new Map<string, string>();
  text.split(/\r?\n/).forEach((line, index) => {
    const merged = line.match(/^#\s*([A-Z]+-\d+)\s+已并入\s+([A-Z]+-\d+)/);
    if (merged) {
      mergedInto.set(merged[1]!, merged[2]!);
      return;
    }
    const tokens = line.split("#", 1)[0]!.split(/\s+/).filter(Boolean);
    if (tokens.length === 0 || !/^[A-Z]+-\d+$/.test(tokens[0]!)) return;
    const entry = entries.get(tokens[0]!) ?? { slot: null, needs: [], line: index };
    for (const token of tokens.slice(1)) {
      const slot = token.match(/^@(pc-\d{4}\.\d{2}\.\d{2}-(?:00|08|16))$/);
      if (slot) entry.slot = slot[1]!;
      else if (token.startsWith("needs=")) entry.needs.push(...token.slice(6).split(",").filter(Boolean));
    }
    entries.set(tokens[0]!, entry);
  });
  return { entries, mergedInto };
}

/** ALLOW_REDLINE: `PEN-N <sha prefix>  # note`, one cleared sha per ticket line. */
export function parseAllowRedline(text: string): Map<string, string[]> {
  const allowed = new Map<string, string[]>();
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith("#")) continue;
    const [ident, sha] = line.split("#", 1)[0]!.split(/\s+/).filter(Boolean);
    if (!ident || !sha) continue;
    allowed.set(ident, [...(allowed.get(ident) ?? []), sha]);
  }
  return allowed;
}

function cells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

/** Text inside the outermost （…） after `prefix`, without the trailing "; " train.sh leaves. */
function innerReason(result: string, prefix: string): string {
  const rest = result.slice(prefix.length).trim();
  const inner = rest.startsWith("（") && rest.endsWith("）") ? rest.slice(1, -1) : rest;
  return inner.replace(/[;；\s]+$/, "").trim();
}

function runReason(outcome: ReleaseTrainRun["outcome"], result: string): string | null {
  if (outcome === "shipped") return null;
  if (outcome === "not_run") return result.replace(/^未发车[·・]?/, "").trim() || result;
  const inner = innerReason(result, "空车");
  const deferred = inner.match(/[；;]\s*顺延\s*(.+)$/);
  if (deferred) return `候选都被顺延：${deferred[1]!.replace(/[;；\s]+$/, "")}`;
  return inner ? `没有可上车的单（${inner}）` : "没有可上车的单";
}

/** "2026-11-29 08:23 UTC" → Date; anything else (未上线 / —) → null. */
function parseDeployedAt(cell: string): Date | null {
  const m = cell.match(/(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/);
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])));
}

/**
 * RELEASES.md train rows (`pc-…` only; hotfix / off-train rows aren't trains).
 * A re-run of the same train appends a row, so the last row per version wins.
 * Returned oldest first.
 */
export function parseReleasesTable(text: string): ReleaseTrainRun[] {
  const byVersion = new Map<string, ReleaseTrainRun>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) continue;
    const [version, issueCell = "", , result = "", deployedCell = "", commitCell = ""] = cells(line);
    if (!version) continue;
    const departsAt = versionDepartsAt(version);
    if (!departsAt) continue;
    const deployedAt = parseDeployedAt(deployedCell);
    const outcome: ReleaseTrainRun["outcome"] = deployedAt
      ? "shipped"
      : result.startsWith("空车")
        ? "empty"
        : "not_run";
    const commit = deployedAt ? (commitCell.match(/\b[0-9a-f]{7,40}\b/)?.[0] ?? null) : null;
    byVersion.set(version, {
      version,
      departsAt: departsAt.toISOString(),
      outcome,
      tickets: [...new Set(issueCell.match(IDENT) ?? [])],
      deployedAt: deployedAt?.toISOString() ?? null,
      commit,
      reason: runReason(outcome, result),
    });
  }
  return [...byVersion.values()].sort((a, b) => a.version.localeCompare(b.version));
}

/** One entry of a train dir's candidates.json (train_lib.cmd_candidates). */
export type RollCallEntry = {
  issue: string;
  title?: string | null;
  head?: string | null;
  eligible?: boolean;
  reason?: string | null;
  source?: string | null;
  inBase?: boolean | null;
  looseDelivery?: boolean;
  declaredRedlineHits?: string[] | null;
};

/** train_lib only writes 排在… / 等…进主线 over an entry that passed DELIVERY + APPROVED. */
function rollCallApproved(entry: RollCallEntry): boolean {
  if (entry.eligible) return true;
  const reason = entry.reason ?? "";
  return reason.startsWith("排在 ") || reason.startsWith("等 ") || reason.startsWith("没点名");
}

function rollCallBlocker(entry: RollCallEntry): string {
  const reason = entry.reason ?? "";
  const head = reason.match(/^no APPROVED for head ([0-9a-f]+)/);
  if (head) return `缺 APPROVED ${head[1]!.slice(0, 10)}`;
  if (reason.startsWith("no DELIVERY")) return "没有 DELIVERY";
  if (entry.looseDelivery) return "DELIVERY 脚本读不出（要 branch: / head: 两行）";
  return reason || "上一班点名没过";
}

export type ForecastInput = {
  now: Date;
  queue: QueueFile;
  allowRedline: Map<string, string[]>;
  runs: ReleaseTrainRun[];
  rollCall: RollCallEntry[];
  /** Train dirs that exist (a started train makes its dir before its row). */
  trainDirs: Set<string>;
  maxPerSlot?: number;
  horizonSlots?: number;
};

export type ForecastTicket = Omit<ReleaseTrainTicket, "issueId" | "title" | "status"> & {
  rollCallTitle: string | null;
};

export type Forecast = { upcoming: ReleaseTrainSlot[]; tickets: ForecastTicket[] };

function upcomingVersions(now: Date, runs: ReleaseTrainRun[], trainDirs: Set<string>, count: number) {
  const recorded = new Set(runs.map((run) => run.version));
  const slots: { version: string; departsAt: Date; running: boolean }[] = [];
  let at = versionDepartsAt(versionFor(now))!;
  const current = versionFor(now);
  if (!recorded.has(current) && now.getTime() - at.getTime() < TRAIN_RUNNING_GRACE_MS) {
    slots.push({ version: current, departsAt: at, running: trainDirs.has(current) });
  }
  while (slots.length < count) {
    at = new Date(at.getTime() + 8 * 60 * 60 * 1000);
    slots.push({ version: versionFor(at), departsAt: at, running: false });
  }
  return slots;
}

/**
 * Replays train.sh's boarding rules over the next trains:
 * a ticket boards from its QUEUE `@slot` on, once every `needs=` ticket is on
 * the main line (shipped, or on an earlier forecast train); a cleared red-line
 * ticket rides alone and never on an 08 train, and takes the train over plain
 * ones; otherwise up to `maxPerSlot` plain tickets, in roll-call order.
 */
export function forecastTrains(input: ForecastInput): Forecast {
  const maxPerSlot = input.maxPerSlot ?? TRAIN_MAX_PER_SLOT;
  const horizon = input.horizonSlots ?? TRAIN_HORIZON_SLOTS;
  const shipped = new Set(
    input.runs.filter((run) => run.outcome === "shipped").flatMap((run) => run.tickets),
  );
  for (const entry of input.rollCall) if (entry.inBase === true) shipped.add(entry.issue);

  const rollCall = new Map(input.rollCall.map((entry) => [entry.issue, entry]));
  const order: string[] = [];
  for (const entry of input.rollCall) {
    if (shipped.has(entry.issue) || order.includes(entry.issue)) continue;
    // A sweep hit without a parsable head is just a comment mentioning DELIVERY.
    if (!entry.head && !entry.looseDelivery && !input.queue.entries.has(entry.issue)) continue;
    order.push(entry.issue);
  }
  const queued = [...input.queue.entries.entries()].sort((a, b) => a[1].line - b[1].line);
  for (const [ident] of queued) if (!shipped.has(ident) && !order.includes(ident)) order.push(ident);
  for (const ident of input.queue.mergedInto.keys()) if (!shipped.has(ident) && !order.includes(ident)) order.push(ident);

  const tickets = new Map<string, ForecastTicket>();
  const boardable: string[] = [];
  for (const ident of order) {
    const entry = rollCall.get(ident);
    const q = input.queue.entries.get(ident);
    const redline = [...(entry?.declaredRedlineHits ?? [])];
    const head = entry?.head?.slice(0, 10) ?? null;
    const ticket: ForecastTicket = {
      identifier: ident,
      rollCallTitle: entry?.title ?? null,
      head,
      redline,
      queueSlot: q?.slot ?? null,
      needs: q?.needs ?? [],
      state: "waiting",
      version: null,
      departsAt: null,
      note: null,
      unverified: !entry,
    };
    tickets.set(ident, ticket);
    const mergedInto = input.queue.mergedInto.get(ident);
    if (mergedInto && !q) {
      ticket.state = "merged";
      ticket.note = `并入 ${mergedInto}，跟它一起上`;
      continue;
    }
    if (entry && !rollCallApproved(entry)) {
      ticket.state = "blocked";
      ticket.note = rollCallBlocker(entry);
      continue;
    }
    if (!q && entry?.source !== "in_review") {
      ticket.state = "not_queued";
      ticket.note = "已审，没排车：QUEUE 没有这一行，也不在上线官的 in_review";
      continue;
    }
    if (redline.length > 0) {
      const cleared = (input.allowRedline.get(ident) ?? []).some(
        (sha) => entry?.head && (entry.head.startsWith(sha) || sha.startsWith(entry.head)),
      );
      if (!cleared) {
        ticket.state = "blocked";
        ticket.note = `红线 ${redline.join(" / ")} 待放行（ALLOW_REDLINE 里没有 ${head ?? "这个 sha"}）`;
        continue;
      }
    }
    if (ticket.unverified) ticket.note = "QUEUE 行是上一班点名之后加的，DELIVERY / APPROVED 发车时才核对";
    boardable.push(ident);
  }

  const placedAt = new Map<string, number>();
  const slots = upcomingVersions(input.now, input.runs, input.trainDirs, horizon);
  const upcoming: ReleaseTrainSlot[] = slots.map((slot, index) => {
    const pool = boardable.filter((ident) => {
      if (placedAt.has(ident)) return false;
      const ticket = tickets.get(ident)!;
      if (ticket.queueSlot && ticket.queueSlot > slot.version) return false;
      return ticket.needs.every((need) => shipped.has(need) || (placedAt.get(need) ?? Infinity) < index);
    });
    const red = slot.version.endsWith("-08") ? [] : pool.filter((ident) => tickets.get(ident)!.redline.length > 0);
    const board = red.length > 0
      ? red.slice(0, 1)
      : pool.filter((ident) => tickets.get(ident)!.redline.length === 0).slice(0, maxPerSlot);
    for (const ident of board) placedAt.set(ident, index);
    return {
      version: slot.version,
      departsAt: slot.departsAt.toISOString(),
      running: slot.running,
      redline: red.length > 0,
      tickets: board,
    };
  });

  for (const ident of boardable) {
    const ticket = tickets.get(ident)!;
    const index = placedAt.get(ident);
    if (index === undefined) {
      const waiting = ticket.needs.filter((need) => !shipped.has(need));
      ticket.note = waiting.length > 0
        ? `等 ${waiting.join(", ")} 先上线`
        : `${horizon} 班内排不上（每班非红线最多 ${maxPerSlot} 张，红线单独一班）`;
      continue;
    }
    const slot = upcoming[index]!;
    ticket.state = "scheduled";
    ticket.version = slot.version;
    ticket.departsAt = slot.departsAt;
    if (!ticket.unverified && ticket.queueSlot && ticket.queueSlot < slot.version) {
      ticket.note = `QUEUE 写的是 ${ticket.queueSlot}，那班已过或排满，顺延`;
    }
  }
  for (const ticket of tickets.values()) {
    if (ticket.state !== "merged") continue;
    const host = tickets.get(input.queue.mergedInto.get(ticket.identifier)!);
    ticket.version = host?.version ?? null;
    ticket.departsAt = host?.departsAt ?? null;
  }
  return { upcoming, tickets: [...tickets.values()] };
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

/** Newest train dir that has a roll call, and every train dir name. */
async function readTrainDirs(dir: string): Promise<{ names: Set<string>; rollCallFrom: string | null; rollCall: RollCallEntry[] }> {
  let names: string[] = [];
  try {
    names = (await fs.readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && VERSION.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return { names: new Set(), rollCallFrom: null, rollCall: [] };
  }
  for (const name of [...names].reverse()) {
    const text = await readText(path.join(dir, name, "candidates.json"));
    if (!text) continue;
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return { names: new Set(names), rollCallFrom: name, rollCall: parsed };
    } catch {
      // A train still writing its roll call; fall back to the previous one.
    }
  }
  return { names: new Set(names), rollCallFrom: null, rollCall: [] };
}

export function releaseTrainService(db: Db, options: { releasesDir?: string } = {}) {
  return {
    async report(
      companyId: string,
      opts: { readCondition: SQL<boolean>; now?: Date },
    ): Promise<ReleaseTrainReport> {
      const now = opts.now ?? new Date();
      const dir = options.releasesDir ?? resolveReleasesDir();
      const empty: ReleaseTrainReport = {
        available: false,
        generatedAt: now.toISOString(),
        maxPerSlot: TRAIN_MAX_PER_SLOT,
        horizonSlots: TRAIN_HORIZON_SLOTS,
        rollCallFrom: null,
        nextTrain: null,
        upcoming: [],
        tickets: [],
        recentTrains: [],
      };
      const [queueText, allowText, releasesText, trainDirs] = await Promise.all([
        readText(path.join(dir, "QUEUE")),
        readText(path.join(dir, "ALLOW_REDLINE")),
        readText(path.join(dir, "RELEASES.md")),
        readTrainDirs(dir),
      ]);
      if (queueText === null && releasesText === null) return empty;

      const runs = parseReleasesTable(releasesText ?? "");
      const forecast = forecastTrains({
        now,
        queue: parseQueue(queueText ?? ""),
        allowRedline: parseAllowRedline(allowText ?? ""),
        runs,
        rollCall: trainDirs.rollCall,
        trainDirs: trainDirs.names,
      });
      const recent = runs.slice(-RECENT_TRAINS).reverse();

      // The release dir is per instance; only tickets of this company that the
      // caller may open are shown, and a company with none sees no card.
      const idents = [...new Set([
        ...forecast.tickets.map((ticket) => ticket.identifier),
        ...recent.flatMap((run) => run.tickets),
      ])];
      if (idents.length === 0) return empty;
      const rows = await db
        .select({ id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), inArray(issues.identifier, idents), opts.readCondition));
      const visible = new Map(rows.map((row) => [row.identifier!, row]));
      if (visible.size === 0) return empty;

      const tickets: ReleaseTrainTicket[] = forecast.tickets.flatMap(({ rollCallTitle, ...ticket }) => {
        const row = visible.get(ticket.identifier);
        return row ? [{ ...ticket, issueId: row.id, title: row.title ?? rollCallTitle ?? "", status: row.status }] : [];
      });
      const keep = (list: string[]) => list.filter((ident) => visible.has(ident));
      const upcoming = forecast.upcoming.map((slot) => ({ ...slot, tickets: keep(slot.tickets) }));
      return {
        ...empty,
        available: true,
        rollCallFrom: trainDirs.rollCallFrom,
        nextTrain: upcoming[0] ?? null,
        upcoming,
        tickets,
        recentTrains: recent.map((run) => ({ ...run, tickets: keep(run.tickets) })),
      };
    },
  };
}
