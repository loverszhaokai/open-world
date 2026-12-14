import { describe, expect, it } from "vitest";
import {
  isExtraTrain,
  isRedlineTrain,
  parseTrainVersion,
  trainKind,
  trainSlotCap,
  trainVersionAt,
} from "./release-train-slots.js";

describe("trainKind", () => {
  it("tells the fixed trains apart from the on-demand extra ones (PEN-473)", () => {
    expect(trainKind("pc-2026.12.11-00")).toBe("plain");
    expect(trainKind("pc-2026.12.11-08")).toBe("plain");
    expect(trainKind("pc-2026.12.11-16")).toBe("plain");
    expect(trainKind("pc-2026.12.11-17")).toBe("redline");
    // 2026-12-09 ～ 12-11 真跑过的加开班。
    for (const version of ["pc-2026.12.09-21", "pc-2026.12.10-01", "pc-2026.12.10-03", "pc-2026.12.10-09", "pc-2026.12.11-20"]) {
      expect(trainKind(version), version).toBe("extra");
    }
    expect(isExtraTrain("pc-2026.12.11-20")).toBe(true);
    expect(isExtraTrain("pc-2026.12.11-17")).toBe(false);
    expect(isRedlineTrain("pc-2026.12.11-17")).toBe(true);
    expect(isRedlineTrain("pc-2026.12.11-20")).toBe(false);
  });

  it("rejects what train.sh's ver regex rejects", () => {
    expect(trainKind("pc-2026.12.11-24")).toBeNull();
    expect(trainKind("pc-2026.12.11-7")).toBeNull();
    expect(trainKind("pc-2026.12.11")).toBeNull();
    expect(trainKind("hotfix-2026.11.26-2243（车外）")).toBeNull();
    expect(parseTrainVersion("pc-2026.12.11-20")).toEqual({ year: 2026, month: 12, day: 11, hour: 20, kind: "extra" });
  });
});

describe("trainSlotCap", () => {
  it("caps an extra train at the plain fixed train it brings forward", () => {
    expect(trainSlotCap("pc-2026.12.10-01")).toBe("pc-2026.12.10-08");
    expect(trainSlotCap("pc-2026.12.10-09")).toBe("pc-2026.12.10-16");
    // 当天 00 / 08 / 16 都过了：提前发的是明天 00 班（跨月也要对）。
    expect(trainSlotCap("pc-2026.12.11-20")).toBe("pc-2026.12.12-00");
    expect(trainSlotCap("pc-2026.12.31-23")).toBe("pc-2027.01.01-00");
    // 17 点红线专班之后的 18 点加开班，下一个**普通**固定班仍是明天 00。
    expect(trainSlotCap("pc-2026.12.11-18")).toBe("pc-2026.12.12-00");
  });

  it("leaves a fixed train (and anything unparsable) as it is", () => {
    expect(trainSlotCap("pc-2026.12.11-08")).toBe("pc-2026.12.11-08");
    expect(trainSlotCap("pc-2026.12.11-17")).toBe("pc-2026.12.11-17");
    expect(trainSlotCap("hotfix-2026.11.26-2243")).toBe("hotfix-2026.11.26-2243");
  });
});

describe("trainVersionAt", () => {
  it("names the train of a UTC moment the way train.sh builds --ver", () => {
    expect(trainVersionAt(new Date("2026-12-11T20:23:00Z"))).toBe("pc-2026.12.11-20");
    expect(trainVersionAt(new Date("2026-01-02T00:00:00Z"))).toBe("pc-2026.01.02-00");
  });
});
