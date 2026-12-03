import { useEffect, useMemo, useRef, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";
import { planIssueHierarchyChunks } from "../lib/issue-hierarchy-context";
import { queryKeys } from "../lib/queryKeys";

export const ISSUE_HIERARCHY_CONTEXT_MAX_ROOTS = 1000;
/** How long the list may show a tree skeleton before it renders roots alone. */
export const ISSUE_HIERARCHY_SKELETON_MS = 1500;

type MergedContext = {
  issues: Issue[];
  childCountByParentId: Record<string, number>;
  truncated: boolean;
  coveredRootIds: Set<string>;
  version: number;
};

type HierarchyContextChunk = {
  companyId: string;
  issues: Issue[];
  childCountByParentId: Record<string, number>;
  truncated: boolean;
};

const NO_CHILD_COUNTS: Record<string, number> = {};
const NO_ISSUES: Issue[] = [];
const NO_COVERED = new Set<string>();
const NO_CHUNKS: string[][] = [];

/**
 * Ancestors (and, unless `includeDescendants` is false, descendants) of the
 * listed rows. `roots` is every row in display order; only the first
 * `windowSize` of them are asked about, so context follows the rendered window
 * however long the list grows. Roots are requested in chunks that stay put as
 * the window grows: scrolling fetches only the new roots and merges them with
 * the context already loaded. A chunk whose key changes (a parent collapsed)
 * keeps showing its previous tree until the new one arrives.
 */
export function useIssueHierarchyContext(
  companyId: string | null,
  roots: Issue[],
  collapsedParents: string[],
  enabled: boolean,
  {
    includeDescendants = true,
    windowSize = ISSUE_HIERARCHY_CONTEXT_MAX_ROOTS,
  }: { includeDescendants?: boolean; windowSize?: number } = {},
) {
  const mode = includeDescendants ? "descendants" : "ancestors";
  const scope = `${companyId ?? ""}|${mode}`;
  // Collapsing only changes which subtrees are walked.
  const collapsedKey = includeDescendants ? [...new Set(collapsedParents)].sort().join(",") : "";
  const collapsedParentIds = useMemo(() => (collapsedKey ? collapsedKey.split(",") : []), [collapsedKey]);
  const queryEnabled = enabled && Boolean(companyId);

  const [chunkState, setChunkState] = useState<{ scope: string; chunks: string[][] }>({ scope, chunks: NO_CHUNKS });
  const currentChunks = chunkState.scope === scope ? chunkState.chunks : NO_CHUNKS;
  const plannedChunks = queryEnabled
    ? planIssueHierarchyChunks(
      currentChunks,
      roots.slice(0, windowSize).map((issue) => issue.id),
      new Set(roots.map((issue) => issue.id)),
      ISSUE_HIERARCHY_CONTEXT_MAX_ROOTS,
    )
    : currentChunks;
  // Adjusting state while rendering: React re-renders before committing, and
  // the plan is stable once every window root has a chunk.
  if (plannedChunks !== chunkState.chunks || chunkState.scope !== scope) {
    setChunkState({ scope, chunks: plannedChunks });
  }
  const chunks = plannedChunks;

  const results = useQueries({
    queries: chunks.map((rootIds) => ({
      queryKey: [
        ...queryKeys.issues.list(companyId ?? "__unscoped__"),
        "hierarchy-context",
        mode,
        rootIds,
        collapsedParentIds,
      ],
      enabled: queryEnabled,
      staleTime: 30_000,
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<HierarchyContextChunk> => {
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
        };
      },
    })),
  });

  // The last fully loaded tree. A chunk whose key changed (merged, re-cut or a
  // parent collapsed) shows its roots from here until its own data arrives,
  // so re-chunking never drops the list back to a skeleton.
  const settledRef = useRef<{ scope: string; companyId: string | null; tree: MergedContext | null }>({
    scope, companyId, tree: null,
  });
  if (settledRef.current.scope !== scope) settledRef.current = { scope, companyId, tree: null };
  const settledTree = settledRef.current.tree;
  const chunkData = chunks.map((_, index) => ({ data: results[index]?.data, placeholder: !results[index]?.data }));

  const signature = [
    ...chunkData.map(({ data }, index) => `${chunks[index]!.join(",")}:${data ? results[index]?.dataUpdatedAt : "-"}`),
    chunkData.some(({ placeholder }) => placeholder) && settledTree ? `prev:${settledTree.version}` : "",
  ].join("|");
  const merged = useMemo<MergedContext>(() => {
    const issuesById = new Map<string, Issue>();
    const childCountByParentId: Record<string, number> = {};
    const coveredRootIds = new Set<string>();
    let truncated = false;
    chunkData.forEach(({ data }, index) => {
      if (data) {
        for (const issue of data.issues) issuesById.set(issue.id, issue);
        Object.assign(childCountByParentId, data.childCountByParentId);
        truncated ||= data.truncated;
        for (const id of chunks[index]!) coveredRootIds.add(id);
        return;
      }
      if (!settledTree) return;
      for (const id of chunks[index]!) if (settledTree.coveredRootIds.has(id)) coveredRootIds.add(id);
    });
    if (settledTree && chunkData.some(({ placeholder }) => placeholder)) {
      // Fresh chunks win over the older tree.
      for (const issue of settledTree.issues) if (!issuesById.has(issue.id)) issuesById.set(issue.id, issue);
      for (const [id, count] of Object.entries(settledTree.childCountByParentId)) {
        if (!(id in childCountByParentId)) childCountByParentId[id] = count;
      }
      truncated ||= settledTree.truncated;
    }
    return {
      issues: [...issuesById.values()], childCountByParentId, truncated, coveredRootIds,
      version: (settledTree?.version ?? 0) + 1,
    };
    // `signature` captures every input that changes the merge.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);
  const allFresh = chunkData.every(({ placeholder }) => !placeholder);
  useEffect(() => {
    if (queryEnabled && chunks.length > 0 && allFresh && settledRef.current.tree !== merged) {
      settledRef.current = { scope, companyId, tree: merged };
    }
  });

  const active = queryEnabled && chunks.length > 0;
  const error = active ? results.find((result) => result.error)?.error ?? null : null;
  const anyData = merged.coveredRootIds.size > 0 || chunkData.some(({ data }) => data);
  return {
    issues: active ? merged.issues : NO_ISSUES,
    childCountByParentId: active ? merged.childCountByParentId : NO_CHILD_COUNTS,
    /** Some chunk hit the server's row cap, so part of the tree is missing. */
    truncated: active ? merged.truncated : false,
    /** Rows whose context has arrived (possibly from a previous key). */
    coveredRootIds: active ? merged.coveredRootIds : NO_COVERED,
    /** Context for the current rows has not arrived, not even a previous tree. */
    isWaiting: active && !anyData && !error,
    /** The context on screen is for the current rows. */
    isSettled: !active || Boolean(error) || chunkData.every(({ placeholder }) => !placeholder),
    isFetching: active && results.some((result) => result.isFetching),
    error,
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
