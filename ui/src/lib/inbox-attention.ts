import {
  buildGroupedInboxSections, getInboxWorkItemKey,
  type InboxGroupedSection, type InboxWorkItem, type InboxWorkItemGroupBy,
  type InboxWorkspaceGroupingOptions,
} from "./inbox";
import { taskPriorityRank } from "./task-priority";

/** Unread wins when a task is both unread and waiting on the viewer. */
export function buildAttentionInboxSections(
  items: InboxWorkItem[],
  needsMe: InboxGroupedSection | null,
  groupBy: InboxWorkItemGroupBy,
  workspaceGrouping: InboxWorkspaceGroupingOptions,
  nestingEnabled: boolean,
  readItems: ReadonlySet<string>,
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
    buckets[unread ? 0 : needs ? 1 : 2]!.push(item);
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
      displayItems: [...section.displayItems].sort((a, b) => rank(a) - rank(b) || b.timestamp - a.timestamp),
      childrenByIssueId: new Map([...section.childrenByIssueId].map(([id, children]) => [
        id, [...children].sort((a, b) => taskPriorityRank(a.priority) - taskPriorityRank(b.priority)
          || new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()),
      ])),
    }));
  });
}
