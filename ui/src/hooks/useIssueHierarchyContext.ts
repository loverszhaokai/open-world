import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";

export const ISSUE_HIERARCHY_CONTEXT_MAX_ROOTS = 1000;
/** How long the list may show a tree skeleton before it renders roots alone. */
export const ISSUE_HIERARCHY_SKELETON_MS = 1500;

type HierarchyContextData = {
  companyId: string;
  issues: Issue[];
  childCountByParentId: Record<string, number>;
  truncated: boolean;
  coveredRootIds: Set<string>;
};

const NO_CHILD_COUNTS: Record<string, number> = {};
const NO_ISSUES: Issue[] = [];
const NO_COVERED = new Set<string>();

/**
 * Ancestors (and, unless `includeDescendants` is false, descendants) of the
 * listed rows in one request. The key holds sorted ids, so reordering or a
 * live refetch of the same rows reuses it, and a changed set keeps showing the
 * previous tree until the new one arrives.
 */
export function useIssueHierarchyContext(
  companyId: string | null,
  roots: Issue[],
  collapsedParents: string[],
  enabled: boolean,
  { includeDescendants = true }: { includeDescendants?: boolean } = {},
) {
  const rootKey = [...new Set(roots.slice(0, ISSUE_HIERARCHY_CONTEXT_MAX_ROOTS).map((issue) => issue.id))]
    .sort()
    .join(",");
  // Collapsing only changes which subtrees are walked.
  const collapsedKey = includeDescendants ? [...new Set(collapsedParents)].sort().join(",") : "";
  const rootIds = useMemo(() => (rootKey ? rootKey.split(",") : []), [rootKey]);
  const collapsedParentIds = useMemo(() => (collapsedKey ? collapsedKey.split(",") : []), [collapsedKey]);
  const queryEnabled = enabled && Boolean(companyId) && rootIds.length > 0;
  const query = useQuery<HierarchyContextData>({
    queryKey: [
      ...queryKeys.issues.list(companyId ?? "__unscoped__"),
      "hierarchy-context",
      includeDescendants ? "descendants" : "ancestors",
      rootIds,
      collapsedParentIds,
    ],
    enabled: queryEnabled,
    staleTime: 30_000,
    placeholderData: (previous) => (previous?.companyId === companyId ? previous : undefined),
    queryFn: async ({ signal }) => {
      const response = await issuesApi.hierarchyContext(
        companyId!,
        { rootIds, collapsedParentIds, includeDescendants },
        { signal },
      );
      return {
        companyId: companyId!,
        issues: response.issues.filter((issue) => issue.companyId === companyId) as unknown as Issue[],
        childCountByParentId: response.childCountByParentId,
        truncated: response.truncated,
        coveredRootIds: new Set(rootIds),
      };
    },
  });
  const data = queryEnabled ? query.data : undefined;
  return {
    issues: data?.issues ?? NO_ISSUES,
    childCountByParentId: data?.childCountByParentId ?? NO_CHILD_COUNTS,
    truncated: data?.truncated ?? false,
    /** Rows whose context has arrived (possibly from the previous key). */
    coveredRootIds: data?.coveredRootIds ?? NO_COVERED,
    /** Context for the current rows has not arrived, not even a previous tree. */
    isWaiting: queryEnabled && !query.data && !query.error,
    /** The context on screen is for the current rows. */
    isSettled: !queryEnabled || (Boolean(query.data) && !query.isPlaceholderData) || Boolean(query.error),
    isFetching: queryEnabled && query.isFetching,
    error: queryEnabled ? query.error : null,
  };
}

/** True once `active` has stayed true for `delayMs`. */
export function useDelayedFlag(active: boolean, delayMs: number) {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!active) {
      setElapsed(false);
      return;
    }
    const timer = setTimeout(() => setElapsed(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs]);
  return active && elapsed;
}
