import { useEffect, useMemo, useRef, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";
import { planIssueHierarchyChunks } from "../lib/issue-hierarchy-context";
import { queryKeys } from "../lib/queryKeys";

export const ISSUE_HIERARCHY_CONTEXT_MAX_ROOTS = 1000;
/** How long the list may show a tree skeleton before it renders roots alone. */
export const ISSUE_HIERARCHY_SKELETON_MS = 1500;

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

  // Last tree each chunk showed, for when its key changes.
  const previousRef = useRef<{ scope: string; byChunk: Map<string, HierarchyContextChunk> }>({ scope, byChunk: new Map() });
  if (previousRef.current.scope !== scope) previousRef.current = { scope, byChunk: new Map() };
  const chunkKeys = chunks.map((rootIds) => rootIds.join(","));
  const chunkData = chunks.map((_, index) => {
    const fresh = results[index]?.data;
    if (fresh) return { data: fresh, placeholder: false };
    const previous = previousRef.current.byChunk.get(chunkKeys[index]!);
    return { data: previous?.companyId === companyId ? previous : undefined, placeholder: true };
  });
  useEffect(() => {
    chunks.forEach((_, index) => {
      const fresh = results[index]?.data;
      if (fresh) previousRef.current.byChunk.set(chunkKeys[index]!, fresh);
    });
  });

  const signature = chunkData
    .map(({ data, placeholder }, index) => `${chunkKeys[index]}:${placeholder ? "p" : "f"}:${data ? results[index]?.dataUpdatedAt ?? "prev" : "-"}`)
    .join("|");
  const merged = useMemo(() => {
    const issuesById = new Map<string, Issue>();
    const childCountByParentId: Record<string, number> = {};
    const coveredRootIds = new Set<string>();
    let truncated = false;
    chunkData.forEach(({ data }, index) => {
      if (!data) return;
      for (const issue of data.issues) issuesById.set(issue.id, issue);
      Object.assign(childCountByParentId, data.childCountByParentId);
      truncated ||= data.truncated;
      for (const id of chunks[index]!) coveredRootIds.add(id);
    });
    return { issues: [...issuesById.values()], childCountByParentId, truncated, coveredRootIds };
    // `signature` captures every input that changes the merge.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  const active = queryEnabled && chunks.length > 0;
  const error = active ? results.find((result) => result.error)?.error ?? null : null;
  const anyData = chunkData.some(({ data }) => data);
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
