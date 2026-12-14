import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues } from "@paperclipai/db";
import type {
  ReleaseTrainIssueStatus,
  ReleaseTrainReport,
  ReleaseTrainRun,
  ReleaseTrainSlot,
  ReleaseTrainTicket,
} from "@paperclipai/shared";
import {
  isExtraTrain,
  isRedlineTrain,
  parseTrainVersion,
  PLAIN_TRAIN_HOURS,
  REDLINE_TRAIN_HOUR,
  trainSlotCap,
  trainKind,
  trainVersionAt,
  TRAIN_VERSION,
} from "@paperclipai/shared";
import { resolvePaperclipHomeDir } from "../home-paths.js";

// "发车表" card (PEN-460). Read-only view of the release train files that
// releases/bin/train.sh and train_lib.py write: QUEUE (who boards when),
// ALLOW_REDLINE (cleared red lines), RECOVERY (registered recovery trains), RELEASES.md (one row per train) and the
// newest pc-*/candidates.json (the last roll call: DELIVERY / APPROVED / red
// line per ticket). The forecast replays train.sh's boarding rules; the train
// itself re-checks everything when it departs, so this is a prediction.
// The same files answer "which train / why not" for a single ticket (PEN-475).

/**
 * The timetable the forecast walks: 00 / 08 / 16 plain trains, 17 the red-line one (PEN-462).
 *
 * **不是发车机制的真相** —— 真相在 train.sh，它收任意整点，train_lib 还会按需加开班
 * （PEN-473）。加开班是临时起的、预测不出来，所以这张表只用来排「接下来几班」；
 * 钟点只提供默认类型；RECOVERY / recovery.txt 证据优先，别回头查这张表
 * （PEN-1881：卡片当年拿它当真相，把加开班整条漏掉，运力显示得比实际紧）。
 */
export const TRAIN_HOURS = [...PLAIN_TRAIN_HOURS, REDLINE_TRAIN_HOUR] as const;
export const REDLINE_HOUR = REDLINE_TRAIN_HOUR;
/** train.sh / train_lib TRAIN_MAX_PER_SLOT default: at most this many plain tickets per train (PEN-462: 2 → 5). */
export const TRAIN_MAX_PER_SLOT = 5;
/** Three days of trains. */
export const TRAIN_HORIZON_SLOTS = 12;
/** train_lib PARKED: a QUEUE slot at or past this is a parking spot (@pc-2099.12.31-00), not a schedule. */
const PARKED_FROM = "pc-2090";
/** pc-train.service TimeoutStartSec: a train without a row this long after departure didn't run. */
const TRAIN_RUNNING_GRACE_MS = 4 * 60 * 60 * 1000;
const RECENT_TRAINS = 3;

const IDENT = /[A-Z]+-\d+/g;

export function resolveReleasesDir(): string {
  const override = process.env.PAPERCLIP_RELEASES_DIR?.trim();
  if (override) return path.resolve(override);
  return path.resolve(resolvePaperclipHomeDir(), "..", "releases");
}

/** Departure of any train name train.sh accepts (any whole hour, 加开班 included). */
export function versionDepartsAt(version: string): Date | null {
  const parts = parseTrainVersion(version);
  if (!parts) return null;
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour));
}

/**
 * train_lib.slot_name: the 17:00 hour is the red-line train, otherwise the 8-hour block.
 * 只认得固定班 —— 加开班是 extra-check 临时决定的，光看钟点推不出来。
 */
export function versionFor(date: Date): string {
  const hour = date.getUTCHours() === REDLINE_HOUR ? REDLINE_HOUR : Math.floor(date.getUTCHours() / 8) * 8;
  return trainVersionAt(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour)));
}

export type QueueEntry = { slot: string | null; needs: string[]; line: number; pin: boolean };
export type QueueFile = { entries: Map<string, QueueEntry>; mergedInto: Map<string, string> };

/**
 * Same grammar as train_lib.read_queue: `PEN-N [@pc-…] [needs=PEN-M,…] [pin] # note`.
 * Comment lines `# PEN-N 已并入 PEN-M …` record a ticket folded into another one.
 * `pin` = the clearance card names this train, so `@slot` is exact, not an earliest (PEN-1857).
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
    const entry = entries.get(tokens[0]!) ?? { slot: null, needs: [], line: index, pin: false };
    for (const token of tokens.slice(1)) {
      // train_lib.QUEUE_SLOT 和这里一样只收固定班：`@班次` 是「最早上哪个固定班」，
      // 加开班不写进 QUEUE，它按 TRAIN_SLOT_CAP 去筛 `@`（见 trainSlotCap）。
      const slot = token.match(/^@(pc-\d{4}\.\d{2}\.\d{2}-(?:00|08|16|17))$/);
      if (slot) entry.slot = slot[1]!;
      else if (token.startsWith("needs=")) entry.needs.push(...token.slice(6).split(",").filter(Boolean));
      else if (token === "pin") entry.pin = true;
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

export type RecoveryRegistration = { issue: string; head: string };
/** Keep duplicate/invalid registrations visible as recovery, but never predict boarding. */
export function parseRecovery(text: string): Map<string, RecoveryRegistration[]> {
  const result = new Map<string, RecoveryRegistration[]>();
  for (const line of text.split(/\r?\n/)) {
    const [version, issue = "", head = "", ...owners] = line.split("#", 1)[0]!.trim().split(/\s+/);
    if (!version || !isExtraTrain(version)) continue;
    const valid = /^[A-Z]+-\d+$/.test(issue) && /^[a-f0-9]{7,40}$/.test(head)
      && owners.some((v) => /^smoke=.+/.test(v)) && owners.some((v) => /^rollback=.+/.test(v));
    result.set(version, [...(result.get(version) ?? []), { issue: valid ? issue : "", head }]);
  }
  return result;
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

/**
 * Per-ticket deferrals train.sh appends to the result cell: `顺延 PEN-1: why; PEN-2: why; `
 * (e.g. 「红线 auth，普通班不带，排 17:00 红线专班」「超出每班上限 5 张」).
 */
export function parseDeferred(result: string): ReleaseTrainRun["deferred"] {
  const at = result.search(/顺延\s*[A-Z]+-\d+\s*:/);
  if (at < 0) return [];
  return [...result.slice(at).matchAll(/([A-Z]+-\d+)\s*:\s*([^;；）]+)/g)].map((m) => ({
    issue: m[1]!,
    reason: m[2]!.trim(),
  }));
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
      deferred: parseDeferred(result),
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
  carries?: string[];
};

/** train_lib only writes 排在… / 等…进主线 over an entry that passed DELIVERY + APPROVED. */
function rollCallApproved(entry: RollCallEntry): boolean {
  if (entry.eligible) return true;
  const reason = entry.reason ?? "";
  return reason.startsWith("排在 ") || reason.startsWith("等 ") || reason.startsWith("没点名") || /^本班是 [A-Z]+-\d+ 的恢复班（一班一张）$/.test(reason);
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
  recovery?: Map<string, RecoveryRegistration[]>;
  maxPerSlot?: number;
  horizonSlots?: number;
};

export type ForecastTicket = Omit<ReleaseTrainTicket, "issueId" | "title" | "status"> & {
  rollCallTitle: string | null;
};

export type Forecast = { upcoming: ReleaseTrainSlot[]; tickets: ForecastTicket[] };

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** One forecast train: `cap` is the `@班次` it takes up to (see trainSlotCap). */
type SlotPlan = { version: string; departsAt: Date; cap: string; running: boolean };

/**
 * Trains from now on, plus ones that departed within the grace window and have no row yet.
 *
 * 固定班从时刻表推；加开班（PEN-473）是 extra-check 临时起的、推不出来，所以只有**正在跑**
 * 的那一班能从 train dir 看出来。恢复班还可按 RECOVERY 登记预测未来班次。它照样是真的一班：漏掉它，「下一班」就会报成几小时后的
 * 固定班，运力看着比实际紧（PEN-1881）。
 */
function upcomingVersions(now: Date, runs: ReleaseTrainRun[], trainDirs: Set<string>, count: number, recovery: Map<string, RecoveryRegistration[]> = new Map()) {
  const recorded = new Set(runs.map((run) => run.version));
  const plan = (version: string, at: Date, running: boolean): SlotPlan =>
    ({ version, departsAt: at, cap: trainSlotCap(version), running });
  // 发车了、还没写 RELEASES.md 的行、且没超过宽限期 = 这班还在跑。
  const inFlight = (version: string, at: Date) =>
    !recorded.has(version) && now.getTime() - at.getTime() < TRAIN_RUNNING_GRACE_MS;

  const slots: SlotPlan[] = [];
  for (const version of new Set([...trainDirs, ...recovery.keys()])) {
    if (!isExtraTrain(version)) continue;
    const at = versionDepartsAt(version);
    if (at && inFlight(version, at) && (at.getTime() > now.getTime() ? recovery.has(version) : trainDirs.has(version))) {
      slots.push(plan(version, at, at.getTime() <= now.getTime()));
    }
  }
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let day = today - DAY_MS; day < today + (count + 1) * DAY_MS; day += DAY_MS) {
    for (const hour of TRAIN_HOURS) {
      const at = new Date(day + hour * HOUR_MS);
      const version = versionFor(at);
      const started = at.getTime() <= now.getTime();
      if (started && !inFlight(version, at)) continue;
      slots.push(plan(version, at, started && trainDirs.has(version)));
    }
  }
  return slots.sort((a, b) => a.departsAt.getTime() - b.departsAt.getTime()).slice(0, count);
}

// 班次类型的规则住在 @paperclipai/shared（卡片也要用同一份），这里转出去给原来的调用方。
export { isExtraTrain, isRedlineTrain };

/**
 * Replays train.sh's boarding rules over the next trains:
 * a ticket boards from its QUEUE `@slot` on, once every `needs=` ticket is on
 * the main line (shipped, or on an earlier forecast train); a cleared red-line
 * ticket rides the 17:00 red-line train or its registered recovery train, alone; the 00 / 08 / 16 trains
 * take up to `maxPerSlot` plain tickets, in roll-call order (PEN-462).
 * 加开班（PEN-473）= 把下一个普通固定班提前发：同样的上限、不带红线，但按那班的
 * `@班次` 筛（slot.cap），所以写着 `@` 下一班的单也能跟着提前走。
 * PEN-1857: a red-line train with nothing it can carry pulls the next cleared
 * red-line ticket forward instead of running empty (still one per train).
 */
export function forecastTrains(input: ForecastInput): Forecast {
  const recovery = input.recovery ?? new Map<string, RecoveryRegistration[]>();
  const maxPerSlot = input.maxPerSlot ?? TRAIN_MAX_PER_SLOT;
  const horizon = input.horizonSlots ?? TRAIN_HORIZON_SLOTS;
  const shipped = new Set(
    input.runs.filter((run) => run.outcome === "shipped").flatMap((run) => run.tickets),
  );
  for (const entry of input.rollCall) if (entry.inBase === true) shipped.add(entry.issue);
  // A ticket folded into another one went out with it.
  for (const [ident, host] of input.queue.mergedInto) {
    if (shipped.has(host) && !input.queue.entries.has(ident)) shipped.add(ident);
  }

  const rollCall = new Map(input.rollCall.map((entry) => [entry.issue, entry]));
  const order: string[] = [];
  for (const entry of input.rollCall) {
    if (shipped.has(entry.issue) || order.includes(entry.issue)) continue;
    // A sweep hit without a parsable head is just a comment mentioning DELIVERY.
    if (!entry.head && !entry.looseDelivery && !input.queue.entries.has(entry.issue)) continue;
    order.push(entry.issue);
  }
  for (const regs of recovery.values()) {
    for (const { issue } of regs) if (issue && !shipped.has(issue) && !order.includes(issue)) order.push(issue);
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
    if (!q && entry?.source !== "in_review" && ![...recovery.values()].some((regs) => regs.some((r) => r.issue === ident))) {
      ticket.state = "not_queued";
      ticket.note = "已审，没排车：QUEUE 没有这一行，也不在 prelease 的 in_review";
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
  const pulledUpFrom = new Map<string, string>();
  // A ticket folded into another one rides with its host, so the host isn't pulled up on its own
  // (train_lib.pullup_block: 带叠单不提前). train_lib recomputes the fold every run and only counts a
  // folded ticket that hasn't shipped yet, so skip the hosts whose folded ticket is already on the main
  // line — a 已并入 comment stays in QUEUE forever. A fold train.sh only detects at departure is still
  // invisible here, so the forecast can predict a pull-up the train won't make (see delivery.md §4).
  const foldHosts = new Set(
    [...input.queue.mergedInto].filter(([merged]) => !shipped.has(merged)).map(([, host]) => host),
  );
  const queueLine = (ident: string) => input.queue.entries.get(ident)?.line ?? Number.MAX_SAFE_INTEGER;
  const slots = upcomingVersions(input.now, input.runs, input.trainDirs, horizon, recovery);
  const upcoming: ReleaseTrainSlot[] = slots.map((slot, index) => {
    const regs = recovery.get(slot.version);
    const registration = regs?.length === 1 ? regs[0] : undefined;
    const needsMet = (ident: string) =>
      tickets.get(ident)!.needs.every((need) => shipped.has(need) || (placedAt.get(need) ?? Infinity) < index);
    const pool = boardable.filter((ident) => {
      if (placedAt.has(ident)) return false;
      const ticket = tickets.get(ident)!;
      if (regs) {
        const head = rollCall.get(ident)?.head;
        if (!registration?.issue || registration.issue !== ident || !head || !(head.startsWith(registration.head) || registration.head.startsWith(head)) || rollCall.get(ident)?.carries?.length) return false;
      } else {
        if (!input.queue.entries.has(ident) && rollCall.get(ident)?.source !== "in_review") return false;
        if (ticket.queueSlot && ticket.queueSlot > slot.cap) return false;
      }
      return needsMet(ident);
    });
    const redTrain = isRedlineTrain(slot.version);
    let board = pool
      .filter((ident) => regs || (tickets.get(ident)!.redline.length > 0) === redTrain)
      .slice(0, regs || redTrain ? 1 : maxPerSlot);
    // PEN-1857: `@slot` is the earliest train a ticket may board, not the one it waits for. When a
    // red-line train has nothing it can carry (everything ahead is shipped, waiting, or held — a
    // `HOLD:` line never clears), train_lib.pull_up takes the next cleared red-line ticket instead
    // of running empty. Still one ticket per train, still only cleared red lines, and nothing moves
    // to a later train: the pulled-up ticket vacates its own slot. A recovery train (PEN-1886) only
    // ever carries the ticket it was registered for, so it never pulls one up.
    // *Which* ticket it takes is not the same rule on both sides. train_lib.pull_up takes the
    // earliest `@slot`, then orders the tickets inside that slot by PEN-1880 wait time (when the sha
    // was cleared, read off ALLOW_REDLINE / RELEASES.md), falling back to issue number with a WARN
    // (train_lib.pullup_rank: 不按 QUEUE / candidates 的行序). The forecast cannot recompute that —
    // parseAllowRedline keeps only ident + sha, and the clearance time lives in the line's `at=`,
    // the clearance card, or the RELEASES.md ledger — so it approximates with `@slot` → QUEUE line
    // order and may name the wrong ticket once a single slot holds two or more cleared candidates
    // (delivery.md §4 「已知镜像误差」).
    if (!regs && redTrain && board.length === 0) {
      const next = boardable
        .filter((ident) => {
          if (placedAt.has(ident) || foldHosts.has(ident)) return false;
          const ticket = tickets.get(ident)!;
          if (ticket.redline.length === 0 || !ticket.queueSlot) return false;
          if (ticket.queueSlot <= slot.cap) return false; // already in the pool above
          if (ticket.queueSlot >= PARKED_FROM) return false; // a parking spot is "deliberately unscheduled"
          if (input.queue.entries.get(ident)?.pin) return false; // the card named this train, not an earliest
          return needsMet(ident);
        })
        .sort((a, b) => {
          const bySlot = tickets.get(a)!.queueSlot!.localeCompare(tickets.get(b)!.queueSlot!);
          // Same `@slot`: the train uses PEN-1880 wait time, which isn't readable here — approximate.
          return bySlot !== 0 ? bySlot : queueLine(a) - queueLine(b);
        })[0];
      if (next) {
        board = [next];
        pulledUpFrom.set(next, tickets.get(next)!.queueSlot!);
      }
    }
    for (const ident of board) placedAt.set(ident, index);
    return {
      kind: regs ? "recovery" : trainKind(slot.version)!,
      version: slot.version,
      departsAt: slot.departsAt.toISOString(),
      running: slot.running,
      redline: redTrain,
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
        : ticket.redline.length > 0
          ? `${horizon} 班内排不上（红线只上 17:00 红线专班，一班一张）`
          : `${horizon} 班内排不上（00 / 08 / 16 班非红线每班最多 ${maxPerSlot} 张）`;
      continue;
    }
    const slot = upcoming[index]!;
    ticket.state = "scheduled";
    ticket.version = slot.version;
    ticket.kind = slot.kind;
    if (slot.kind === "recovery") ticket.note = "RECOVERY 登记恢复班，一班一张；发车条件以实际检查为准";
    ticket.departsAt = slot.departsAt;
    const from = pulledUpFrom.get(ident);
    if (from) {
      ticket.note = `QUEUE 写的是 ${from}，这班之前的 17 红线专班空车，提前到 ${slot.version}（一班仍一张）`;
    } else if (slot.kind !== "recovery" && !ticket.unverified && ticket.queueSlot && ticket.queueSlot < slot.version) {
      ticket.note = `QUEUE 写的是 ${ticket.queueSlot}，那班已过或排满，顺延`;
    }
  }
  for (const ticket of tickets.values()) {
    if (ticket.state !== "merged") continue;
    const host = tickets.get(input.queue.mergedInto.get(ticket.identifier)!);
    ticket.kind = host?.kind;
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
      .filter((entry) => entry.isDirectory() && TRAIN_VERSION.test(entry.name))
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

export type TrainState = {
  runs: ReleaseTrainRun[];
  queue: QueueFile;
  rollCall: RollCallEntry[];
  rollCallFrom: string | null;
  forecast: Forecast;
};

/** Reads the train files and runs the forecast; null when there is no release dir. */
export async function loadTrainState(dir: string, now: Date): Promise<TrainState | null> {
  const [queueText, allowText, releasesText, trainDirs, recoveryText] = await Promise.all([
    readText(path.join(dir, "QUEUE")),
    readText(path.join(dir, "ALLOW_REDLINE")),
    readText(path.join(dir, "RELEASES.md")),
    readTrainDirs(dir),
    readText(path.join(dir, "RECOVERY")),
  ]);
  if (queueText === null && releasesText === null && recoveryText === null && trainDirs.names.size === 0) return null;
  const recovery = parseRecovery(recoveryText ?? "");
  // recovery.txt survives removal of a historical registration. Read only small
  // evidence files, sequentially, without opening potentially large train logs.
  for (const version of trainDirs.names) {
    if (!isExtraTrain(version)) continue;
    const evidence = await readText(path.join(dir, version, "recovery.txt"));
    if (!evidence?.startsWith("恢复班")) continue;
    const registered = parseRecovery(evidence.replace(/^恢复班可以发：/, "")).get(version);
    recovery.set(version, evidence.startsWith("恢复班不发：") ? [] : registered ?? recovery.get(version) ?? []);
  }
  const runs = parseReleasesTable(releasesText ?? "").map((run) => ({
    ...run, kind: recovery.has(run.version) ? "recovery" as const : trainKind(run.version)!,
  }));
  const queue = parseQueue(queueText ?? "");
  const forecast = forecastTrains({
    now,
    queue,
    allowRedline: parseAllowRedline(allowText ?? ""),
    recovery,
    runs,
    rollCall: trainDirs.rollCall,
    trainDirs: trainDirs.names,
  });
  return { runs, queue, rollCall: trainDirs.rollCall, rollCallFrom: trainDirs.rollCallFrom, forecast };
}

type IssueTrainStatus = Omit<ReleaseTrainIssueStatus, "available" | "generatedAt">;

function notOnTrain(identifier: string, rollCallFrom: string | null = null): IssueTrainStatus {
  return {
    identifier,
    state: "none",
    rollCallFrom,
    version: null,
    departsAt: null,
    deployedAt: null,
    commit: null,
    head: null,
    redline: [],
    queueSlot: null,
    needs: [],
    note: null,
    unverified: false,
    lastDeferred: null,
  };
}

/**
 * One ticket's line on its detail page (PEN-475): the train it shipped on, the
 * forecast train, or why it isn't on one. Blocked reasons are train_lib's own
 * (from the roll call), deferrals are train.sh's (from RELEASES.md).
 */
export function issueTrainStatus(state: TrainState, identifier: string): IssueTrainStatus {
  const base = notOnTrain(identifier, state.rollCallFrom);
  const shippedOn = (ident: string) =>
    [...state.runs].reverse().find((run) => run.outcome === "shipped" && run.tickets.includes(ident));
  const shipped = (run: ReleaseTrainRun, note: string | null) => ({
    ...base,
    state: "shipped" as const,
    version: run.version,
    kind: run.kind,
    departsAt: run.departsAt,
    deployedAt: run.deployedAt,
    commit: run.commit,
    note,
  });

  const ticket = state.forecast.tickets.find((entry) => entry.identifier === identifier);
  if (ticket) {
    const { rollCallTitle: _title, ...rest } = ticket;
    const deferral = [...state.runs]
      .reverse()
      .flatMap((run) => run.deferred.filter((entry) => entry.issue === identifier).map((entry) => ({ run, entry })))[0];
    return {
      ...base,
      ...rest,
      lastDeferred: deferral
        ? { version: deferral.run.version, departsAt: deferral.run.departsAt, reason: deferral.entry.reason }
        : null,
    };
  }
  const run = shippedOn(identifier);
  if (run) return shipped(run, null);
  const host = state.queue.mergedInto.get(identifier);
  const hostRun = host ? shippedOn(host) : undefined;
  if (host && hostRun) return shipped(hostRun, `并入 ${host}，跟它一起上的`);
  if (state.rollCall.some((entry) => entry.issue === identifier && entry.inBase === true)) {
    return { ...base, state: "shipped", note: "已进主线，但不在任何一班的记录里（车外上线）" };
  }
  return base;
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
      const state = await loadTrainState(dir, now);
      if (!state) return empty;
      const { forecast } = state;
      const recent = state.runs.slice(-RECENT_TRAINS).reverse();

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
        rollCallFrom: state.rollCallFrom,
        nextTrain: upcoming[0] ?? null,
        upcoming,
        tickets,
        recentTrains: recent.map((run) => ({
          ...run,
          tickets: keep(run.tickets),
          deferred: run.deferred.filter((entry) => visible.has(entry.issue)),
        })),
      };
    },

    async issueStatus(
      companyId: string,
      identifier: string,
      opts: { readCondition: SQL<boolean>; now?: Date },
    ): Promise<ReleaseTrainIssueStatus> {
      const now = opts.now ?? new Date();
      const unavailable: ReleaseTrainIssueStatus = {
        ...notOnTrain(identifier),
        available: false,
        generatedAt: now.toISOString(),
      };
      // Same gate as the card: the ticket has to be this company's and readable by the caller.
      const [row] = await db
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.identifier, identifier), opts.readCondition))
        .limit(1);
      if (!row) return unavailable;
      const state = await loadTrainState(options.releasesDir ?? resolveReleasesDir(), now);
      if (!state) return unavailable;
      return { ...issueTrainStatus(state, identifier), available: true, generatedAt: now.toISOString() };
    },
  };
}
