import type { Goal } from "@paperclipai/shared";
import { cn } from "../lib/utils";

type KeyResultFields = Pick<Goal, "progressPct" | "statusNote" | "confidence" | "blockers" | "blocked">;

// Unset fields render as a dash; showing 0% for "nobody filled this in" would
// read as "no progress", which is a different claim.
function Empty() {
  return <span className="text-muted-foreground/60">—</span>;
}

export function confidenceTone(confidence: number): string {
  if (confidence >= 7) return "text-green-600 dark:text-green-400";
  if (confidence >= 4) return "text-amber-600 dark:text-amber-400";
  return "text-red-600 dark:text-red-400";
}

export function GoalKeyResultCells({ goal, className }: { goal: KeyResultFields; className?: string }) {
  const progress = goal.progressPct;
  const blockerText = goal.blockers?.trim() || null;

  return (
    <div
      className={cn("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums md:flex-nowrap", className)}
      data-testid="goal-kr-cells"
    >
      <span className="flex w-20 shrink-0 items-center gap-1.5" aria-label="Progress">
        {progress == null ? (
          <Empty />
        ) : (
          <>
            <span className="w-8 text-right">{progress}%</span>
            <span className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
              <span
                className="block h-full rounded-full bg-primary"
                style={{ width: `${progress}%` }}
              />
            </span>
          </>
        )}
      </span>

      <span className="min-w-0 flex-1 truncate md:w-36 md:flex-none" title={goal.statusNote ?? undefined} aria-label="Status">
        {goal.statusNote ? goal.statusNote : <Empty />}
      </span>

      <span className="w-6 shrink-0 text-center font-medium" aria-label="Confidence">
        {goal.confidence == null ? (
          <Empty />
        ) : (
          <span className={confidenceTone(goal.confidence)}>{goal.confidence}</span>
        )}
      </span>

      <span
        className={cn(
          "flex min-w-0 basis-full items-center gap-1.5 md:w-36 md:basis-auto md:flex-none",
          goal.blocked && "text-red-600 dark:text-red-400",
          // On narrow screens this cell takes its own line; skip that line when empty.
          !blockerText && !goal.blocked && "hidden md:flex",
        )}
        title={blockerText ?? undefined}
        aria-label="Dependencies and blockers"
      >
        {goal.blocked ? (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-500" aria-label="Blocked" />
        ) : null}
        {blockerText ? (
          <span className="min-w-0 truncate">{blockerText}</span>
        ) : goal.blocked ? (
          <span>Blocked</span>
        ) : (
          <Empty />
        )}
      </span>
    </div>
  );
}
