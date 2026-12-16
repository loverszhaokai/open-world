import { captureInboxOrderPin, reconcileInboxOrderPin } from "./inboxOrderPin";
import { describe, expect, it } from "vitest";
import type { Approval, Issue } from "@paperclipai/shared";
import { buildAttentionInboxSections, pinnedInboxAttentionTiers } from "./inbox-attention";
import { getInboxWorkItems } from "./inbox";
import { buildNeedsMeInboxSection } from "./inbox-needs-me";

function issue(id: string, priority: Issue["priority"], extra: Partial<Issue> = {}): Issue {
  return { id, title: id, priority, updatedAt: new Date(), createdAt: new Date(), parentId: null, ...extra } as Issue;
}

describe("Inbox attention ordering", () => {
  it("orders unread oldest first, needs me by wait, read by priority, without duplicate needs-me rows", () => {
    const issues = [
      issue("read-p0", "critical"),
      issue("unread-p3", "low", { isUnreadForMe: true, createdAt: new Date("2026-01-01") }),
      issue("needs-p1", "high", { hasPendingRequestForMe: true, needsMeSince: new Date("2026-01-01") }),
      issue("both-p0", "critical", { isUnreadForMe: true, hasPendingRequestForMe: true, createdAt: new Date("2026-01-04") }),
      issue("unread-p2", "medium", { isUnreadForMe: true, createdAt: new Date("2026-01-02") }),
      issue("unread-p1", "high", { isUnreadForMe: true, createdAt: new Date("2026-01-03") }),
      issue("needs-p0", "critical", { hasPendingRequestForMe: true, needsMeSince: new Date("2026-01-02") }),
    ];
    const sections = buildAttentionInboxSections(
      getInboxWorkItems({ issues, approvals: [] }),
      buildNeedsMeInboxSection(issues.filter((row) => row.hasPendingRequestForMe), [], "me"),
      "none", {}, false, new Set(),
    );
    expect(sections.map((section) => [section.key, section.displayItems.map((item) => item.kind === "issue" && item.issue.id)]))
      .toEqual([
        ["unread", ["unread-p3", "unread-p2", "unread-p1", "both-p0"]],
        ["needs-me", ["needs-p1", "needs-p0"]],
        ["read", ["read-p0"]],
      ]);
  });
  it("freezes both read transitions and non-task read state until a new pin", () => {
    const b = issue("b", "medium", { isUnreadForMe: true });
    const c = issue("c", "critical");
    const run = { kind: "failed_run" as const, run: { id: "run" }, timestamp: 1 } as import("./inbox").InboxWorkItem;
    const build = (rows: Issue[], read: Set<string>, pin = captureInboxOrderPin([])) => buildAttentionInboxSections(
      [...getInboxWorkItems({ issues: rows, approvals: [] }), run], null, "none", {}, false, read,
      pinnedInboxAttentionTiers(pin, 100),
    );
    const pin = captureInboxOrderPin(build([b, c], new Set()));
    const rows = [{ ...b, isUnreadForMe: false }, { ...c, isUnreadForMe: true }];
    const stable = reconcileInboxOrderPin(pin, build(rows, new Set(["run:run"]), pin), 100).sections;
    expect(stable.map((section) => [section.key, section.displayItems.map((item) => item.kind === "issue" ? item.issue.id : "run")]))
      .toEqual([["unread", ["b", "run"]], ["read", ["c"]]]);
    expect(build(rows, new Set(["run:run"])).map((section) => section.displayItems.map((item) => item.kind === "issue" ? item.issue.id : "run")))
      .toEqual([["c"], ["b", "run"]]);
  });

  it("keeps priority order after nesting and explicit project grouping", () => {
    const issues = [
      issue("parent-low", "low", { projectId: "p" }),
      issue("child-high", "high", { projectId: "p", parentId: "parent-low" }),
      issue("child-low", "low", { projectId: "p", parentId: "parent-low" }),
      issue("root-critical", "critical", { projectId: "p" }),
    ];
    const [section] = buildAttentionInboxSections(getInboxWorkItems({ issues, approvals: [] }), null, "project", {}, true, new Set());
    expect(section!.displayItems.map((item) => item.kind === "issue" && item.issue.id)).toEqual(["root-critical", "parent-low"]);
    expect(section!.childrenByIssueId.get("parent-low")!.map((row) => row.id)).toEqual(["child-high", "child-low"]);
  });
  it("orders grouped unread roots and siblings by creation, ignoring descendant activity", () => {
    const rows = [
      issue("new-root", "critical", { createdAt: new Date("2026-01-03") }),
      issue("old-root", "low", { createdAt: new Date("2026-01-01") }),
      issue("new-child", "critical", { parentId: "old-root", createdAt: new Date("2026-01-04") }),
      issue("old-child", "low", { parentId: "old-root", createdAt: new Date("2026-01-02"), updatedAt: new Date("2026-12-09") }),
    ].map((row) => ({ ...row, isUnreadForMe: true, projectId: "p" }));
    const [section] = buildAttentionInboxSections(getInboxWorkItems({ issues: rows, approvals: [] }), null, "project", {}, true, new Set());
    expect(section!.displayItems.map((item) => item.kind === "issue" && item.issue.id)).toEqual(["old-root", "new-root"]);
    expect(section!.childrenByIssueId.get("old-root")!.map((row) => row.id)).toEqual(["old-child", "new-child"]);
  });

  describe("PEN-1623 Needs me waits", () => {
    const ids = (section: { displayItems: import("./inbox").InboxWorkItem[] } | undefined) => section!.displayItems
      .map((item) => item.kind === "issue" ? item.issue.id : item.kind === "approval" ? item.approval.id : "?");
    const needsSection = (issues: Issue[], approvals: Approval[] = [], groupBy: "none" | "project" = "none", nesting = false) =>
      buildAttentionInboxSections(
        // Seen approvals; an unseen one would sit in Unread instead.
        [], buildNeedsMeInboxSection(issues, approvals, "me"), groupBy, {}, nesting,
        new Set(approvals.map((row) => `approval:${row.id}`)),
      ).filter((section) => section.key.startsWith("needs-me"));
    const approval = (id: string, createdAt: Date | string, extra: Partial<Approval> = {}) => ({
      id, status: "pending", requestedByUserId: null, createdAt, updatedAt: new Date("2026-12-09"), ...extra,
    }) as Approval;

    it("puts the longest wait first across priorities; later activity never resets it", () => {
      const rows = [
        issue("new-critical", "critical", { needsMeSince: new Date("2026-01-05"), createdAt: new Date("2025-01-01") }),
        issue("old-low", "low", {
          needsMeSince: new Date("2026-01-01"), createdAt: new Date("2026-01-01"),
          updatedAt: new Date("2026-12-09"), lastActivityAt: new Date("2026-12-09"),
        }),
        issue("mid-high", "high", { needsMeSince: new Date("2026-01-03") }),
      ];
      expect(ids(needsSection(rows)[0])).toEqual(["old-low", "mid-high", "new-critical"]);
      // A fresh comment bumps activity and updatedAt, not the wait start.
      const touched = rows.map((row) => row.id === "new-critical"
        ? row : { ...row, updatedAt: new Date("2026-12-10"), lastActivityAt: new Date("2026-12-10") });
      expect(ids(needsSection(touched)[0])).toEqual(["old-low", "mid-high", "new-critical"]);
    });

    it("interleaves approvals and tasks by when each request began", () => {
      const rows = [
        issue("task-mid", "critical", { needsMeSince: "2026-01-03T00:00:00.000Z" as unknown as Date }),
        issue("task-late", "low", { needsMeSince: new Date("2026-01-05") }),
      ];
      const approvals = [
        approval("approval-early", "2026-01-01T00:00:00.000Z"),
        approval("approval-late", new Date("2026-01-04")),
      ];
      expect(ids(needsSection(rows, approvals)[0]))
        .toEqual(["approval-early", "task-mid", "approval-late", "task-late"]);
    });

    it("sinks missing or invalid starts to the end and breaks ties by key, independent of input order", () => {
      const same = new Date("2026-01-02");
      const rows = [
        issue("invalid", "critical", { needsMeSince: "not a date" as unknown as Date }),
        issue("tie-b", "low", { needsMeSince: same }),
        issue("missing", "critical"),
        issue("tie-a", "low", { needsMeSince: same }),
        issue("oldest", "low", { needsMeSince: new Date("2026-01-01") }),
      ];
      const approvals = [approval("approval-bad", "garbage")];
      for (const order of [rows, [...rows].reverse()]) {
        // Unknown starts sort after every real one, then by key (approval:… < issue:…).
        expect(ids(needsSection(order, approvals)[0]))
          .toEqual(["oldest", "tie-a", "tie-b", "approval-bad", "invalid", "missing"]);
      }
    });

    it("orders grouped roots and nested siblings by wait, ignoring creation and priority", () => {
      const rows = [
        issue("new-root", "critical", { projectId: "p", needsMeSince: new Date("2026-01-04"), createdAt: new Date("2025-01-01") }),
        issue("old-root", "low", { projectId: "p", needsMeSince: new Date("2026-01-01"), createdAt: new Date("2026-01-01") }),
        issue("late-child", "critical", { projectId: "p", parentId: "old-root", needsMeSince: new Date("2026-01-05") }),
        issue("early-child", "low", {
          projectId: "p", parentId: "old-root", needsMeSince: new Date("2026-01-02"), updatedAt: new Date("2026-12-09"),
        }),
        issue("other-project", "low", { projectId: "q", needsMeSince: new Date("2026-01-03") }),
      ];
      const sections = needsSection(rows, [], "project", true);
      const project = sections.find((section) => section.displayItems.some((item) => item.kind === "issue" && item.issue.id === "old-root"));
      expect(ids(project)).toEqual(["old-root", "new-root"]);
      expect(project!.childrenByIssueId.get("old-root")!.map((row) => row.id)).toEqual(["early-child", "late-child"]);
    });
  });
});

describe("Inbox explicit activity sorting", () => {
  it.each(["oldest_first", "newest_first"] as const)("orders roots and children with %s regardless of unread state or priority", (mode) => {
    const rows = [
      issue("old", "low", { updatedAt: new Date("2026-01-01") }),
      issue("new", "critical", { isUnreadForMe: true, updatedAt: new Date("2026-01-03") }),
      issue("child-old", "low", { parentId: "old", updatedAt: new Date("2026-01-02") }),
      issue("child-new", "critical", { parentId: "old", updatedAt: new Date("2026-01-04") }),
    ];
    const [section] = buildAttentionInboxSections(
      getInboxWorkItems({ issues: rows, approvals: [] }), null, "none", {}, true, new Set(), undefined, mode,
    );
    expect(section!.displayItems.map((item) => item.kind === "issue" && item.issue.id))
      .toEqual(mode === "oldest_first" ? ["old", "new"] : ["new", "old"]);
    expect(section!.childrenByIssueId.get("old")!.map((row) => row.id))
      .toEqual(mode === "oldest_first" ? ["child-old", "child-new"] : ["child-new", "child-old"]);
  });
});
