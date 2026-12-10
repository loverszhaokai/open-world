import type { Goal } from "@paperclipai/shared";
import { cn, formatDateTime } from "../lib/utils";
import { timeAgo } from "../lib/timeAgo";

/**
 * Row cells for the /goals overview. Same fields as the Sub-Goals columns on the
 * goal detail page (both read the one company goals list), minus the confidence
 * number: it has no agreed name or scale yet, so the overview leaves it to the
 * detail page instead of showing a bare coloured digit.
 *
 * Widths are fixed from `lg` up so every row lines up under
 * GoalOverviewColumnHeader; below `lg` the cells wrap under the title.
 */

type OverviewFields = Pick<
  Goal,
  "progressPct" | "statusNote" | "blockers" | "blocked" | "ownerAgentId" | "updatedAt" | "status"
>;

export interface GoalOwnerInfo {
  name: string;
}

const COLUMN = {
  progress: "lg:w-24",
  note: "lg:w-48",
  blockers: "lg:w-44",
  owner: "lg:w-32",
  status: "w-(--sz-4_75rem)",
} as const;

function Empty({ label = "—" }: { label?: string }) {
  return <span className="text-muted-foreground/60">{label}</span>;
}

/** Desktop-only header; on narrow screens each value carries its own label. */
export function GoalOverviewColumnHeader({ className }: { className?: string }) {
  return (
    <div
      className={cn(
        "hidden lg:flex items-center gap-3 px-3 py-1.5 text-(length:--text-nano) font-medium uppercase tracking-wide text-muted-foreground",
        className,
      )}
      data-testid="goal-overview-header"
    >
      <span className="flex-1">Goal</span>
      <span className={cn("shrink-0", COLUMN.progress)}>Progress</span>
      <span className={cn("shrink-0", COLUMN.note)}>Latest update</span>
      <span className={cn("shrink-0", COLUMN.blockers)}>Blockers / deps</span>
      <span className={cn("shrink-0", COLUMN.owner)}>Owner</span>
      <span className={cn("shrink-0 text-right", COLUMN.status)}>Status</span>
    </div>
  );
}

export function GoalOverviewCells({
  goal,
  owner,
  className,
}: {
  goal: OverviewFields;
  /** Resolved owner; undefined while the owner is set but not (yet) resolvable. */
  owner: GoalOwnerInfo | null | undefined;
  className?: string;
}) {
  const progress = goal.progressPct;
  const note = goal.statusNote?.trim() || null;
  const blockerText = goal.blockers?.trim() || null;
  const editedAt = new Date(goal.updatedAt);
  // updatedAt moves on any field edit (title, status, ...), so it is labelled as
  // the record's edit time, never as "progress updated".
  const editedTitle = `Goal record last edited ${formatDateTime(editedAt)} (any field — not a progress timestamp)`;

  return (
    <div
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums lg:flex-nowrap",
        className,
      )}
      data-testid="goal-overview-cells"
    >
      <span className={cn("flex w-24 shrink-0 items-center gap-1.5", COLUMN.progress)} aria-label="Progress">
        {progress == null ? (
          <Empty />
        ) : (
          <>
            <span className="w-9 shrink-0 text-right">{progress}%</span>
            <span className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
              <span
                className={cn("block h-full rounded-full", progress >= 100 ? "bg-green-600" : "bg-primary")}
                style={{ width: `${Math.max(0, Math.min(100, progress))}%` }}
              />
            </span>
          </>
        )}
      </span>

      <span
        // Touch screens have no hover title, so narrow layouts wrap instead of truncating.
        className={cn("min-w-0 flex-1 break-words line-clamp-3 lg:line-clamp-none lg:truncate lg:flex-none", COLUMN.note)}
        title={note ?? undefined}
        aria-label="Latest update"
      >
        {note ?? <Empty />}
      </span>

      <span
        className={cn(
          "flex min-w-0 basis-full items-start gap-1.5 lg:basis-auto lg:flex-none lg:items-center",
          COLUMN.blockers,
          goal.blocked && "text-red-600 dark:text-red-400",
          // Narrow screens give this its own line; drop the line when there is nothing to say.
          !blockerText && !goal.blocked && "hidden lg:flex",
        )}
        title={blockerText ?? undefined}
        aria-label="Blockers and dependencies"
      >
        {goal.blocked ? (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-500" aria-label="Blocked" />
        ) : null}
        <span className="shrink-0 text-muted-foreground lg:hidden">Blockers:</span>
        {blockerText ? (
          <span className="min-w-0 break-words line-clamp-3 lg:line-clamp-none lg:truncate">{blockerText}</span>
        ) : goal.blocked ? (
          <span>Blocked</span>
        ) : (
          <Empty />
        )}
      </span>

      <span
        className={cn("flex min-w-0 basis-full items-baseline gap-1.5 lg:basis-auto lg:flex-col lg:items-start lg:gap-0", COLUMN.owner)}
        aria-label="Owner"
      >
        <span className="shrink-0 text-muted-foreground lg:hidden">Owner:</span>
        <span className="min-w-0 max-w-full truncate" title={owner?.name}>
          {!goal.ownerAgentId ? (
            <Empty label="Not set" />
          ) : owner ? (
            owner.name
          ) : (
            <Empty />
          )}
        </span>
        <span
          className="shrink-0 text-(length:--text-nano) text-muted-foreground"
          title={editedTitle}
          aria-label="Record last edited"
        >
          <span className="lg:hidden">· </span>edited {timeAgo(editedAt)}
        </span>
      </span>
    </div>
  );
}

/** Fixed-width slot so `active` and `planned` badges don't shift the columns. */
export function GoalOverviewStatusSlot({ children }: { children: React.ReactNode }) {
  return <span className={cn("flex shrink-0 justify-end", COLUMN.status)}>{children}</span>;
}
