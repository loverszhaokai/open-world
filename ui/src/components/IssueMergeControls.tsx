import type { Issue, IssueMergeTarget } from "@paperclipai/shared";
import { GitMerge } from "lucide-react";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { IssueReferencePill } from "./IssueReferencePill";
import { StatusIcon } from "./StatusIcon";
import { cn } from "../lib/utils";

/** The fields the merge picker reads from a candidate task. */
export type IssueMergeCandidate = Pick<
  Issue,
  "id" | "identifier" | "title" | "status"
>;

/**
 * "Merge into…" in the task action menu. It sits here rather than only in the
 * properties panel because the panel is collapsed in the chat view, where the
 * duplicate is usually noticed (PEN-1859).
 */
export function IssueMergeMenuItem({
  disabled,
  onSelect,
}: {
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      disabled={disabled}
      className="flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded hover:bg-accent/50 disabled:opacity-50 disabled:pointer-events-none"
      onClick={onSelect}
    >
      <GitMerge className="h-3 w-3" />
      Merge into...
    </button>
  );
}

/** Shown on a merged task so its new home is one click away, not buried in comments. */
export function IssueMergedNotice({
  target,
  className,
}: {
  target: IssueMergeTarget;
  className?: string;
}) {
  return (
    <div
      role="status"
      data-testid="issue-merged-notice"
      className={cn(
        "flex flex-wrap items-center gap-2 rounded-md bg-muted/50 px-3 py-2 text-sm text-muted-foreground",
        className,
      )}
    >
      <GitMerge className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span>Merged into</span>
      <IssueReferencePill
        variant="property"
        issue={{
          id: target.id,
          identifier: target.identifier ?? target.id,
          title: target.title,
          status: target.status,
        }}
        className="min-w-0 max-w-full"
      />
    </div>
  );
}

export function IssueMergeDialog({
  open,
  onOpenChange,
  sourceLabel,
  candidates,
  candidatesLoading,
  search,
  onSearchChange,
  selectedTarget,
  onSelectTarget,
  note,
  onNoteChange,
  cancelSource,
  onCancelSourceChange,
  pending,
  error,
  onMerge,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Identifier (or title) of the task being merged away. */
  sourceLabel: string;
  candidates: IssueMergeCandidate[];
  candidatesLoading: boolean;
  search: string;
  onSearchChange: (search: string) => void;
  selectedTarget: IssueMergeCandidate | null;
  onSelectTarget: (target: IssueMergeCandidate) => void;
  note: string;
  onNoteChange: (note: string) => void;
  cancelSource: boolean;
  onCancelSourceChange: (cancelSource: boolean) => void;
  pending: boolean;
  error?: string | null;
  onMerge: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
    >
      <DialogContent
        showCloseButton={!pending}
        className="max-h-(--sz-calc-18) overflow-y-auto sm:max-w-md"
      >
        <DialogHeader>
          <DialogTitle>Merge {sourceLabel} into another task</DialogTitle>
          <DialogDescription>
            {sourceLabel} becomes a subtask of the task you pick, and both tasks
            get a comment linking to the other.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <input
            className="w-full rounded border border-border bg-transparent px-2 py-1.5 text-xs outline-none placeholder:text-muted-foreground/50"
            placeholder="Search tasks..."
            value={search}
            disabled={pending}
            autoFocus
            onChange={(event) => onSearchChange(event.target.value)}
          />
          <div
            role="listbox"
            aria-label="Merge target"
            className="max-h-48 overflow-y-auto overscroll-contain rounded border border-border p-1"
          >
            {candidates.map((candidate) => (
              <button
                key={candidate.id}
                role="option"
                aria-selected={candidate.id === selectedTarget?.id}
                disabled={pending}
                className={cn(
                  "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-accent/50 disabled:pointer-events-none",
                  candidate.id === selectedTarget?.id && "bg-accent",
                )}
                onClick={() => onSelectTarget(candidate)}
              >
                <StatusIcon status={candidate.status} className="h-3 w-3" />
                <span className="truncate">
                  {candidate.identifier ? `${candidate.identifier} ` : ""}
                  {candidate.title}
                </span>
              </button>
            ))}
            {candidatesLoading ? (
              <div className="px-2 py-2 text-xs text-muted-foreground">
                Searching tasks...
              </div>
            ) : candidates.length === 0 ? (
              <div className="px-2 py-2 text-xs text-muted-foreground">
                No matching tasks.
              </div>
            ) : null}
          </div>
        </div>

        <textarea
          className="w-full rounded border border-border bg-transparent px-2 py-1.5 text-xs outline-none placeholder:text-muted-foreground/50"
          rows={2}
          placeholder="Why are these the same work? (optional)"
          value={note}
          disabled={pending}
          onChange={(event) => onNoteChange(event.target.value)}
        />

        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={cancelSource}
            disabled={pending}
            onChange={(event) => onCancelSourceChange(event.target.checked)}
          />
          Cancel {sourceLabel} after merging
        </label>

        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}

        <DialogFooter>
          <Button
            variant="outline"
            disabled={pending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            disabled={pending || !selectedTarget}
            onClick={onMerge}
          >
            {pending
              ? "Merging…"
              : selectedTarget
                ? `Merge into ${selectedTarget.identifier ?? selectedTarget.title}`
                : "Merge"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
