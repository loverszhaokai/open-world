import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { forecastTrains, issueTrainStatus, loadTrainState, parseQueue, parseRecovery, type ForecastInput } from "../services/release-train.js";

const version = "pc-2026.12.04-04";
const registration = `${version} PEN-555 a912559a22 smoke=上线官 rollback=上线官`;
const input = (): ForecastInput => ({
  now: new Date("2026-12-04T04:45:00Z"),
  queue: parseQueue("PEN-555 @pc-2026.12.04-17\nPEN-824 @pc-2026.12.04-08"),
  allowRedline: new Map([["PEN-555", ["a912559a22"]]]),
  runs: [], trainDirs: new Set([version]), recovery: parseRecovery(registration),
  rollCall: [
    { issue: "PEN-555", head: "a912559a22", eligible: true, declaredRedlineHits: ["migration"] },
    { issue: "PEN-824", head: "abcdef1234", eligible: false, reason: "本班是 PEN-555 的恢复班（一班一张）" },
  ],
});

describe("RECOVERY forecast", () => {
  it("boards only the registered cleared redline, ignoring its later queue slot", () => {
    const result = forecastTrains(input());
    expect(result.upcoming[0]).toMatchObject({ version, kind: "recovery", tickets: ["PEN-555"] });
    expect(result.upcoming[1]).toMatchObject({ kind: "plain", tickets: ["PEN-824"] });
    expect(result.tickets[0]).toMatchObject({ kind: "recovery", state: "scheduled" });
  });
  it("matches a full registered SHA against the abbreviated roll-call head", () => {
    const data = input();
    data.recovery = parseRecovery(registration.replace("a912559a22", "a912559a22" + "1".repeat(30)));
    expect(forecastTrains(data).upcoming[0]!.tickets).toEqual(["PEN-555"]);
  });
  it("keeps ordinary extra and fixed redline rules", () => {
    const result = forecastTrains({ ...input(), recovery: undefined });
    expect(result.upcoming[0]).toMatchObject({ kind: "extra", tickets: ["PEN-824"] });
    expect(result.upcoming.find((s) => s.version.endsWith("-17"))?.tickets).toEqual(["PEN-555"]);
  });
  it.each(["uncleared", "head", "approval", "needs", "duplicate", "invalid", "stack"])("does not board invalid recovery: %s", (failure) => {
    const data = input();
    if (failure === "uncleared") data.allowRedline.clear();
    if (failure === "head") data.rollCall[0]!.head = "bbbbbbbbbb";
    if (failure === "approval") Object.assign(data.rollCall[0]!, { eligible: false, reason: "no APPROVED" });
    if (failure === "needs") data.queue = parseQueue("PEN-555 needs=PEN-999");
    if (failure === "duplicate") data.recovery = parseRecovery(`${registration}\n${registration}`);
    if (failure === "invalid") data.recovery = parseRecovery(`${version} PEN-555 a912559a22`);
    if (failure === "stack") data.rollCall[0]!.carries = ["PEN-999"];
    expect(forecastTrains(data).upcoming[0]!.tickets).toEqual([]);
  });
  it("includes future registrations without a train directory, but not old unstarted ones", () => {
    expect(forecastTrains({ ...input(), now: new Date("2026-12-04T03:00:00Z"), trainDirs: new Set() }).upcoming.find((s) => s.version === version)).toMatchObject({ version, running: false });
    expect(forecastTrains({ ...input(), trainDirs: new Set() }).upcoming.some((s) => s.version === version)).toBe(false);
  });
  it("replays actual PEN-555 records and retains historical kind after RECOVERY removal", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "recovery-replay-"));
    const fixture = path.resolve(import.meta.dirname, "fixtures/release-train-recovery");
    try {
      await fs.cp(fixture, dir, { recursive: true });
      const running = await loadTrainState(dir, new Date("2026-12-04T04:45:00Z"));
      expect(running!.forecast.upcoming[0]).toMatchObject({ kind: "recovery", tickets: ["PEN-555"] });
      await fs.rename(path.join(dir, "recorded-release.txt"), path.join(dir, "RELEASES.md"));
      await fs.unlink(path.join(dir, "RECOVERY"));
      const shipped = await loadTrainState(dir, new Date("2026-12-04T05:10:00Z"));
      expect(issueTrainStatus(shipped!, "PEN-555")).toMatchObject({ state: "shipped", version, kind: "recovery", commit: "fdc8b903db" });
      await fs.writeFile(path.join(dir, version, "recovery.txt"), "恢复班不发：预检没过\n");
      await fs.unlink(path.join(dir, "RELEASES.md"));
      expect((await loadTrainState(dir, new Date("2026-12-04T04:45:00Z")))!.forecast.upcoming[0]).toMatchObject({ kind: "recovery", tickets: [] });
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
});
