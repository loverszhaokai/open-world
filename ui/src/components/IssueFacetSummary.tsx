import type { IssueFacetFilters } from "../lib/issue-facet-filters";

export function IssueFacetSummary({ filters, labels, projects, onChange }: {
  filters: IssueFacetFilters;
  labels?: { id: string; name: string }[];
  projects?: { id: string; name: string }[];
  onChange: (patch: Partial<IssueFacetFilters>) => void;
}) {
  if (!filters.labels.length && !filters.projects.length) return null;
  return <div className="flex flex-wrap items-center gap-2" aria-label="Active task filters">
    {(["labels", "projects"] as const).flatMap((kind) => filters[kind].map((id) => {
      const name = (kind === "labels" ? labels : projects)?.find((item) => item.id === id)?.name ?? id;
      const caption = `${kind === "labels" ? "Label" : "Project"}: ${name}`;
      return <button key={`${kind}:${id}`} type="button"
        className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        aria-label={`Remove filter ${caption}`}
        onClick={() => onChange({ [kind]: filters[kind].filter((value) => value !== id) })}
      >{caption}<span aria-hidden="true">×</span></button>;
    }))}
    <button type="button" className="text-xs text-muted-foreground hover:text-foreground" onClick={() => onChange({ labels: [], projects: [] })}>Clear label/project filters</button>
  </div>;
}
