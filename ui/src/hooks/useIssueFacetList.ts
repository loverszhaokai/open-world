import { useMemo } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { issuesApi, type IssueListFilters } from "../api/issues";
import { issueFacetRequests, type IssueFacetFilters } from "../lib/issue-facet-filters";
import { queryKeys } from "../lib/queryKeys";

const PAGE_SIZE = 100;

export function useIssueFacetList(companyId: string | null | undefined, facets: IssueFacetFilters, scope: IssueListFilters, enabled: boolean) {
  const requests = issueFacetRequests(facets, scope);
  const query = useInfiniteQuery({
    queryKey: [...queryKeys.issues.list(companyId ?? "__no-company__"), "facets", requests],
    initialPageParam: requests.map((_, index) => ({ index, offset: 0 })),
    queryFn: ({ pageParam, signal }) => Promise.all(pageParam.map(async ({ index, offset }) => ({
      index,
      offset,
      rows: await issuesApi.listCompact(companyId!, {
        ...requests[index], limit: PAGE_SIZE, offset, sortField: "updated", sortDir: "desc",
      }, { signal }),
    }))),
    getNextPageParam: (page) => {
      const next = page.filter(({ rows }) => rows.length === PAGE_SIZE)
        .map(({ index, offset }) => ({ index, offset: offset + PAGE_SIZE }));
      return next.length ? next : undefined;
    },
    enabled: enabled && !!companyId,
  });
  const issues = useMemo(() => {
    const rows = new Map<string, Issue>();
    for (const page of query.data?.pages ?? []) {
      for (const batch of page) for (const issue of batch.rows) rows.set(issue.id, issue as Issue);
    }
    return [...rows.values()];
  }, [query.data]);
  return { ...query, issues };
}
