import type { Issue } from "@paperclipai/shared";
import type { InboxOrderPin } from "./inboxOrderPin";
import { INBOX_ARCHIVE_CONFIRMATION_GRACE_MS } from "./inboxArchiveCache";
import {
  buildGroupedInboxSections, getInboxWorkItemKey,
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

/** Unread wins when a task is both unread and waiting on the viewer. */
export function buildAttentionInboxSections(
  items: InboxWorkItem[],
  needsMe: InboxGroupedSection | null,
  groupBy: InboxWorkItemGroupBy,
  workspaceGrouping: InboxWorkspaceGroupingOptions,
  nestingEnabled: boolean,
  readItems: ReadonlySet<string>,
  pinnedTiers: ReadonlyMap<string, number> = new Map(),
): InboxGroupedSection[] {
  const needsKeys = new Set(needsMe?.displayItems.map(getInboxWorkItemKey));
  const unique = new Map(items.map((item) => [getInboxWorkItemKey(item), item]));
  for (const item of needsMe?.displayItems ?? []) unique.set(getInboxWorkItemKey(item), item);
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
        return rank(a) - rank(b) || b.timestamp - a.timestamp;
      }),
      childrenByIssueId: new Map([...section.childrenByIssueId].map(([id, children]) => [
        id, [...children].sort((a, b) => index === 0
          ? oldestCreatedFirst(a, b)
          : taskPriorityRank(a.priority) - taskPriorityRank(b.priority)
            || new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()),
      ])),
    }));
  });
}
