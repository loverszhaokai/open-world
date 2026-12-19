import { describe, expect, it } from "vitest";
import { shouldDeferBlockedWake, type BlockedWakeFacts } from "./policy.js";

const base: BlockedWakeFacts = {
  issueStatus: "blocked",
  wakeReason: "issue_commented",
  requestedByUser: false,
  isInteractionContinuation: false,
  isRepeatAssignment: false,
  noUnresolvedBlockers: false,
};

describe("shouldDeferBlockedWake (PEN-3501)", () => {
  it.each([
    "issue_unblock_requested",
    "issue_commented",
    "issue_disposition_repair",
    "issue_children_completed",
  ])("defers %s while blocked", (wakeReason) => {
    expect(shouldDeferBlockedWake({ ...base, wakeReason })).toBe(true);
  });

  it("defers only repeat issue_assigned; new assignee wakes", () => {
    expect(shouldDeferBlockedWake({ ...base, wakeReason: "issue_assigned", isRepeatAssignment: true })).toBe(true);
    expect(shouldDeferBlockedWake({ ...base, wakeReason: "issue_assigned", isRepeatAssignment: false })).toBe(false);
  });

  it("runs issue_children_completed when no blockers remain", () => {
    expect(shouldDeferBlockedWake({ ...base, wakeReason: "issue_children_completed", noUnresolvedBlockers: true })).toBe(false);
  });

  it("keeps human comments and card answers immediate", () => {
    expect(shouldDeferBlockedWake({ ...base, requestedByUser: true })).toBe(false);
    expect(shouldDeferBlockedWake({ ...base, isInteractionContinuation: true })).toBe(false);
  });

  it("keeps mentions and issue_blockers_resolved immediate", () => {
    expect(shouldDeferBlockedWake({ ...base, wakeReason: "issue_comment_mentioned" })).toBe(false);
    expect(shouldDeferBlockedWake({ ...base, wakeReason: "issue_blockers_resolved" })).toBe(false);
  });

  it("does nothing for non-blocked issues", () => {
    expect(shouldDeferBlockedWake({ ...base, issueStatus: "in_progress" })).toBe(false);
  });
});
