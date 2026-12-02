import { describe, expect, it } from "vitest";
import { buildContextBreakdown, estimateTokens, sanitizeContextBreakdown } from "./context-breakdown.js";
import { selectPaperclipWakePromptParts } from "./server-utils.js";

const empty = { instructions: [], runtimeSkills: [], wakePayload: [], threadHistory: [], other: [] };

describe("estimateTokens", () => {
  it("counts wide characters as one token and other text at 3.5 chars per token", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("a".repeat(35))).toBe(10);
    expect(estimateTokens("上下文构成")).toBe(5);
    expect(estimateTokens("上下文 abcdefg")).toBe(6);
  });
});

describe("buildContextBreakdown", () => {
  it("sums sections, subtracts nested text and never goes negative", () => {
    const thread = "x".repeat(70);
    const breakdown = buildContextBreakdown({
      resumedSession: false,
      skillCount: 3,
      segments: {
        ...empty,
        instructions: ["i".repeat(35)],
        wakePayload: [`header ${thread}`],
        threadHistory: [thread],
        other: [null, undefined, ""],
      },
      subtract: { wakePayload: [thread], other: ["y".repeat(100)] },
    });
    expect(breakdown.estimated).toBe(true);
    expect(breakdown.unit).toBe("tokens");
    expect(breakdown.skillCount).toBe(3);
    expect(breakdown.segments.instructions).toBe(10);
    expect(breakdown.segments.threadHistory).toBe(20);
    expect(breakdown.chars.wakePayload).toBe("header ".length);
    expect(breakdown.segments.other).toBe(0);
    expect(breakdown.totalTokens).toBe(
      Object.values(breakdown.segments).reduce((total, value) => total + value, 0),
    );
  });
});

describe("sanitizeContextBreakdown", () => {
  it("keeps only known numeric fields so no section text reaches usageJson", () => {
    const secret = "sk-live-should-not-persist";
    const sanitized = sanitizeContextBreakdown({
      estimated: false,
      method: secret,
      resumedSession: true,
      skillCount: 2.4,
      totalTokens: 999999,
      segments: { instructions: 10, runtimeSkills: "12", wakePayload: -4, threadHistory: 7, other: 1, prompt: secret },
      chars: { instructions: 40 },
      prompt: secret,
    });
    expect(sanitized).toEqual({
      version: 1,
      estimated: true,
      unit: "tokens",
      method: "cjk1_other3.5",
      resumedSession: true,
      skillCount: 2,
      totalTokens: 18,
      segments: { instructions: 10, runtimeSkills: 0, wakePayload: 0, threadHistory: 7, other: 1 },
      chars: { instructions: 40, runtimeSkills: 0, wakePayload: 0, threadHistory: 0, other: 0 },
    });
    expect(JSON.stringify(sanitized)).not.toContain(secret);
  });

  it("rejects non-objects", () => {
    expect(sanitizeContextBreakdown(null)).toBeNull();
    expect(sanitizeContextBreakdown("x")).toBeNull();
    expect(sanitizeContextBreakdown({})).toBeNull();
  });
});

describe("selectPaperclipWakePromptParts", () => {
  it("returns inline comment bodies and connector skill text", () => {
    const parts = selectPaperclipWakePromptParts({
      reason: "issue_commented",
      issue: { id: "issue-1", identifier: "ACME-1", title: "t", status: "in_progress" },
      comments: [
        { id: "c1", issueId: "issue-1", body: "first comment", author: { type: "user", id: "u1" } },
        { id: "c2", issueId: "issue-1", body: "second comment", author: { type: "agent", id: "a1" } },
      ],
      connectorSkillInstructions: "use the slack skill",
    });
    expect(parts.threadHistory).toEqual(["first comment", "second comment"]);
    expect(parts.connectorSkills).toBe("use the slack skill");
  });

  it("handles a missing wake", () => {
    expect(selectPaperclipWakePromptParts(null)).toEqual({ threadHistory: [], connectorSkills: "" });
  });
});
