import { useState } from "react";
import type { Issue } from "@paperclipai/shared";
import { User } from "lucide-react";
import { AgentIdentity } from "@/components/AgentIdentity";
import type { AvatarAgent } from "./AgentAvatar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "../lib/utils";
import { Identity } from "./Identity";

type PickerAgent = AvatarAgent & { id: string; name: string };

/**
 * Inline "Responsible" cell for task rows: shows the current assignee (or a
 * dashed "Assignee" placeholder) and opens a searchable picker on click.
 * Clicks never bubble to the row, so picking someone does not open the task.
 * The row link is suppressed on the wrapper, not the trigger: Radix skips its
 * open toggle when the trigger's own onClick has already called preventDefault.
 * Shared by the task list and the inbox so both rows behave the same.
 */
export function IssueAssigneeInlinePicker({
  issue,
  agents,
  currentUserId,
  assigneeUserLabel,
  assigneeUserAvatarUrl,
  onAssign,
}: {
  issue: Pick<Issue, "assigneeAgentId" | "assigneeUserId">;
  agents?: PickerAgent[];
  currentUserId: string | null;
  assigneeUserLabel?: string | null;
  assigneeUserAvatarUrl?: string | null;
  onAssign: (assigneeAgentId: string | null, assigneeUserId: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const assigneeAgent = issue.assigneeAgentId
    ? agents?.find((agent) => agent.id === issue.assigneeAgentId)
    : undefined;

  const assign = (assigneeAgentId: string | null, assigneeUserId: string | null) => {
    onAssign(assigneeAgentId, assigneeUserId);
    setOpen(false);
    setSearch("");
  };

  return (
    <span className="flex w-full min-w-0" onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}>
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) setSearch("");
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label="Change responsible"
            className="flex w-full shrink-0 items-center overflow-hidden rounded-md px-2 py-1 transition-colors hover:bg-accent/50"
          >
            {assigneeAgent ? (
              <AgentIdentity agent={assigneeAgent} size="sm" className="min-w-0" />
            ) : issue.assigneeUserId ? (
              <Identity
                name={assigneeUserLabel ?? "User"}
                avatarUrl={assigneeUserAvatarUrl ?? null}
                size="sm"
                className="min-w-0"
              />
            ) : (
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-dashed border-muted-foreground/35 bg-muted/30">
                  <User className="h-3.5 w-3.5" />
                </span>
                Assignee
              </span>
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent
          className="w-56 p-1"
          align="end"
          onClick={(e) => e.stopPropagation()}
          onPointerDownOutside={() => setSearch("")}
        >
          <input
            className="mb-1 w-full border-b border-border bg-transparent px-2 py-1.5 text-xs outline-none placeholder:text-muted-foreground/50"
            placeholder="Search responsible..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            autoFocus
          />
          <div className="max-h-48 overflow-y-auto overscroll-contain">
            <button
              type="button"
              className={cn(
                "flex w-full items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-accent/50",
                !issue.assigneeAgentId && !issue.assigneeUserId && "bg-accent",
              )}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                assign(null, null);
              }}
            >
              No responsible
            </button>
            {currentUserId && (
              <button
                type="button"
                className={cn(
                  "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-accent/50",
                  issue.assigneeUserId === currentUserId && "bg-accent",
                )}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  assign(null, currentUserId);
                }}
              >
                <User className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span>Me</span>
              </button>
            )}
            {(agents ?? [])
              .filter((agent) => {
                if (!search.trim()) return true;
                return agent.name.toLowerCase().includes(search.toLowerCase());
              })
              .map((agent) => (
                <button
                  type="button"
                  key={agent.id}
                  className={cn(
                    "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-accent/50",
                    issue.assigneeAgentId === agent.id && "bg-accent",
                  )}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    assign(agent.id, null);
                  }}
                >
                  <AgentIdentity agent={agent} size="sm" className="min-w-0" />
                </button>
              ))}
          </div>
        </PopoverContent>
      </Popover>
    </span>
  );
}
