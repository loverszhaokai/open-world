import { useEffect, useState } from "react";
import { Link } from "@/lib/router";
import { useQuery } from "@tanstack/react-query";
import type { Goal } from "@paperclipai/shared";
import { GOAL_STATUSES, GOAL_LEVELS, GOAL_STATUS_NOTE_MAX_LENGTH } from "@paperclipai/shared";
import { agentsApi } from "../api/agents";
import { goalsApi } from "../api/goals";
import { useCompany } from "../context/CompanyContext";
import { queryKeys } from "../lib/queryKeys";
import { StatusBadge } from "./StatusBadge";
import { formatDate, cn, agentUrl } from "../lib/utils";
import { Separator } from "@/components/ui/separator";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";

interface GoalPropertiesProps {
  goal: Goal;
  onUpdate?: (data: Record<string, unknown>) => void;
}

function PropertyRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-1.5">
      <span className="text-xs text-muted-foreground shrink-0 w-20 mt-0.5">{label}</span>
      <div className="flex items-center gap-1.5 min-w-0 flex-1 flex-wrap">{children}</div>
    </div>
  );
}

function label(s: string): string {
  return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function PickerButton({
  current,
  options,
  onChange,
  children,
}: {
  current: string;
  options: readonly string[];
  onChange: (value: string) => void;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button className="cursor-pointer hover:opacity-80 transition-opacity">
          {children}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-40 p-1" align="end">
        {options.map((opt) => (
          <Button
            key={opt}
            variant="ghost"
            size="sm"
            className={cn("w-full justify-start text-xs", opt === current && "bg-accent")}
            onClick={() => {
              onChange(opt);
              setOpen(false);
            }}
          >
            {label(opt)}
          </Button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

// Saves on blur or Enter. An emptied field is sent as null, which clears it.
function CommitField({
  value,
  onCommit,
  kind,
  ariaLabel,
  min,
  max,
  maxLength,
  placeholder,
}: {
  value: string | number | null;
  onCommit: (value: string | number | null) => void;
  kind: "int" | "text" | "multiline";
  ariaLabel: string;
  min?: number;
  max?: number;
  maxLength?: number;
  placeholder?: string;
}) {
  const stored = value == null ? "" : String(value);
  const [draft, setDraft] = useState(stored);
  useEffect(() => setDraft(stored), [stored]);

  const parsed: string | number | null =
    draft.trim() === "" ? null : kind === "int" ? Number(draft) : draft.trim();
  const invalid =
    kind === "int" &&
    parsed !== null &&
    (!Number.isInteger(parsed) || (min !== undefined && (parsed as number) < min) || (max !== undefined && (parsed as number) > max));

  const commit = () => {
    if (invalid) return;
    if (parsed === (value ?? null)) return;
    onCommit(parsed);
  };

  const common = {
    "aria-label": ariaLabel,
    "aria-invalid": invalid || undefined,
    value: draft,
    placeholder,
    onBlur: commit,
  };

  if (kind === "multiline") {
    return (
      <Textarea
        {...common}
        className="min-h-14 text-sm"
        onChange={(e) => setDraft(e.target.value)}
      />
    );
  }
  return (
    <Input
      {...common}
      type={kind === "int" ? "number" : "text"}
      inputMode={kind === "int" ? "numeric" : undefined}
      min={min}
      max={max}
      maxLength={maxLength}
      className={cn("h-7 text-sm", kind === "int" && "w-20")}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
    />
  );
}

export function GoalProperties({ goal, onUpdate }: GoalPropertiesProps) {
  const { selectedCompanyId } = useCompany();

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const { data: allGoals } = useQuery({
    queryKey: queryKeys.goals.list(selectedCompanyId!),
    queryFn: () => goalsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const ownerAgent = goal.ownerAgentId
    ? agents?.find((a) => a.id === goal.ownerAgentId)
    : null;

  const parentGoal = goal.parentId
    ? allGoals?.find((g) => g.id === goal.parentId)
    : null;

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <PropertyRow label="Status">
          {onUpdate ? (
            <PickerButton
              current={goal.status}
              options={GOAL_STATUSES}
              onChange={(status) => onUpdate({ status })}
            >
              <StatusBadge status={goal.status} />
            </PickerButton>
          ) : (
            <StatusBadge status={goal.status} />
          )}
        </PropertyRow>

        <PropertyRow label="Level">
          {onUpdate ? (
            <PickerButton
              current={goal.level}
              options={GOAL_LEVELS}
              onChange={(level) => onUpdate({ level })}
            >
              <span className="text-sm capitalize">{goal.level}</span>
            </PickerButton>
          ) : (
            <span className="text-sm capitalize">{goal.level}</span>
          )}
        </PropertyRow>

        <PropertyRow label="Owner">
          {ownerAgent ? (
            <Link
              to={agentUrl(ownerAgent)}
              className="text-sm hover:underline"
            >
              {ownerAgent.name}
            </Link>
          ) : (
            <span className="text-sm text-muted-foreground">None</span>
          )}
        </PropertyRow>

        {goal.parentId && (
          <PropertyRow label="Parent Goal">
            <Link
              to={`/goals/${goal.parentId}`}
              className="text-sm hover:underline"
            >
              {parentGoal?.title ?? goal.parentId.slice(0, 8)}
            </Link>
          </PropertyRow>
        )}
      </div>

      {onUpdate ? (
        <>
          <Separator />

          <div className="space-y-1">
            <PropertyRow label="Progress %">
              <CommitField
                kind="int"
                ariaLabel="Progress percent"
                min={0}
                max={100}
                placeholder="0–100"
                value={goal.progressPct}
                onCommit={(progressPct) => onUpdate({ progressPct })}
              />
            </PropertyRow>
            <PropertyRow label="Status note">
              <CommitField
                kind="text"
                ariaLabel="Status note"
                maxLength={GOAL_STATUS_NOTE_MAX_LENGTH}
                placeholder={`Up to ${GOAL_STATUS_NOTE_MAX_LENGTH} characters`}
                value={goal.statusNote}
                onCommit={(statusNote) => onUpdate({ statusNote })}
              />
            </PropertyRow>
            <PropertyRow label="Confidence">
              <CommitField
                kind="int"
                ariaLabel="Confidence"
                min={1}
                max={10}
                placeholder="1–10"
                value={goal.confidence}
                onCommit={(confidence) => onUpdate({ confidence })}
              />
            </PropertyRow>
            <PropertyRow label="Blockers">
              <CommitField
                kind="multiline"
                ariaLabel="Dependencies and blockers"
                placeholder="Dependencies or blockers"
                value={goal.blockers}
                onCommit={(blockers) => onUpdate({ blockers })}
              />
            </PropertyRow>
            <PropertyRow label="Blocked">
              <Checkbox
                aria-label="Blocked"
                checked={goal.blocked}
                onCheckedChange={(checked) => onUpdate({ blocked: checked === true })}
              />
            </PropertyRow>
          </div>
        </>
      ) : null}

      <Separator />

      <div className="space-y-1">
        <PropertyRow label="Created">
          <span className="text-sm">{formatDate(goal.createdAt)}</span>
        </PropertyRow>
        <PropertyRow label="Updated">
          <span className="text-sm">{formatDate(goal.updatedAt)}</span>
        </PropertyRow>
      </div>
    </div>
  );
}
