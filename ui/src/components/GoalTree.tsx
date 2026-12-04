import type { Goal } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { StatusBadge } from "./StatusBadge";
import { GoalKeyResultCells } from "./GoalKeyResultCells";
import { ChevronRight } from "lucide-react";
import { cn } from "../lib/utils";
import { sortGoalSiblings, splitGoalTitle } from "../lib/goal-order";
import { useState } from "react";

interface GoalTreeProps {
  goals: Goal[];
  goalLink?: (goal: Goal) => string;
  onSelect?: (goal: Goal) => void;
  /** Drop the outer border when the caller already supplies a surface. */
  bare?: boolean;
  /** Show progress / status / confidence / blocker columns on each row. */
  showKeyResults?: boolean;
}

interface GoalNodeProps {
  goal: Goal;
  children: Goal[];
  allGoals: Goal[];
  depth: number;
  goalLink?: (goal: Goal) => string;
  onSelect?: (goal: Goal) => void;
  showKeyResults?: boolean;
}

function GoalNode({ goal, children, allGoals, depth, goalLink, onSelect, showKeyResults }: GoalNodeProps) {
  const [expanded, setExpanded] = useState(true);
  const hasChildren = children.length > 0;
  const link = goalLink?.(goal);
  // Long titles get collapsed to their label in the list; the quantified tail
  // stays visible but dimmed, and the full string is kept in the title attr.
  const { label, detail } = splitGoalTitle(goal.title);

  const inner = (
    <>
      {hasChildren ? (
        <button
          className="p-0.5"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setExpanded(!expanded);
          }}
          aria-label={`${goal.title} subtree`}
          aria-expanded={expanded}
        >
          <ChevronRight
            className={cn("h-3 w-3 transition-transform", expanded && "rotate-90")}
          />
        </button>
      ) : (
        <span className="w-4" />
      )}
      <span className="text-xs text-muted-foreground capitalize">{goal.level}</span>
      <span className="flex-1 min-w-0 truncate" title={goal.title}>
        {label}
        {detail ? (
          <span className="ml-1.5 text-muted-foreground font-normal">{detail}</span>
        ) : null}
      </span>
      {showKeyResults ? (
        // Narrow screens: the columns drop to their own line under the title.
        <GoalKeyResultCells
          goal={goal}
          className="order-last basis-full pl-6 md:order-none md:basis-auto md:pl-0"
        />
      ) : null}
      <StatusBadge status={goal.status} />
    </>
  );

  const classes = cn(
    "flex items-center gap-2 px-3 py-1.5 text-sm transition-colors cursor-pointer hover:bg-accent/50",
    showKeyResults && "flex-wrap gap-y-1 md:flex-nowrap",
  );

  return (
    <div>
      {link ? (
        <Link
          to={link}
          className={cn(classes, "no-underline text-inherit")}
          style={{ paddingLeft: `${depth * 16 + 12}px` }}
        >
          {inner}
        </Link>
      ) : (
        <div
          className={classes}
          style={{ paddingLeft: `${depth * 16 + 12}px` }}
          onClick={() => onSelect?.(goal)}
        >
          {inner}
        </div>
      )}
      {hasChildren && expanded && (
        <div>
          {sortGoalSiblings(children).map((child) => (
            <GoalNode
              key={child.id}
              goal={child}
              children={allGoals.filter((g) => g.parentId === child.id)}
              allGoals={allGoals}
              depth={depth + 1}
              goalLink={goalLink}
              onSelect={onSelect}
              showKeyResults={showKeyResults}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function GoalTree({ goals, goalLink, onSelect, bare = false, showKeyResults = false }: GoalTreeProps) {
  const goalIds = new Set(goals.map((g) => g.id));
  const roots = sortGoalSiblings(goals.filter((g) => !g.parentId || !goalIds.has(g.parentId)));

  if (goals.length === 0) {
    return <p className="text-sm text-muted-foreground">No goals.</p>;
  }

  return (
    <div className={bare ? "py-1" : "border border-border py-1"}>
      {roots.map((goal) => (
        <GoalNode
          key={goal.id}
          goal={goal}
          children={goals.filter((g) => g.parentId === goal.id)}
          allGoals={goals}
          depth={0}
          goalLink={goalLink}
          onSelect={onSelect}
          showKeyResults={showKeyResults}
        />
      ))}
    </div>
  );
}
