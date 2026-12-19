import type { Issue } from "@paperclipai/shared";
import type { InboxOrderPin } from "./inboxOrderPin";
import { INBOX_ARCHIVE_CONFIRMATION_GRACE_MS } from "./inboxArchiveCache";
import {
  buildGroupedInboxSections, getInboxWorkItemKey, issueLastActivityTimestamp,
  type InboxGroupedSection, type InboxWorkItem, type InboxWorkItemGroupBy,
  type InboxWorkspaceGroupingOptions,
} from "./inbox";
import { taskPriorityRank } from "./task-priority";

/** Preserve tier membership for roots and nested rows until the next attention commit. */
export function pinnedInboxAttentionTiers(pin: InboxOrderPin, nowMs: number): Map<string, number> {
  const tiers = new Map<string, number>();
  for (const section of pin.sections) {
    const tier = ["unread", "needs-me", "read"].indexOf(section.key.split(":")[0]!);
    if (tier < 0) continue;
    for (const row of [...section.rows, ...[...section.childrenByIssueId.values()].flat()]) {
      if (row.missingSince === null || nowMs - row.missingSince < INBOX_ARCHIVE_CONFIRMATION_GRACE_MS) {
        tiers.set(row.key, tier);
      }
    }
  }
  return tiers;
}

function oldestCreatedFirst(a: Issue, b: Issue): number {
  return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    || a.id.localeCompare(b.id);
}

function timeOrNull(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

/**
 * When the viewer's current wait began (PEN-1623): the server's needsMeSince for
 * tasks (oldest open card, or entry into a review waiting on them) and the
 * request time for approvals. Never task creation, priority, or activity.
 */
function waitingSince(item: InboxWorkItem): number | null {
  if (item.kind === "issue") return timeOrNull(item.issue.needsMeSince);
  if (item.kind === "approval") return timeOrNull(item.approval.createdAt);
  return null;
}

/** Longest wait first; unknown or invalid starts sink to the end; ties by key. */
function longestWaitingFirst(a: number | null, b: number | null, aKey: string, bKey: string): number {
  if (a !== b) {
    if (a === null) return 1;
    if (b === null) return -1;
    return a - b;
  }
  return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
}

export type InboxSortMode = "unread_first" | "oldest_first" | "newest_first";

/** Unread wins when a task is both unread and waiting on the viewer. */
export function buildAttentionInboxSections(
  items: InboxWorkItem[],
  needsMe: InboxGroupedSection | null,
  groupBy: InboxWorkItemGroupBy,
  workspaceGrouping: InboxWorkspaceGroupingOptions,
  nestingEnabled: boolean,
  readItems: ReadonlySet<string>,
  pinnedTiers: ReadonlyMap<string, number> = new Map(),
  sortMode: InboxSortMode = "unread_first",
): InboxGroupedSection[] {
  const needsKeys = new Set(needsMe?.displayItems.map(getInboxWorkItemKey));
  const unique = new Map(items.map((item) => [getInboxWorkItemKey(item), item]));
  for (const item of needsMe?.displayItems ?? []) unique.set(getInboxWorkItemKey(item), item);
  if (sortMode !== "unread_first") {
    const direction = sortMode === "oldest_first" ? 1 : -1;
    return buildGroupedInboxSections([...unique.values()], groupBy, workspaceGrouping, { nestingEnabled })
      .map((section) => ({
        ...section,
        displayItems: [...section.displayItems].sort((a, b) =>
          direction * ((a.kind === "issue" ? issueLastActivityTimestamp(a.issue) : a.timestamp)
            - (b.kind === "issue" ? issueLastActivityTimestamp(b.issue) : b.timestamp))
          || getInboxWorkItemKey(a).localeCompare(getInboxWorkItemKey(b))),
        childrenByIssueId: new Map([...section.childrenByIssueId].map(([id, children]) => [
          id, [...children].sort((a, b) =>
            direction * (issueLastActivityTimestamp(a) - issueLastActivityTimestamp(b))
            || a.id.localeCompare(b.id)),
        ])),
      }));
  }
  const buckets: InboxWorkItem[][] = [[], [], []];
  for (const item of unique.values()) {
    const key = getInboxWorkItemKey(item);
    const unread = item.kind === "issue" ? item.issue.isUnreadForMe === true
      : item.kind === "approval" && !["pending", "revision_requested"].includes(item.approval.status)
        ? false : !readItems.has(key);
    const needs = needsKeys.has(key) || (item.kind === "issue" && item.issue.hasPendingRequestForMe === true);
    const pinnedKey = item.kind === "issue" ? item.issue.id : key;
    buckets[pinnedTiers.get(pinnedKey) ?? (unread ? 0 : needs ? 1 : 2)]!.push(item);
  }
  const rank = (item: InboxWorkItem) => item.kind === "issue" ? taskPriorityRank(item.issue.priority) : 4;
  const keys = ["unread", "needs-me", "read"];
  const labels = ["Unread", "Needs me", "Read"];
  return buckets.flatMap((items, index) => {
    if (!items.length) return [];
    return buildGroupedInboxSections(items, groupBy, workspaceGrouping, { nestingEnabled }).map((section) => ({
      ...section,
      key: groupBy === "none" ? keys[index]! : `${keys[index]}:${section.key}`,
      label: `${labels[index]}${section.label ? ` · ${section.label}` : ""}${index === 1 ? ` · ${section.displayItems.length}` : ""}`,
      displayItems: [...section.displayItems].sort((a, b) => {
        // Unread tasks form a FIFO queue, independent of priority or later activity.
        if (index === 0 && a.kind === "issue" && b.kind === "issue") {
          return oldestCreatedFirst(a.issue, b.issue);
        }
        // Needs me is a queue too: whoever has waited longest comes first.
        if (index === 1) {
          return longestWaitingFirst(waitingSince(a), waitingSince(b), getInboxWorkItemKey(a), getInboxWorkItemKey(b));
        }
        return rank(a) - rank(b) || b.timestamp - a.timestamp;
      }),
      childrenByIssueId: new Map([...section.childrenByIssueId].map(([id, children]) => [
        id, [...children].sort((a, b) => index === 0
          ? oldestCreatedFirst(a, b)
          : index === 1
            ? longestWaitingFirst(timeOrNull(a.needsMeSince), timeOrNull(b.needsMeSince), a.id, b.id)
            : taskPriorityRank(a.priority) - taskPriorityRank(b.priority)
              || new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()),
      ])),
    }));
  });
}
