import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Eye, EyeOff } from "lucide-react";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";
import { useToastActions } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { Button } from "@/components/ui/button";

/**
 * Two board-user signals that are separate from agent-reported `done`
 * (PEN-247): ✅ 接受 (per issue) and 已看完 (per user).
 */
export function IssueAcceptanceControls({
  issue,
}: {
  issue: Pick<Issue, "id" | "identifier" | "companyId" | "status" | "acceptedAt" | "mySeenAt">;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issue.id) });
    if (issue.identifier) {
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issue.identifier) });
    }
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(issue.companyId) });
  };
  const onError = (error: unknown) =>
    pushToast({
      title: "操作失败",
      body: error instanceof Error ? error.message : String(error),
      tone: "error",
    });

  const accepted = Boolean(issue.acceptedAt);
  const seen = Boolean(issue.mySeenAt);
  const canAccept = issue.status === "done" || issue.status === "in_review";

  const acceptance = useMutation({
    mutationFn: async (): Promise<unknown> =>
      accepted ? issuesApi.revokeAcceptance(issue.id) : issuesApi.accept(issue.id),
    onSuccess: refresh,
    onError,
  });
  const seenMark = useMutation({
    mutationFn: async (): Promise<unknown> =>
      seen ? issuesApi.unmarkSeen(issue.id) : issuesApi.markSeen(issue.id),
    onSuccess: refresh,
    onError,
  });

  return (
    <div className="flex shrink-0 items-center gap-1" data-slot="issue-acceptance-controls">
      {canAccept || accepted ? (
        <Button
          variant={accepted ? "secondary" : "outline"}
          size="xs"
          disabled={acceptance.isPending}
          onClick={() => acceptance.mutate()}
          title={accepted ? "已接受，点击撤销" : "接受这个成果（之后再评论会开子单，不 reopen）"}
          aria-pressed={accepted}
        >
          <CheckCircle2 className={cn("h-3.5 w-3.5", accepted && "text-green-600")} />
          {accepted ? "已接受" : "接受"}
        </Button>
      ) : null}
      <Button
        variant="ghost"
        size="xs"
        disabled={seenMark.isPending}
        onClick={() => seenMark.mutate()}
        title={seen ? "已看完，点击取消" : "标记已看完（列表可隐藏，有新评论会重新出现）"}
        aria-pressed={seen}
      >
        {seen ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
        {seen ? "已看完" : "看完"}
      </Button>
    </div>
  );
}
