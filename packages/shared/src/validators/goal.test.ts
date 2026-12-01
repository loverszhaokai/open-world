import { describe, expect, it } from "vitest";
import { createGoalSchema, updateGoalSchema } from "./goal.js";

describe("goal key-result fields", () => {
  it("accepts the boundary values", () => {
    const low = updateGoalSchema.parse({ progressPct: 0, confidence: 1 });
    const high = updateGoalSchema.parse({ progressPct: 100, confidence: 10 });
    expect(low).toEqual({ progressPct: 0, confidence: 1 });
    expect(high).toEqual({ progressPct: 100, confidence: 10 });
  });

  it.each([
    ["progressPct", -1],
    ["progressPct", 101],
    ["progressPct", 12.5],
    ["confidence", 0],
    ["confidence", 11],
    ["confidence", 6.5],
  ])("rejects %s = %s", (field, value) => {
    expect(updateGoalSchema.safeParse({ [field]: value }).success).toBe(false);
  });

  it("caps the status note at 40 characters", () => {
    expect(updateGoalSchema.safeParse({ statusNote: "字".repeat(40) }).success).toBe(true);
    expect(updateGoalSchema.safeParse({ statusNote: "字".repeat(41) }).success).toBe(false);
  });

  it("clears a field on null or a blank string", () => {
    expect(
      updateGoalSchema.parse({
        progressPct: null,
        statusNote: "",
        confidence: "  ",
        blockers: "",
      }),
    ).toEqual({ progressPct: null, statusNote: null, confidence: null, blockers: null });
  });

  it("leaves absent fields absent on update", () => {
    expect(updateGoalSchema.parse({ statusNote: "on track" })).toEqual({ statusNote: "on track" });
  });

  it("does not require the fields on create", () => {
    const parsed = createGoalSchema.parse({ title: "KR1" });
    expect(parsed).not.toHaveProperty("progressPct");
    expect(parsed).not.toHaveProperty("blocked");
  });

  it("rejects a non-boolean blocked flag", () => {
    expect(updateGoalSchema.safeParse({ blocked: "yes" }).success).toBe(false);
    expect(updateGoalSchema.parse({ blocked: true })).toEqual({ blocked: true });
  });
});
