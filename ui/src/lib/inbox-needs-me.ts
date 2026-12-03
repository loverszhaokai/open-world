import type { Approval, Issue } from "@paperclipai/shared";
import {
  getInboxWorkItemKey,
  getInboxWorkItems,
  type InboxGroupedSection,
  type InboxWorkItem,
} from "./inbox";

export const INBOX_NEEDS_ME_SECTION_KEY = "needs-me";

/** An approval waits on me while it is pending and someone else asked for it. */
export function isApprovalNeedingUser(approval: Approval, currentUserId: string | null | undefined): boolean {
  if (approval.status !== "pending") return false;
  return !currentUserId || approval.requestedByUserId !== currentUserId;
}

/**
 * Inbox "Needs me" (PEN-698): the server's needsUserId rows plus approvals
 * waiting on me. State only — read marks, dismissals, and local archives never
 * remove a row; handling the card, approval, or review does.
 */
export function buildNeedsMeInboxSection(
  issues: readonly Issue[],
  approvals: readonly Approval[],
  currentUserId: string | null | undefined,
): InboxGroupedSection | null {
  const displayItems = getInboxWorkItems({
    issues: [...issues],
    approvals: approvals.filter((approval) => isApprovalNeedingUser(approval, currentUserId)),
  });
  if (displayItems.length === 0) return null;
  return {
    key: INBOX_NEEDS_ME_SECTION_KEY,
    label: `Needs me · ${displayItems.length}`,
    displayItems,
    childrenByIssueId: new Map(),
    searchSection: "none",
  };
}

/**
 * PEN-776: folding "Needs me" hides the rows already seen, never the unread
 * ones — a collapsed section still lists its unread rows under the header.
 */
export function needsMeUnreadRowsWhenCollapsed(
  section: InboxGroupedSection | null,
  isUnread: (item: InboxWorkItem) => boolean,
): InboxWorkItem[] {
  if (!section || section.key !== INBOX_NEEDS_ME_SECTION_KEY) return [];
  return section.displayItems.filter(isUnread);
}

/** Rows already shown in "Needs me" are not repeated in Mine below it. */
export function withoutNeedsMeItems(
  items: InboxWorkItem[],
  needsMe: InboxGroupedSection | null,
): InboxWorkItem[] {
  if (!needsMe) return items;
  const keys = new Set(needsMe.displayItems.map(getInboxWorkItemKey));
  return items.filter((item) => !keys.has(getInboxWorkItemKey(item)));
}
