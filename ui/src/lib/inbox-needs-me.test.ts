import { describe, expect, it } from "vitest";
import type { Approval, Issue } from "@paperclipai/shared";
import { buildInboxKeyboardNavEntries, getInboxWorkItemKey, getInboxWorkItems } from "./inbox";
import {
  buildNeedsMeInboxSection,
  INBOX_NEEDS_ME_SECTION_KEY,
  needsMeUnreadRowsWhenCollapsed,
  withoutNeedsMeItems,
} from "./inbox-needs-me";

const me = "user-me";

function issue(id: string): Issue {
  return { id, title: id, status: "in_review", updatedAt: new Date("2026-12-01T00:00:00Z"), createdAt: new Date("2026-12-01T00:00:00Z") } as Issue;
}

function approval(id: string, status: Approval["status"], requestedByUserId: string | null = null): Approval {
  return {
    id,
    companyId: "company-1",
    type: "hire_agent",
    requestedByAgentId: requestedByUserId ? null : "agent-1",
    requestedByUserId,
    status,
    payload: {},
    decisionNote: null,
    decidedByUserId: null,
    decidedAt: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
  };
}

describe("inbox Needs me section", () => {
  it("collects server rows and pending approvals from others, with a counted label", () => {
    const section = buildNeedsMeInboxSection(
      [issue("i1"), issue("i2")],
      [
        approval("pending", "pending"),
        approval("mine", "pending", me),
        approval("revision", "revision_requested"),
        approval("approved", "approved"),
      ],
      me,
    );

    expect(section?.key).toBe(INBOX_NEEDS_ME_SECTION_KEY);
    expect(section?.label).toBe("Needs me · 3");
    expect(section?.displayItems.map(getInboxWorkItemKey).sort()).toEqual(
      ["approval:pending", "issue:i1", "issue:i2"],
    );
  });

  it("disappears when nothing waits on me", () => {
    expect(buildNeedsMeInboxSection([], [approval("done", "approved")], me)).toBeNull();
  });

  it("removes its rows from Mine below it", () => {
    const section = buildNeedsMeInboxSection([issue("i1")], [approval("a1", "pending")], me);
    const mine = getInboxWorkItems({
      issues: [issue("i1"), issue("i3")],
      approvals: [approval("a1", "pending"), approval("a2", "revision_requested")],
    });

    expect(withoutNeedsMeItems(mine, section).map(getInboxWorkItemKey).sort()).toEqual(
      ["approval:a2", "issue:i3"],
    );
    expect(withoutNeedsMeItems(mine, null)).toBe(mine);
  });

  it("keeps unread rows listed when the section is collapsed (PEN-776)", () => {
    const unreadIssue = { ...issue("i1"), isUnreadForMe: true } as Issue;
    const section = buildNeedsMeInboxSection([unreadIssue, issue("i2")], [approval("a1", "pending")], me);
    const isUnread = (item: Parameters<typeof getInboxWorkItemKey>[0]) =>
      item.kind === "issue" ? item.issue.isUnreadForMe === true : getInboxWorkItemKey(item) === "approval:a1";

    const rows = needsMeUnreadRowsWhenCollapsed(section, isUnread);
    expect(rows.map(getInboxWorkItemKey).sort()).toEqual(["approval:a1", "issue:i1"]);
    expect(needsMeUnreadRowsWhenCollapsed(null, isUnread)).toEqual([]);

    const collapsed = new Set([INBOX_NEEDS_ME_SECTION_KEY]);
    const nav = buildInboxKeyboardNavEntries([section!], collapsed, new Set(), new Map([[INBOX_NEEDS_ME_SECTION_KEY, rows]]));
    expect(nav.map((entry) => entry.type)).toEqual(["group", "top", "top"]);
    expect(nav[0]).toMatchObject({ type: "group", collapsed: true });
    expect(buildInboxKeyboardNavEntries([section!], collapsed, new Set())).toHaveLength(1);
  });
});
