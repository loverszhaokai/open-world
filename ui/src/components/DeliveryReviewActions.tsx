import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, ChevronDown, FileText, Loader2, MessageCircleQuestion, UserRoundPen } from "lucide-react";
import type { Agent, AttentionDeliveryDetail, AttentionDeliverySummaryPart } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { issuesApi } from "../api/issues";
import { useToastActions } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { relativeTime } from "../lib/utils";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

const MISSING_LABEL: Record<AttentionDeliverySummaryPart, string> = {
  conclusion: "结论",
  numbers: "关键数字",
  document: "文档链接",
};

type DeliveryAction = "accept" | "follow_up" | "reassign";

interface DeliveryReviewActionsProps {
  issueId: string;
  companyId: string;
  detail: AttentionDeliveryDetail;
  agentMap?: Map<string, Agent>;
  /** Rendered at the left of the action row — the decisions-row disclosure toggle. */
  footerSlot?: ReactNode;
}

/**
 * Delivery card (PEN-1076): the summary of an agent-owned `in_review` issue and
 * the three acceptance verbs. Every verb goes through the ordinary issue routes,
 * so it carries exactly the permissions the issue page already has:
 *   通过     → PATCH status `done`
 *   追问一句 → board comment, which wakes the assignee (`issue_commented`)
 *   转给…    → PATCH assignee + status `todo`, which wakes the new owner
 * A missing summary is flagged, never enforced.
 */
export function DeliveryReviewActions({ issueId, companyId, detail, agentMap, footerSlot }: DeliveryReviewActionsProps) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [note, setNote] = useState("");
  const trimmed = note.trim();

  const decide = useMutation<unknown, Error, { action: DeliveryAction; agent?: Agent }>({
    mutationFn: ({ action, agent }) => {
      if (action === "accept") {
        return issuesApi.update(issueId, { status: "done", ...(trimmed ? { comment: trimmed } : {}) });
      }
      if (action === "follow_up") return issuesApi.addComment(issueId, trimmed);
      if (!agent) throw new Error("Pick an agent to reassign to.");
      return issuesApi.update(issueId, {
        assigneeAgentId: agent.id,
        assigneeUserId: null,
        status: "todo",
        ...(trimmed ? { comment: trimmed } : {}),
      });
    },
    onSuccess: (result, { action, agent }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issueId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.activity(issueId) });
      setNote("");
      pushToast({
        title: action === "accept"
          ? acceptToastTitle(result)
          : action === "follow_up"
            ? `已追问 — ${detail.deliveredByAgentName ?? "the assignee"} will be woken.`
            : `已转给 ${agent?.name ?? "the new owner"}.`,
        tone: "success",
      });
    },
    onError: (error) => {
      pushToast({
        title: "Could not record the decision",
        body: error instanceof Error ? error.message : "Please try again.",
        tone: "error",
      });
    },
  });

  const pending = decide.isPending;
  const runningFor = (action: DeliveryAction) => pending && decide.variables?.action === action;
  const reviewerBlocksAccept = detail.reviewerAgentId !== null;
  const reassignTargets = [...(agentMap?.values() ?? [])]
    .filter((agent) => agent.status !== "terminated" && agent.id !== detail.deliveredByAgentId)
    .sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="flex flex-col gap-3" data-testid="delivery-card">
      <DeliverySummary detail={detail} />
      <Textarea
        value={note}
        onChange={(event) => setNote(event.target.value)}
        placeholder="写一句 — 追问时必填，通过 / 转给时作为附言…"
        className="min-h-16 text-sm"
        data-testid="delivery-note"
        disabled={pending}
      />
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        {footerSlot ?? <span className="hidden sm:block" />}
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full sm:w-auto"
                disabled={pending || reassignTargets.length === 0}
                data-testid="delivery-reassign"
              >
                {runningFor("reassign") ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                ) : (
                  <UserRoundPen className="h-3.5 w-3.5" aria-hidden />
                )}
                转给…
                <ChevronDown className="h-3 w-3" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-72 overflow-y-auto">
              {reassignTargets.map((agent) => (
                <DropdownMenuItem key={agent.id} onClick={() => decide.mutate({ action: "reassign", agent })}>
                  {agent.name}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full sm:w-auto"
            disabled={pending || !trimmed}
            title={!trimmed ? "先写一句再追问" : undefined}
            onClick={() => decide.mutate({ action: "follow_up" })}
            data-testid="delivery-follow-up"
          >
            {runningFor("follow_up") ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
            ) : (
              <MessageCircleQuestion className="h-3.5 w-3.5" aria-hidden />
            )}
            追问一句
          </Button>
          <Button
            type="button"
            size="sm"
            className="w-full sm:w-auto"
            disabled={pending || reviewerBlocksAccept}
            title={reviewerBlocksAccept
              ? `审查阶段由 ${detail.reviewerAgentName ?? "an agent reviewer"} 负责，等它给结论`
              : undefined}
            onClick={() => decide.mutate({ action: "accept" })}
            data-testid="delivery-accept"
          >
            {runningFor("accept") ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />
            )}
            通过
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * The execution policy may turn a `done` PATCH into the start of a review stage,
 * so the toast follows the status the server actually returned (PEN-1096).
 */
function acceptToastTitle(result: unknown) {
  const status = result && typeof result === "object" && "status" in result ? result.status : null;
  if (status === "done") return "已通过 — issue marked done.";
  if (status === "in_review") return "已通过 — 已进入审查阶段，等审查人给结论。";
  return typeof status === "string" ? `已提交 — issue 当前状态 ${status}。` : "已提交。";
}

function DeliverySummary({ detail }: { detail: AttentionDeliveryDetail }) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-sm" data-testid="delivery-summary">
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <span>
          {detail.deliveredByAgentName ?? "Agent"} 交付于 {relativeTime(detail.inReviewSince)}
        </span>
        {detail.overdue && (
          <Badge variant="outline" className="border-amber-400/70 text-amber-800 dark:text-amber-200" data-testid="delivery-overdue">
            超 24h 未验收
          </Badge>
        )}
        {detail.missing.length > 0 && (
          <Badge variant="outline" className="border-destructive/50 text-destructive" data-testid="delivery-missing">
            缺交付摘要：{detail.missing.map((part) => MISSING_LABEL[part]).join("、")}
          </Badge>
        )}
        {detail.reviewerAgentName && <span>· 审查人 {detail.reviewerAgentName}</span>}
      </div>
      {detail.conclusionLines.length > 0 && (
        <ul className="flex flex-col gap-0.5" aria-label="结论">
          {detail.conclusionLines.map((line, index) => (
            <li key={index} className="text-foreground">{line}</li>
          ))}
        </ul>
      )}
      {detail.keyNumbers.length > 0 && (
        <ul className="flex flex-col gap-0.5 font-mono text-xs text-foreground" aria-label="关键数字">
          {detail.keyNumbers.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      )}
      {detail.document && (
        <Link
          to={detail.document.href}
          className="inline-flex items-center gap-1 self-start text-xs font-medium text-primary hover:underline"
          onClick={(event) => event.stopPropagation()}
        >
          <FileText className="h-3.5 w-3.5" aria-hidden />
          {detail.document.title?.trim() || detail.document.key}
        </Link>
      )}
    </div>
  );
}
