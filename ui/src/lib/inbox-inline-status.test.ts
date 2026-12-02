import { describe, expect, it } from "vitest";
import { inboxRowStaysVisibleAfterStatusChange } from "./inbox-inline-status";

describe("inboxRowStaysVisibleAfterStatusChange", () => {
  it("keeps inbox rows whose new status the inbox queries still fetch", () => {
    expect(inboxRowStaysVisibleAfterStatusChange("done", "inbox", [])).toBe(true);
    expect(inboxRowStaysVisibleAfterStatusChange("in_progress", "inbox", [])).toBe(true);
    expect(inboxRowStaysVisibleAfterStatusChange("cancelled", "inbox", [])).toBe(false);
  });

  it("drops terminal statuses from the Blocked tab", () => {
    expect(inboxRowStaysVisibleAfterStatusChange("done", "blocked", [])).toBe(false);
    expect(inboxRowStaysVisibleAfterStatusChange("cancelled", "blocked", [])).toBe(false);
    expect(inboxRowStaysVisibleAfterStatusChange("todo", "blocked", [])).toBe(true);
  });

  it("applies the user's status filter", () => {
    const active = ["todo", "in_progress", "in_review", "blocked"];
    expect(inboxRowStaysVisibleAfterStatusChange("done", "inbox", active)).toBe(false);
    expect(inboxRowStaysVisibleAfterStatusChange("in_review", "inbox", active)).toBe(true);
    expect(inboxRowStaysVisibleAfterStatusChange("in_review", "blocked", active)).toBe(true);
  });
});
