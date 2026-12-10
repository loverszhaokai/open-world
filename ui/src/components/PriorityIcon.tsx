import { taskPriorityLabels } from "../lib/task-priority";
import { useState } from "react";
import { ArrowUp, ArrowDown, Minus, AlertTriangle } from "lucide-react";
import { cn } from "../lib/utils";
import { priorityColor, priorityColorDefault } from "../lib/status-colors";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";

const priorityConfig: Record<string, { icon: typeof ArrowUp; color: string; label: string }> = {
  critical: { icon: AlertTriangle, color: priorityColor.critical ?? priorityColorDefault, label: "P0 · Critical" },
  high: { icon: ArrowUp, color: priorityColor.high ?? priorityColorDefault, label: "P1 · High" },
  medium: { icon: Minus, color: priorityColor.medium ?? priorityColorDefault, label: "P2 · Medium" },
  low: { icon: ArrowDown, color: priorityColor.low ?? priorityColorDefault, label: "P3 · Low" },
};

const allPriorities = ["critical", "high", "medium", "low"];

interface PriorityIconProps {
  priority: string;
  onChange?: (priority: string) => void;
  className?: string;
  showLabel?: boolean;
  showCode?: boolean;
}

export function PriorityIcon({ priority, onChange, className, showLabel, showCode }: PriorityIconProps) {
  const [open, setOpen] = useState(false);
  const config = priorityConfig[priority] ?? priorityConfig.medium!;
  const Icon = config.icon;

  const code = taskPriorityLabels[priority] ?? "P2";
  const icon = (
    <span
      className={cn(
        "inline-flex items-center justify-center shrink-0",
        config.color,
        onChange && !showLabel && "cursor-pointer",
        className
      )}
    >
      <Icon className="h-3.5 w-3.5" />
    </span>
  );

  const badge = <span aria-label={`Priority ${code}`} className="inline-flex shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground">{code}</span>;
  if (!onChange && showCode) return badge;
  if (!onChange) return showLabel ? <span className="inline-flex items-center gap-1.5">{icon}<span className="text-sm">{config.label}</span></span> : icon;

  const trigger = showCode ? (
    <button type="button" aria-label={`Change priority (current: ${config.label})`}
      className="relative z-10 inline-flex shrink-0 rounded focus-visible:outline-none focus-visible:ring-(length:--rad-3) focus-visible:ring-ring"
      onClick={(event) => event.stopPropagation()}>
      {badge}
    </button>
  ) : showLabel ? (
    <button
      type="button"
      aria-label={`Change priority (current: ${config.label})`}
      className="inline-flex min-h-5 items-center gap-1.5 cursor-pointer hover:bg-accent/50 rounded px-1 -mx-1 py-0.5 transition-colors"
    >
      {icon}
      <span className="text-sm">{config.label}</span>
    </button>
  ) : (
    <button
      type="button"
      data-slot="icon-button"
      aria-label={`Change priority (current: ${config.label})`}
      className="inline-flex cursor-pointer items-center justify-center rounded-sm focus-visible:outline-none focus-visible:ring-(length:--rad-3) focus-visible:ring-ring"
    >
      {icon}
    </button>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className="w-36 p-1" align="start">
        {allPriorities.map((p) => {
          const c = priorityConfig[p]!;
          const PIcon = c.icon;
          return (
            <Button
              key={p}
              variant="ghost"
              size="sm"
              className={cn("w-full justify-start gap-2 text-xs", p === priority && "bg-accent")}
              onClick={() => {
                onChange(p);
                setOpen(false);
              }}
            >
              <PIcon className={cn("h-3.5 w-3.5", c.color)} />
              {c.label}
            </Button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}
