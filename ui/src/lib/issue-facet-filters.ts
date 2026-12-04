import type { IssueListFilters } from "../api/issues";

export type IssueFacetFilters = { labels: string[]; projects: string[] };

export function issueFacetPath(kind: "labelId" | "projectId", id: string): string {
  return `/issues?${new URLSearchParams({ view: "all", [kind]: id })}`;
}

export function readIssueFacets(params: URLSearchParams): IssueFacetFilters {
  return {
    labels: [...new Set(params.getAll("labelId").filter(Boolean))],
    projects: [...new Set(params.getAll("projectId").filter(Boolean))],
  };
}

/** The API accepts one label/project per request; union within each facet, intersect across facets. */
export function issueFacetRequests(facets: IssueFacetFilters, scope: IssueListFilters): IssueListFilters[] {
  const projects = scope.projectId ? [scope.projectId] : facets.projects.length ? facets.projects : [undefined];
  const labels = facets.labels.length ? facets.labels : [scope.labelId];
  return projects.flatMap((projectId) => labels.map((labelId) => ({ ...scope, projectId, labelId })));
}
