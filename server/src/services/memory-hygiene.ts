import { Session } from "node:inspector";

/**
 * Memory hygiene for a long-lived, never-idle server process (PEN-2004).
 *
 * V8 only hands freed heap pages back to the operating system on a memory-reducing
 * full GC, and the memory reducer waits for the isolate to go idle. A busy control
 * plane never goes idle, so the pages old-space compaction frees accumulate as
 * resident memory that `process.memoryUsage().heapTotal` does not even count
 * (3201 on 2026-12-13: RSS 4.2 GB with heapTotal 0.9 GB; one forced full GC gave
 * 1.8 GB back in 671 ms). This task watches the gap between RSS and what V8
 * accounts for and, when it is large, asks the inspector for a full
 * `HeapProfiler.collectGarbage` -- the same memory-reducing collection the
 * reducer would run, without needing `--expose-gc`.
 */

export interface MemoryReading {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
}

export interface MemoryHygieneCollection {
  at: string;
  trigger: "threshold" | "manual";
  pauseMs: number;
  before: MemoryReading;
  after: MemoryReading;
  releasedBytes: number;
}

export interface MemoryHygieneSnapshot {
  enabled: boolean;
  intervalMs: number;
  rssThresholdBytes: number;
  overheadThresholdBytes: number;
  minGapMs: number;
  checks: number;
  collections: number;
  lastCheckAt: string | null;
  lastSkipReason: string | null;
  lastCollection: MemoryHygieneCollection | null;
  current: MemoryReading & { overhead: number };
}

type HygieneLogger = {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
};

export interface MemoryHygieneOptions {
  enabled?: boolean;
  /** How often the gap is checked. */
  intervalMs?: number;
  /** Below this RSS nothing is ever forced: small processes are left alone. */
  rssThresholdBytes?: number;
  /** Forced when rss - heapTotal - external exceeds this (V8-unaccounted memory). */
  overheadThresholdBytes?: number;
  /** Minimum time between two forced collections. */
  minGapMs?: number;
  /** Time to let the unmapper settle before the "after" reading. */
  settleMs?: number;
  readMemory?: () => MemoryReading;
  collect?: () => Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: HygieneLogger | null;
}

const MB = 1024 * 1024;
export const MEMORY_HYGIENE_DEFAULTS = {
  intervalMs: 5 * 60 * 1000,
  rssThresholdBytes: 2048 * MB,
  overheadThresholdBytes: 768 * MB,
  minGapMs: 10 * 60 * 1000,
  settleMs: 1000,
} as const;

export function readProcessMemory(): MemoryReading {
  const m = process.memoryUsage();
  return { rss: m.rss, heapTotal: m.heapTotal, heapUsed: m.heapUsed, external: m.external, arrayBuffers: m.arrayBuffers };
}

/** V8-unaccounted resident memory: pooled/unmapped-pending heap pages plus native allocator slack. */
export function memoryOverhead(reading: MemoryReading) {
  return Math.max(0, reading.rss - reading.heapTotal - reading.external);
}

/**
 * Full, memory-reducing GC through an in-process inspector session. Works without
 * `--expose-gc`; `HeapProfiler.collectGarbage` runs `CollectAllAvailableGarbage`,
 * which is what releases the page pool (verified on node 24: rss 460 -> 69 MB).
 */
export async function collectAllGarbage(): Promise<void> {
  const session = new Session();
  session.connect();
  try {
    await new Promise<void>((resolve, reject) => {
      session.post("HeapProfiler.collectGarbage", (error) => (error ? reject(error) : resolve()));
    });
  } finally {
    session.disconnect();
  }
}

function positiveNumber(value: string | undefined, fallback: number, scale = 1) {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed * scale : fallback;
}

/** Operator knobs: PAPERCLIP_MEMORY_HYGIENE=off disables; sizes in MB, times in seconds. */
export function resolveMemoryHygieneOptions(env: NodeJS.ProcessEnv = process.env): Required<Pick<MemoryHygieneOptions,
  "enabled" | "intervalMs" | "rssThresholdBytes" | "overheadThresholdBytes" | "minGapMs">> {
  const flag = (env.PAPERCLIP_MEMORY_HYGIENE ?? "").trim().toLowerCase();
  return {
    enabled: !["off", "0", "false", "disabled"].includes(flag),
    intervalMs: positiveNumber(env.PAPERCLIP_MEMORY_HYGIENE_INTERVAL_S, MEMORY_HYGIENE_DEFAULTS.intervalMs, 1000),
    rssThresholdBytes: positiveNumber(env.PAPERCLIP_MEMORY_HYGIENE_RSS_MB, MEMORY_HYGIENE_DEFAULTS.rssThresholdBytes, MB),
    overheadThresholdBytes: positiveNumber(env.PAPERCLIP_MEMORY_HYGIENE_OVERHEAD_MB, MEMORY_HYGIENE_DEFAULTS.overheadThresholdBytes, MB),
    minGapMs: positiveNumber(env.PAPERCLIP_MEMORY_HYGIENE_MIN_GAP_S, MEMORY_HYGIENE_DEFAULTS.minGapMs, 1000),
  };
}

export interface MemoryHygiene {
  /** One check; forces a collection when the thresholds say so. Returns the collection or the skip reason. */
  tick(trigger?: "threshold" | "manual"): Promise<MemoryHygieneCollection | { skipped: string }>;
  start(): void;
  stop(): void;
  snapshot(): MemoryHygieneSnapshot;
}

export function createMemoryHygiene(options: MemoryHygieneOptions = {}): MemoryHygiene {
  const enabled = options.enabled ?? true;
  const intervalMs = options.intervalMs ?? MEMORY_HYGIENE_DEFAULTS.intervalMs;
  const rssThresholdBytes = options.rssThresholdBytes ?? MEMORY_HYGIENE_DEFAULTS.rssThresholdBytes;
  const overheadThresholdBytes = options.overheadThresholdBytes ?? MEMORY_HYGIENE_DEFAULTS.overheadThresholdBytes;
  const minGapMs = options.minGapMs ?? MEMORY_HYGIENE_DEFAULTS.minGapMs;
  const settleMs = options.settleMs ?? MEMORY_HYGIENE_DEFAULTS.settleMs;
  const readMemory = options.readMemory ?? readProcessMemory;
  const collect = options.collect ?? collectAllGarbage;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const logger = options.logger ?? null;

  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<MemoryHygieneCollection | { skipped: string }> | null = null;
  let checks = 0;
  let collections = 0;
  let lastCheckAt: number | null = null;
  let lastCollectionAt: number | null = null;
  let lastSkipReason: string | null = null;
  let lastCollection: MemoryHygieneCollection | null = null;

  const toMB = (bytes: number) => Math.round(bytes / MB);

  async function run(trigger: "threshold" | "manual"): Promise<MemoryHygieneCollection | { skipped: string }> {
    checks += 1;
    const startedAt = now();
    lastCheckAt = startedAt;
    const before = readMemory();
    const overhead = memoryOverhead(before);
    if (trigger === "threshold") {
      let skip: string | null = null;
      if (!enabled) skip = "disabled";
      else if (before.rss < rssThresholdBytes) skip = `rss ${toMB(before.rss)} MB below ${toMB(rssThresholdBytes)} MB`;
      else if (overhead < overheadThresholdBytes) skip = `overhead ${toMB(overhead)} MB below ${toMB(overheadThresholdBytes)} MB`;
      else if (lastCollectionAt !== null && startedAt - lastCollectionAt < minGapMs) {
        skip = `last collection ${Math.round((startedAt - lastCollectionAt) / 1000)} s ago (< ${Math.round(minGapMs / 1000)} s)`;
      }
      if (skip) {
        lastSkipReason = skip;
        return { skipped: skip };
      }
    }
    lastSkipReason = null;
    const t0 = now();
    try {
      await collect();
    } catch (error) {
      lastSkipReason = `collection failed: ${error instanceof Error ? error.message : String(error)}`;
      logger?.warn({ err: error, trigger, rssMB: toMB(before.rss) }, "memory hygiene: forced full GC failed");
      return { skipped: lastSkipReason };
    }
    const pauseMs = now() - t0;
    lastCollectionAt = now();
    collections += 1;
    if (settleMs > 0) await sleep(settleMs);
    const after = readMemory();
    const result: MemoryHygieneCollection = {
      at: new Date(startedAt).toISOString(),
      trigger,
      pauseMs,
      before,
      after,
      releasedBytes: before.rss - after.rss,
    };
    lastCollection = result;
    const fields = {
      trigger,
      pauseMs,
      rssBeforeMB: toMB(before.rss),
      rssAfterMB: toMB(after.rss),
      releasedMB: toMB(result.releasedBytes),
      heapTotalBeforeMB: toMB(before.heapTotal),
      heapTotalAfterMB: toMB(after.heapTotal),
      heapUsedAfterMB: toMB(after.heapUsed),
      overheadBeforeMB: toMB(overhead),
      overheadAfterMB: toMB(memoryOverhead(after)),
    };
    // Little released with a big overhead means the growth is live native memory, not
    // pooled pages: that is a leak to chase, so say so loudly.
    if (result.releasedBytes < overhead * 0.25) {
      logger?.warn(fields, "memory hygiene: forced full GC released little; remaining overhead is live memory");
    } else {
      logger?.info(fields, "memory hygiene: forced full GC released memory");
    }
    return result;
  }

  return {
    tick(trigger = "threshold") {
      if (inFlight) return inFlight;
      inFlight = run(trigger).finally(() => { inFlight = null; });
      return inFlight;
    },
    start() {
      if (timer || !enabled) return;
      timer = setInterval(() => { void this.tick("threshold"); }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    snapshot() {
      const current = readMemory();
      return {
        enabled,
        intervalMs,
        rssThresholdBytes,
        overheadThresholdBytes,
        minGapMs,
        checks,
        collections,
        lastCheckAt: lastCheckAt === null ? null : new Date(lastCheckAt).toISOString(),
        lastSkipReason,
        lastCollection,
        current: { ...current, overhead: memoryOverhead(current) },
      };
    },
  };
}

let active: MemoryHygiene | null = null;

/** Boot-time wiring: one process-wide instance, configured from the environment. */
export function startMemoryHygiene(input: { logger?: HygieneLogger | null; env?: NodeJS.ProcessEnv } = {}): MemoryHygiene {
  const resolved = resolveMemoryHygieneOptions(input.env ?? process.env);
  const hygiene = createMemoryHygiene({ ...resolved, logger: input.logger ?? null });
  hygiene.start();
  active = hygiene;
  input.logger?.info(
    {
      enabled: resolved.enabled,
      intervalS: Math.round(resolved.intervalMs / 1000),
      rssThresholdMB: Math.round(resolved.rssThresholdBytes / MB),
      overheadThresholdMB: Math.round(resolved.overheadThresholdBytes / MB),
      minGapS: Math.round(resolved.minGapMs / 1000),
    },
    "memory hygiene: started",
  );
  return hygiene;
}

/** Health view of the running instance; null before boot wiring or in tests. */
export function getMemoryHygieneSnapshot(): MemoryHygieneSnapshot | null {
  return active ? active.snapshot() : null;
}

/** Test seam. */
export function __setActiveMemoryHygieneForTests(hygiene: MemoryHygiene | null) {
  active = hygiene;
}
