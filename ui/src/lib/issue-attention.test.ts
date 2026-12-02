import { describe, expect, it } from "vitest";
import type { Issue, IssueSubtreeAttention } from "@paperclipai/shared";
import {
  arrangeIssueAttention,
  extendIssueAttentionSnapshot,
  foldClosedChildren,
  formatAttentionCount,
  hasOpenSubtasksUnderClosedRoot,
  isIssueStalled,
  issueAttentionProgress,
  issueAttentionReasonSummary,
  orderAttentionTree,
  snapshotIssueAttention,
  sortAttentionSegment,
} from "./issue-attention";

const counts: Omit<IssueSubtreeAttention, "segment" | "waitingOnOthers"> = {
  needsMe: 0, unread: 0, active: 0, blocked: 0, todo: 0, descendantTotal: 0, descendantClosed: 0,
};

function issue(
  id: string,
  segment: IssueSubtreeAttention["segment"],
  extra: Partial<Issue> = {},
  attention: Partial<IssueSubtreeAttention> = {},
): Issue {
  return {
    id,
    title: id,
    status: segment === "done" ? "done" : "in_progress",
    parentId: null,
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    createdAt: new Date("2026-12-01T00:00:00Z"),
    subtreeAttention: { ...counts, segment, waitingOnOthers: false, ...attention },
    ...extra,
  } as Issue;
}

const at = (minutes: number) => new Date(Date.parse("2026-12-01T00:00:00Z") + minutes * 60_000);
const layout = (arrangement: ReturnType<typeof arrangeIssueAttention>) =>
  arrangement.segments.map(({ segment, issues }) => [segment, issues.map((row) => row.id)]);

describe("attention segments", () => {
  it("lays roots out by segment, skipping empty ones", () => {
    const rows = [
      issue("a", "active", { updatedAt: at(1) }),
      issue("u", "unread"),
      issue("b", "active", { updatedAt: at(5) }),
      issue("n", "needs_me"),
    ];
    expect(layout(arrangeIssueAttention(rows, null))).toEqual([
      ["needs_me", ["n"]],
      ["unread", ["u"]],
      ["active", ["b", "a"]],
    ]);
  });

  it("puts blocked-on-others last in progress and unclaimed first in todo", () => {
    expect(sortAttentionSegment("active", [
      issue("waiting", "active", { updatedAt: at(9) }, { waitingOnOthers: true }),
      issue("working", "active", { updatedAt: at(1) }),
    ]).map((row) => row.id)).toEqual(["working", "waiting"]);
    expect(sortAttentionSegment("todo", [
      issue("claimed", "todo", { updatedAt: at(9) }),
      issue("open", "todo", { updatedAt: at(1), assigneeAgentId: null }),
    ]).map((row) => row.id)).toEqual(["open", "claimed"]);
  });
});

describe("frozen placement while the page is open (③)", () => {
  it("updates rows in place and counts what would move", () => {
    const before = [issue("a", "active"), issue("b", "todo")];
    const snapshot = snapshotIssueAttention(before);
    // "b" got a new comment for me; "c" is new; "a" left the open list.
    const after = [
      issue("b", "unread", { title: "b (new title)" }),
      issue("c", "needs_me"),
    ];
    const arranged = arrangeIssueAttention(after, snapshot);

    expect(layout(arranged)).toEqual([
      ["needs_me", ["c"]],
      ["active", ["a"]],
      ["todo", ["b"]],
    ]);
    // Same place, fresh content.
    expect(arranged.segments[2]!.issues[0]!.title).toBe("b (new title)");
    expect(arranged.pendingIds.sort()).toEqual(["a", "b", "c"]);

    // Refreshing re-sorts and clears the pill.
    const refreshed = arrangeIssueAttention(after, snapshotIssueAttention(after));
    expect(layout(refreshed)).toEqual([["needs_me", ["c"]], ["unread", ["b"]]]);
    expect(refreshed.pendingIds).toEqual([]);
  });

  it("adds a scroll-loaded page behind the frozen rows without a pill", () => {
    const snapshot = snapshotIssueAttention([issue("a", "active", { updatedAt: at(5) })]);
    const extended = extendIssueAttentionSnapshot(snapshot, [issue("old", "active", { updatedAt: at(9) })]);
    const arranged = arrangeIssueAttention(
      [issue("a", "active", { updatedAt: at(5) }), issue("old", "active", { updatedAt: at(9) })],
      extended,
    );
    expect(layout(arranged)).toEqual([["active", ["a", "old"]]]);
    expect(arranged.pendingIds).toEqual([]);
  });
});

describe("row hints", () => {
  it("formats counts past 99", () => {
    expect(formatAttentionCount(99)).toBe("99");
    expect(formatAttentionCount(100)).toBe("99+");
  });

  it("explains a parent's place and progress", () => {
    const attention = { ...counts, segment: "unread" as const, waitingOnOthers: false, unread: 1, active: 3, todo: 2, descendantTotal: 7, descendantClosed: 3 };
    expect(issueAttentionReasonSummary(attention)).toBe("1 未读 · 3 进行中");
    expect(issueAttentionProgress(attention)).toBe("3/7");
    expect(issueAttentionProgress({ ...attention, descendantTotal: 0 })).toBeNull();
  });

  it("flags a closed root whose sub-tasks are still open (①)", () => {
    expect(hasOpenSubtasksUnderClosedRoot(issue("r", "active", { status: "done" }, { active: 1, descendantTotal: 2, descendantClosed: 1 }))).toBe(true);
    expect(hasOpenSubtasksUnderClosedRoot(issue("r", "active", { status: "in_progress" }, { descendantTotal: 2 }))).toBe(false);
    expect(hasOpenSubtasksUnderClosedRoot(issue("r", "done", {}, { descendantTotal: 2, descendantClosed: 2 }))).toBe(false);
  });

  it("marks long-idle in-progress work as stalled unless a run is live", () => {
    const now = Date.parse("2026-12-02T00:00:00Z");
    const old = { status: "in_progress" as const, updatedAt: new Date(now - 7 * 3600_000) };
    expect(isIssueStalled(old, false, now)).toBe(true);
    expect(isIssueStalled(old, true, now)).toBe(false);
    expect(isIssueStalled({ ...old, updatedAt: new Date(now - 3600_000) }, false, now)).toBe(false);
  });
});

describe("sub-tasks under a parent", () => {
  const child = (id: string, status: Issue["status"], minutes: number) =>
    issue(id, "active", { status, parentId: "p", updatedAt: at(minutes) });

  it("sinks closed sub-tasks and keeps root order", () => {
    const ordered = orderAttentionTree([
      issue("p", "active"),
      child("done-new", "done", 9),
      child("open-old", "todo", 1),
      issue("q", "todo"),
      child("open-new", "in_progress", 5),
    ]);
    expect(ordered.map((row) => row.id)).toEqual(["p", "q", "open-new", "open-old", "done-new"]);
  });

  it("folds three or more closed sub-tasks into one line", () => {
    const two = [child("o", "todo", 1), child("d1", "done", 1), child("d2", "cancelled", 1)];
    expect(foldClosedChildren(two, false)).toEqual({ shown: two, foldedCount: 0 });
    const three = [...two, child("d3", "done", 1)];
    expect(foldClosedChildren(three, false)).toEqual({ shown: [two[0]], foldedCount: 3 });
    expect(foldClosedChildren(three, true).foldedCount).toBe(0);
  });
});
