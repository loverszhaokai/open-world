import type { PendingInteractionSummary } from "@paperclipai/shared";
import { X } from "lucide-react";
import { cn } from "../lib/utils";

const KIND_LABELS: Record<string, string> = {
  request_confirmation: "Confirmations",
  request_checkbox_confirmation: "Selections",
  ask_user_questions: "Questions",
  suggest_tasks: "Suggested tasks",
  request_item_verdicts: "Item verdicts",
  connection_intent: "Connections",
};

export function pendingInteractionKindLabel(kind: string) {
  return KIND_LABELS[kind] ?? kind.replace(/_/g, " ");
}

function formatHours(hours: number) {
  return hours >= 48 ? `${Math.round(hours)}h` : `${hours.toFixed(1).replace(/\.0$/, "")}h`;
}

/**
 * One line of company-wide pending load above the desk: how many, how long
 * they've waited, and one chip per kind. A chip narrows the desk to that kind,
 * sorted by the downstream work each one holds up.
 */
export function DecisionSummaryBar({
  summary,
  activeKind,
  onKindChange,
}: {
  summary: PendingInteractionSummary;
  activeKind: string | null;
  onKindChange: (kind: string | null) => void;
}) {
  if (summary.total === 0) return null;
  const kinds = Object.entries(summary.byKind).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const { lt24h, h24to72, gt72h } = summary.byAgeBucket;
  return (
    <section
      aria-label="Pending decisions summary"
      data-decision-summary
      className="space-y-2 rounded-xl border border-border bg-card px-4 py-3"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="text-sm font-semibold text-foreground">{summary.total} pending</span>
        <span data-age-bucket="lt24h">&lt;24h {lt24h}</span>
        <span data-age-bucket="h24to72">24–72h {h24to72}</span>
        <span
          data-age-bucket="gt72h"
          className={cn(gt72h > 0 && "font-medium text-amber-700 dark:text-amber-400")}
        >
          &gt;72h {gt72h}
        </span>
        {summary.oldestAgeHours != null && (
          <span>oldest {formatHours(summary.oldestAgeHours)}</span>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {kinds.map(([kind, count]) => {
          const active = activeKind === kind;
          return (
            <button
              key={kind}
              type="button"
              aria-pressed={active}
              data-summary-kind={kind}
              onClick={() => onKindChange(active ? null : kind)}
              className={cn(
                "inline-flex min-h-8 items-center gap-1.5 rounded-full border px-3 text-xs transition-colors",
                active
                  ? "border-foreground bg-foreground text-background"
                  : "border-border text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
            >
              {pendingInteractionKindLabel(kind)}
              <span className="font-semibold tabular-nums">{count}</span>
            </button>
          );
        })}
        {activeKind && (
          <button
            type="button"
            onClick={() => onKindChange(null)}
            className="inline-flex min-h-8 items-center gap-1 rounded-full px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <X className="h-3 w-3" />
            Show all
          </button>
        )}
      </div>
    </section>
  );
}
