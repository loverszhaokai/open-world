import { describe, expect, it, vi } from "vitest";
import {
  collectAllGarbage,
  createMemoryHygiene,
  memoryOverhead,
  resolveMemoryHygieneOptions,
  type MemoryReading,
} from "./memory-hygiene.js";

const MB = 1024 * 1024;
const reading = (rssMB: number, heapTotalMB: number, externalMB = 0): MemoryReading => ({
  rss: rssMB * MB,
  heapTotal: heapTotalMB * MB,
  heapUsed: heapTotalMB * MB * 0.8,
  external: externalMB * MB,
  arrayBuffers: 0,
});

function harness(readings: MemoryReading[], overrides: Parameters<typeof createMemoryHygiene>[0] = {}) {
  let clock = 1_000_000;
  const queue = [...readings];
  const collect = vi.fn(async () => { clock += 600; });
  const logger = { info: vi.fn(), warn: vi.fn() };
  const hygiene = createMemoryHygiene({
    readMemory: () => queue.length > 1 ? queue.shift()! : queue[0]!,
    collect,
    now: () => clock,
    sleep: async () => {},
    settleMs: 0,
    logger,
    ...overrides,
  });
  return { hygiene, collect, logger, advance: (ms: number) => { clock += ms; } };
}

describe("memoryOverhead", () => {
  it("is the V8-unaccounted part of RSS and never negative", () => {
    expect(memoryOverhead(reading(4200, 900, 30))).toBe(3270 * MB);
    expect(memoryOverhead(reading(100, 150))).toBe(0);
  });
});

describe("createMemoryHygiene", () => {
  it("forces a full GC when RSS and overhead both exceed their thresholds and records the release", async () => {
    const { hygiene, collect, logger } = harness([reading(4182, 912, 30), reading(2386, 661, 25)]);
    const result = await hygiene.tick();
    expect(collect).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ trigger: "threshold", pauseMs: 600, releasedBytes: (4182 - 2386) * MB });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ rssBeforeMB: 4182, rssAfterMB: 2386, releasedMB: 1796 }),
      "memory hygiene: forced full GC released memory",
    );
    const snapshot = hygiene.snapshot();
    expect(snapshot.collections).toBe(1);
    expect(snapshot.lastCollection?.releasedBytes).toBe((4182 - 2386) * MB);
    expect(snapshot.lastSkipReason).toBeNull();
  });

  it("leaves small processes alone even when the overhead ratio looks bad", async () => {
    const { hygiene, collect } = harness([reading(1200, 200)]);
    const result = await hygiene.tick();
    expect(collect).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: "rss 1200 MB below 2048 MB" });
  });

  it("does not force a GC when RSS is mostly live heap", async () => {
    const { hygiene, collect } = harness([reading(3000, 2600, 100)]);
    expect(await hygiene.tick()).toEqual({ skipped: "overhead 300 MB below 768 MB" });
    expect(collect).not.toHaveBeenCalled();
  });

  it("spaces forced collections by the minimum gap", async () => {
    const { hygiene, collect, advance } = harness([reading(4000, 900), reading(3900, 900)]);
    await hygiene.tick();
    expect(collect).toHaveBeenCalledTimes(1);
    advance(60_000);
    expect(await hygiene.tick()).toEqual({ skipped: "last collection 60 s ago (< 600 s)" });
    advance(10 * 60_000);
    await hygiene.tick();
    expect(collect).toHaveBeenCalledTimes(2);
  });

  it("warns when a collection releases little, since that points at live memory", async () => {
    const { hygiene, logger } = harness([reading(4000, 900), reading(3950, 880)]);
    await hygiene.tick();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ releasedMB: 50 }),
      "memory hygiene: forced full GC released little; remaining overhead is live memory",
    );
  });

  it("reports a failed collection without throwing and keeps serving ticks", async () => {
    const { hygiene, logger } = harness([reading(4000, 900)], { collect: async () => { throw new Error("inspector unavailable"); } });
    expect(await hygiene.tick()).toEqual({ skipped: "collection failed: inspector unavailable" });
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ trigger: "threshold" }), "memory hygiene: forced full GC failed");
    expect(hygiene.snapshot().lastSkipReason).toBe("collection failed: inspector unavailable");
  });

  it("manual ticks bypass the thresholds and concurrent ticks share one run", async () => {
    const { hygiene, collect } = harness([reading(500, 200), reading(400, 150)]);
    const [a, b] = await Promise.all([hygiene.tick("manual"), hygiene.tick("manual")]);
    expect(a).toBe(b);
    expect(collect).toHaveBeenCalledTimes(1);
  });

  it("never schedules when disabled", async () => {
    const { hygiene, collect } = harness([reading(5000, 500)], { enabled: false });
    expect(await hygiene.tick()).toEqual({ skipped: "disabled" });
    hygiene.start();
    hygiene.stop();
    expect(collect).not.toHaveBeenCalled();
  });
});

describe("resolveMemoryHygieneOptions", () => {
  it("uses the defaults when nothing is set", () => {
    expect(resolveMemoryHygieneOptions({})).toEqual({
      enabled: true,
      intervalMs: 300_000,
      rssThresholdBytes: 2048 * MB,
      overheadThresholdBytes: 768 * MB,
      minGapMs: 600_000,
    });
  });

  it("reads operator overrides and the off switch", () => {
    expect(resolveMemoryHygieneOptions({
      PAPERCLIP_MEMORY_HYGIENE: "off",
      PAPERCLIP_MEMORY_HYGIENE_INTERVAL_S: "60",
      PAPERCLIP_MEMORY_HYGIENE_RSS_MB: "1024",
      PAPERCLIP_MEMORY_HYGIENE_OVERHEAD_MB: "256",
      PAPERCLIP_MEMORY_HYGIENE_MIN_GAP_S: "120",
    })).toEqual({ enabled: false, intervalMs: 60_000, rssThresholdBytes: 1024 * MB, overheadThresholdBytes: 256 * MB, minGapMs: 120_000 });
    expect(resolveMemoryHygieneOptions({ PAPERCLIP_MEMORY_HYGIENE_RSS_MB: "garbage" }).rssThresholdBytes).toBe(2048 * MB);
  });
});

describe("collectAllGarbage", () => {
  it("runs a full GC through the in-process inspector session without --expose-gc", async () => {
    let garbage: unknown[] | null = [];
    for (let i = 0; i < 200_000; i++) garbage.push({ i, s: "x".repeat(32) });
    const before = process.memoryUsage().heapUsed;
    garbage = null;
    await collectAllGarbage();
    expect(process.memoryUsage().heapUsed).toBeLessThan(before);
  });
});
