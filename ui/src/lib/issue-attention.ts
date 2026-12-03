import type { Issue, IssueSubtreeAttention } from "@paperclipai/shared";

/**
 * Tasks "attention" sort (PEN-699 §2, PEN-708). The server tells each root
 * which segment its readable subtree belongs to; this module only freezes
 * that placement while the page is open and words the row hints.
 */
export type IssueAttentionSegment = IssueSubtreeAttention["segment"];

/** Segments that hold open work, in display order. "done" pages separately. */
export const ISSUE_ATTENTION_OPEN_SEGMENTS = ["needs_me", "unread", "active", "todo"] as const satisfies readonly IssueAttentionSegment[];

export const ISSUE_ATTENTION_SEGMENT_LABELS: Record<IssueAttentionSegment, string> = {
  needs_me: "需要我",
  unread: "未读",
  active: "进行中",
  todo: "待开始",
  done: "已完成",
};

/** Page size for the folded "Done" segment. */
export const ISSUE_ATTENTION_DONE_PAGE_SIZE = 20;
/** Open roots are fetched in one go up to this many, then by page. */
export const ISSUE_ATTENTION_OPEN_LIMIT = 1000;
/** An in-progress task with no run for this long is marked stalled. */
export const ISSUE_ATTENTION_STALLED_MS = 6 * 60 * 60 * 1000;
/** Closed sub-tasks under a parent fold into one line from this many on. */
export const ISSUE_ATTENTION_FOLD_CLOSED_CHILDREN_AT = 3;

const CLOSED_STATUSES = new Set(["done", "cancelled"]);

export function isClosedIssueStatus(status: string): boolean {
  return CLOSED_STATUSES.has(status);
}

/** The row's segment; falls back to its own fields when the server sent none. */
export function issueAttentionSegment(issue: Issue): IssueAttentionSegment {
  if (issue.subtreeAttention) return issue.subtreeAttention.segment;
  if (issue.hasPendingRequestForMe) return "needs_me";
  if (issue.isUnreadForMe) return "unread";
  if (issue.status === "in_progress" || issue.status === "in_review" || issue.status === "blocked") return "active";
  if (issue.status === "todo" || issue.status === "backlog") return "todo";
  return "done";
}

export function isIssueUnclaimed(issue: Pick<Issue, "assigneeAgentId" | "assigneeUserId">): boolean {
  return !issue.assigneeAgentId && !issue.assigneeUserId;
}

export function isIssueStalled(issue: Pick<Issue, "status" | "updatedAt">, isLive: boolean, now: number = Date.now()): boolean {
  if (issue.status !== "in_progress" || isLive) return false;
  return now - new Date(issue.updatedAt).getTime() > ISSUE_ATTENTION_STALLED_MS;
}

function updatedDesc(a: Issue, b: Issue): number {
  return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
}

/**
 * Order inside one segment: newest first, with blocked-on-others last in
 * "active" and unclaimed work first in "todo".
 */
export function sortAttentionSegment(segment: IssueAttentionSegment, issues: Issue[]): Issue[] {
  const rank = (issue: Issue) => {
    if (segment === "active") return issue.subtreeAttention?.waitingOnOthers ? 1 : 0;
    if (segment === "todo") return isIssueUnclaimed(issue) ? 0 : 1;
    return 0;
  };
  return [...issues].sort((a, b) => rank(a) - rank(b) || updatedDesc(a, b));
}

export type IssueAttentionSnapshot = {
  segmentById: Map<string, IssueAttentionSegment>;
  /** Frozen display order per segment. */
  order: Record<IssueAttentionSegment, string[]>;
  /** The row as last seen, for a row that has since left the open list. */
  issueById: Map<string, Issue>;
};

function emptyOrder(): Record<IssueAttentionSegment, string[]> {
  return { needs_me: [], unread: [], active: [], todo: [], done: [] };
}

/** Freeze where every open root sits right now. */
export function snapshotIssueAttention(issues: Issue[]): IssueAttentionSnapshot {
  const bySegment = new Map<IssueAttentionSegment, Issue[]>();
  for (const issue of issues) {
    const segment = issueAttentionSegment(issue);
    bySegment.set(segment, [...(bySegment.get(segment) ?? []), issue]);
  }
  const order = emptyOrder();
  const segmentById = new Map<string, IssueAttentionSegment>();
  for (const [segment, rows] of bySegment) {
    order[segment] = sortAttentionSegment(segment, rows).map((issue) => issue.id);
    for (const issue of rows) segmentById.set(issue.id, segment);
  }
  return { segmentById, order, issueById: new Map(issues.map((issue) => [issue.id, issue])) };
}

/** Add rows from a later page behind the frozen ones, without re-sorting. */
export function extendIssueAttentionSnapshot(snapshot: IssueAttentionSnapshot, issues: Issue[]): IssueAttentionSnapshot {
  const unseen = issues.filter((issue) => !snapshot.segmentById.has(issue.id));
  if (unseen.length === 0) return snapshot;
  const added = snapshotIssueAttention(unseen);
  const order = emptyOrder();
  for (const segment of Object.keys(order) as IssueAttentionSegment[]) {
    order[segment] = [...snapshot.order[segment], ...added.order[segment]];
  }
  return {
    segmentById: new Map([...snapshot.segmentById, ...added.segmentById]),
    order,
    issueById: new Map([...snapshot.issueById, ...added.issueById]),
  };
}

export type IssueAttentionSegmentRows = { segment: IssueAttentionSegment; issues: Issue[] };

export type IssueAttentionArrangement = {
  segments: IssueAttentionSegmentRows[];
  /** Rows that would move (or arrived / left) if the list were re-sorted now. */
  pendingIds: string[];
};

/**
 * Lay out the open roots against a frozen snapshot: rows keep their segment
 * and place and only their content updates. A row that is new since the
 * snapshot shows at the top of its segment. Anything that would move counts
 * toward the "N updates · refresh" pill.
 */
export function arrangeIssueAttention(
  issues: Issue[],
  snapshot: IssueAttentionSnapshot | null,
): IssueAttentionArrangement {
  const frozen = snapshot ?? snapshotIssueAttention(issues);
  const latestById = new Map(issues.map((issue) => [issue.id, issue]));
  const pending = new Set<string>();
  const arrivals = new Map<IssueAttentionSegment, Issue[]>();
  for (const issue of issues) {
    const segment = issueAttentionSegment(issue);
    const frozenSegment = frozen.segmentById.get(issue.id);
    if (frozenSegment === undefined) {
      pending.add(issue.id);
      arrivals.set(segment, [...(arrivals.get(segment) ?? []), issue]);
    } else if (frozenSegment !== segment) {
      pending.add(issue.id);
    }
  }
  const segments: IssueAttentionSegmentRows[] = [];
  for (const segment of [...ISSUE_ATTENTION_OPEN_SEGMENTS, "done"] as const) {
    const kept = frozen.order[segment].map((id) => {
      const latest = latestById.get(id);
      if (!latest) pending.add(id);
      return latest ?? frozen.issueById.get(id)!;
    }).filter(Boolean);
    const rows = [...sortAttentionSegment(segment, arrivals.get(segment) ?? []), ...kept];
    if (rows.length > 0) segments.push({ segment, issues: rows });
  }
  return { segments, pendingIds: [...pending] };
}

/** "99+" past two digits, like other badges. */
export function formatAttentionCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

/** Why a parent sits where it does, e.g. "1 未读 · 3 进行中". */
export function issueAttentionReasonSummary(attention: IssueSubtreeAttention): string {
  const parts: string[] = [];
  if (attention.needsMe > 0) parts.push(`${attention.needsMe} 需要我`);
  if (attention.unread > 0) parts.push(`${attention.unread} 未读`);
  if (attention.active > 0) parts.push(`${attention.active} 进行中`);
  if (attention.blocked > 0) parts.push(`${attention.blocked} 等待中`);
  if (attention.todo > 0 && parts.length === 0) parts.push(`${attention.todo} 待开始`);
  return parts.join(" · ");
}

/** The parent row's "closed/total" sub-task progress, or null without sub-tasks. */
export function issueAttentionProgress(attention: IssueSubtreeAttention | undefined): string | null {
  if (!attention || attention.descendantTotal === 0) return null;
  return `${attention.descendantClosed}/${attention.descendantTotal}`;
}

/** A closed task whose sub-tasks still want attention keeps its ✅ plus this hint. */
export function hasOpenSubtasksUnderClosedRoot(issue: Issue): boolean {
  return isClosedIssueStatus(issue.status)
    && issue.subtreeAttention !== undefined
    && issue.subtreeAttention.segment !== "done"
    && issue.subtreeAttention.descendantTotal > issue.subtreeAttention.descendantClosed;
}

/**
 * Sub-task order inside a parent under the attention sort: open sub-tasks
 * first (newest first), closed ones sink to the bottom. Roots keep the
 * order they came in.
 */
export function orderAttentionTree(items: Issue[]): Issue[] {
  const ids = new Set(items.map((issue) => issue.id));
  const roots: Issue[] = [];
  const children: Issue[] = [];
  for (const issue of items) {
    if (issue.parentId && ids.has(issue.parentId)) children.push(issue);
    else roots.push(issue);
  }
  children.sort((a, b) =>
    Number(isClosedIssueStatus(a.status)) - Number(isClosedIssueStatus(b.status)) || updatedDesc(a, b));
  return [...roots, ...children];
}

/**
 * Split a parent's (already ordered) children: closed ones stay inline up to
 * two, from three on they fold into one "+ N closed sub-tasks" line.
 */
export function foldClosedChildren(children: Issue[], unfolded: boolean): { shown: Issue[]; foldedCount: number } {
  const closed = children.filter((child) => isClosedIssueStatus(child.status));
  if (unfolded || closed.length < ISSUE_ATTENTION_FOLD_CLOSED_CHILDREN_AT) return { shown: children, foldedCount: 0 };
  return { shown: children.filter((child) => !isClosedIssueStatus(child.status)), foldedCount: closed.length };
}
