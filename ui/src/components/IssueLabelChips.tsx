import { useState } from "react";
import type { IssueLabel } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { issueFacetPath } from "../lib/issue-facet-filters";

/** Shared by task rows and the detail header; editing stays in Properties. */
export function IssueLabelChips({ labels, onSelect, maxVisible }: {
  labels: IssueLabel[];
  maxVisible?: number;
  onSelect?: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const visibleLabels = expanded || maxVisible === undefined ? labels : labels.slice(0, maxVisible);
  const hiddenCount = labels.length - visibleLabels.length;
  if (!labels.length) return null;
  return <span className="inline-flex min-w-0 flex-wrap items-center gap-1" data-testid="issue-label-chips">
    {visibleLabels.map((label) => <Link
      key={label.id}
      to={issueFacetPath("labelId", label.id)}
      className="relative z-10 inline-flex max-w-40 items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={`Filter tasks by label ${label.name}`}
      title={label.name}
      onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") event.stopPropagation(); }}
      onClick={(event) => {
        event.stopPropagation();
        if (onSelect) { event.preventDefault(); onSelect(label.id); }
      }}
    >
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: label.color }} />
      <span className="truncate">{label.name}</span>
    </Link>)}
    {hiddenCount > 0 && <button
      type="button"
      className="relative z-10 rounded-full px-2 py-1 text-xs text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={`Show ${hiddenCount} more labels`}
      onClick={(event) => { event.stopPropagation(); setExpanded(true); }}
    >+{hiddenCount}</button>}
  </span>;
}
