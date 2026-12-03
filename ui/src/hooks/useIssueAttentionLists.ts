import { useCallback, useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { issuesApi, type IssueListFilters } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import {
  arrangeIssueAttention,
  extendIssueAttentionSnapshot,
  ISSUE_ATTENTION_DONE_PAGE_SIZE,
  ISSUE_ATTENTION_OPEN_LIMIT,
  snapshotIssueAttention,
  type IssueAttentionArrangement,
  type IssueAttentionSnapshot,
} from "../lib/issue-attention";

/** Page-level filters the attention lists share with the plain Tasks list. */
export type IssueAttentionListScope = {
  participantAgentId?: string;
  workspaceId?: string;
  includeAgentCreatedTasks: boolean;
  /** 已看完: under the attention sort it only trims the Done segment. */
  hideSeen: boolean;
};

export type IssueAttentionLists = {
  arrangement: IssueAttentionArrangement;
  /** Every row the lists hold (open roots plus loaded done roots). */
  issues: Issue[];
  isLoading: boolean;
  error: Error | null;
  hasMoreOpen: boolean;
  isLoadingMoreOpen: boolean;
  loadMoreOpen: () => void;
  done: {
    count: number | null;
    issues: Issue[];
    isLoading: boolean;
    hasMore: boolean;
    loadMore: () => void;
  };
  /** Re-sort now: drop the frozen placement and take the current one. */
  applyPendingUpdates: () => void;
};

/**
 * Data for the Tasks attention sort. Open roots come in one request (up to
 * 1000, then by page); the Done segment is counted up front and only fetched,
 * 20 at a time by (updatedAt, id) cursor, once it is unfolded. Placement is
 * frozen when the first fresh read lands, so live updates change rows in
 * place and only the pill offers to re-sort.
 */
export function useIssueAttentionLists(
  companyId: string | null | undefined,
  scope: IssueAttentionListScope,
  { enabled, doneExpanded }: { enabled: boolean; doneExpanded: boolean },
): IssueAttentionLists {
  const shared: IssueListFilters = {
    participantAgentId: scope.participantAgentId,
    workspaceId: scope.workspaceId,
    includeAgentCreatedTasks: scope.includeAgentCreatedTasks,
    includeRoutineExecutions: true,
    contextUserId: "me",
    rootsOnly: true,
  };
  const scopeKey = [
    scope.participantAgentId ?? "__all__",
    scope.workspaceId ?? "__all__",
    scope.includeAgentCreatedTasks,
  ] as const;

  const openQuery = useInfiniteQuery({
    queryKey: [...queryKeys.issues.list(companyId ?? "__no-company__"), "attention-open", ...scopeKey],
    queryFn: ({ pageParam, signal }) => issuesApi.listCompact(companyId!, {
      ...shared,
      subtreeOpen: true,
      includeSubtreeAttention: true,
      sortField: "updated",
      sortDir: "desc",
      limit: ISSUE_ATTENTION_OPEN_LIMIT,
      offset: pageParam,
    }, { signal }) as Promise<Issue[]>,
    initialPageParam: 0,
    getNextPageParam: (lastPage, _pages, lastOffset) =>
      lastPage.length >= ISSUE_ATTENTION_OPEN_LIMIT ? lastOffset + ISSUE_ATTENTION_OPEN_LIMIT : undefined,
    enabled: enabled && !!companyId,
    placeholderData: (previous) => previous,
  });

  const doneFilters: IssueListFilters = { ...shared, subtreeOpen: false, hideSeen: scope.hideSeen };
  const doneCountQuery = useQuery({
    queryKey: [...queryKeys.issues.list(companyId ?? "__no-company__"), "attention-done-count", ...scopeKey, scope.hideSeen],
    queryFn: ({ signal }) => issuesApi.countSubtree(companyId!, {
      subtreeOpen: false,
      rootsOnly: true,
      contextUserId: "me",
      hideSeen: scope.hideSeen,
      participantAgentId: scope.participantAgentId,
      workspaceId: scope.workspaceId,
      includeAgentCreatedTasks: scope.includeAgentCreatedTasks,
    }, { signal }),
    enabled: enabled && !!companyId,
    placeholderData: (previous) => previous,
  });

  const doneQuery = useInfiniteQuery({
    queryKey: [...queryKeys.issues.list(companyId ?? "__no-company__"), "attention-done", ...scopeKey, scope.hideSeen],
    queryFn: ({ pageParam, signal }) => issuesApi.listCompact(companyId!, {
      ...doneFilters,
      includeSubtreeAttention: true,
      sortField: "updatedAt",
      sortDir: "desc",
      limit: ISSUE_ATTENTION_DONE_PAGE_SIZE,
      ...(pageParam ?? {}),
    }, { signal }) as Promise<Issue[]>,
    initialPageParam: null as { afterUpdatedAt: string; afterId: string } | null,
    getNextPageParam: (lastPage) => {
      if (lastPage.length < ISSUE_ATTENTION_DONE_PAGE_SIZE) return undefined;
      const last = lastPage[lastPage.length - 1]!;
      return { afterUpdatedAt: new Date(last.updatedAt).toISOString(), afterId: last.id };
    },
    enabled: enabled && doneExpanded && !!companyId,
    placeholderData: (previous) => previous,
  });

  const openIssues = useMemo(() => dedupeIssues(openQuery.data?.pages.flat() ?? []), [openQuery.data]);
  const doneIssues = useMemo(() => {
    const openIds = new Set(openIssues.map((issue) => issue.id));
    // A root that reopened while the done pages were cached belongs above.
    return dedupeIssues(doneQuery.data?.pages.flat() ?? []).filter((issue) => !openIds.has(issue.id));
  }, [doneQuery.data, openIssues]);

  const [snapshot, setSnapshot] = useState<IssueAttentionSnapshot | null>(null);
  const [frozenPageCount, setFrozenPageCount] = useState(0);
  const openPages = openQuery.data?.pages;
  const openSettled = openQuery.isSuccess && !openQuery.isFetching && !openQuery.isPlaceholderData;
  useEffect(() => {
    if (!enabled) {
      setSnapshot(null);
      return;
    }
    if (snapshot === null) {
      // Freeze on the first fresh read only; later reads update rows in place.
      if (!openSettled) return;
      setSnapshot(snapshotIssueAttention(openIssues));
      setFrozenPageCount(openPages?.length ?? 0);
      return;
    }
    // A page loaded by scrolling joins the frozen placement without a re-sort.
    if (openPages && openPages.length > frozenPageCount && !openQuery.isFetchingNextPage) {
      setSnapshot(extendIssueAttentionSnapshot(snapshot, openPages.slice(frozenPageCount).flat()));
      setFrozenPageCount(openPages.length);
    }
  }, [enabled, frozenPageCount, openIssues, openPages, openQuery.isFetchingNextPage, openSettled, snapshot]);

  const arrangement = useMemo(() => arrangeIssueAttention(openIssues, snapshot), [openIssues, snapshot]);
  const applyPendingUpdates = useCallback(() => {
    setSnapshot(snapshotIssueAttention(openIssues));
    setFrozenPageCount(openPages?.length ?? 0);
  }, [openIssues, openPages]);
  const allIssues = useMemo(() => [...openIssues, ...doneIssues], [doneIssues, openIssues]);
  const { fetchNextPage: fetchNextOpen, hasNextPage: hasMoreOpen, isFetchingNextPage: isLoadingMoreOpen } = openQuery;
  const { fetchNextPage: fetchNextDone, hasNextPage: hasMoreDone, isFetchingNextPage: isLoadingMoreDone } = doneQuery;
  const loadMoreOpen = useCallback(() => {
    if (hasMoreOpen && !isLoadingMoreOpen) void fetchNextOpen({ cancelRefetch: false });
  }, [fetchNextOpen, hasMoreOpen, isLoadingMoreOpen]);
  const loadMoreDone = useCallback(() => {
    if (hasMoreDone && !isLoadingMoreDone) void fetchNextDone({ cancelRefetch: false });
  }, [fetchNextDone, hasMoreDone, isLoadingMoreDone]);

  return {
    arrangement,
    issues: allIssues,
    isLoading: enabled && openQuery.isLoading,
    error: (openQuery.error as Error | null) ?? null,
    hasMoreOpen: hasMoreOpen === true,
    isLoadingMoreOpen,
    loadMoreOpen,
    done: {
      count: doneCountQuery.data?.count ?? null,
      issues: doneIssues,
      isLoading: doneExpanded && (doneQuery.isLoading || isLoadingMoreDone),
      hasMore: hasMoreDone === true,
      loadMore: loadMoreDone,
    },
    applyPendingUpdates,
  };
}

function dedupeIssues(issues: Issue[]): Issue[] {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    if (seen.has(issue.id)) return false;
    seen.add(issue.id);
    return true;
  });
}
