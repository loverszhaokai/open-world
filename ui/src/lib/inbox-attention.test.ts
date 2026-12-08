import { captureInboxOrderPin, reconcileInboxOrderPin } from "./inboxOrderPin";
import { describe, expect, it } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { buildAttentionInboxSections, pinnedInboxAttentionTiers } from "./inbox-attention";
import { getInboxWorkItems } from "./inbox";
import { buildNeedsMeInboxSection } from "./inbox-needs-me";

function issue(id: string, priority: Issue["priority"], extra: Partial<Issue> = {}): Issue {
  return { id, title: id, priority, updatedAt: new Date(), createdAt: new Date(), parentId: null, ...extra } as Issue;
}

describe("Inbox attention ordering", () => {
  it("orders unread, needs me, read and P0–P3 inside each, without duplicate needs-me rows", () => {
    const issues = [
      issue("read-p0", "critical"),
      issue("unread-p3", "low", { isUnreadForMe: true }),
      issue("needs-p1", "high", { hasPendingRequestForMe: true }),
      issue("both-p0", "critical", { isUnreadForMe: true, hasPendingRequestForMe: true }),
      issue("unread-p2", "medium", { isUnreadForMe: true }),
      issue("unread-p1", "high", { isUnreadForMe: true }),
      issue("needs-p0", "critical", { hasPendingRequestForMe: true }),
    ];
    const sections = buildAttentionInboxSections(
      getInboxWorkItems({ issues, approvals: [] }),
      buildNeedsMeInboxSection(issues.filter((row) => row.hasPendingRequestForMe), [], "me"),
      "none", {}, false, new Set(),
    );
    expect(sections.map((section) => [section.key, section.displayItems.map((item) => item.kind === "issue" && item.issue.id)]))
      .toEqual([
        ["unread", ["both-p0", "unread-p1", "unread-p2", "unread-p3"]],
        ["needs-me", ["needs-p0", "needs-p1"]],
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
});
