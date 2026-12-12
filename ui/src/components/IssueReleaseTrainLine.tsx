import { useQuery } from "@tanstack/react-query";
import type { ReleaseTrainIssueStatus } from "@paperclipai/shared";
import { isExtraTrain } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { dashboardApi } from "@/api/dashboard";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { departsInLabel } from "./ReleaseTrainCard";

// Same cadence as the dashboard card: QUEUE / roll call change a few times a day.
const RELEASE_TRAIN_REFRESH_MS = 5 * 60 * 1000;

/** "2026-12-01T08:00:00.000Z" → "12-01 08:00 UTC". */
export function utcLabel(iso: string): string {
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)} UTC`;
}

const WAITING_LABEL: Partial<Record<ReleaseTrainIssueStatus["state"], string>> = {
  waiting: "排队中",
  blocked: "没排上",
  not_queued: "没排车",
};

/** 加开班（PEN-473）标一下：固定班一看班次名就知道，加开班不在时刻表上（PEN-1881）。 */
function trainName(version: string, kind?: ReleaseTrainIssueStatus["kind"]): string {
  if (kind === "recovery") return `${version}（恢复班）`;
  return isExtraTrain(version) ? `${version}（加开班）` : version;
}

/** The lead of the line: where the ticket stands on the release train. */
export function issueTrainHeadline(status: ReleaseTrainIssueStatus, now: Date): string | null {
  switch (status.state) {
    case "shipped":
      return status.version
        ? `已上线：${trainName(status.version, status.kind)}（${utcLabel(status.deployedAt ?? status.departsAt!)}）`
        : "已上线";
    case "scheduled":
    case "merged":
      return status.version && status.departsAt
        ? `预计上 ${trainName(status.version, status.kind)}（${utcLabel(status.departsAt)}，${departsInLabel(status.departsAt, now)}）`
        : "并入的单还没排上";
    case "none":
      return null;
    default:
      return WAITING_LABEL[status.state] ?? null;
  }
}

/** One line at the top of the issue page (PEN-475), read off the release train files. */
export function IssueReleaseTrainLineView({ status, now = new Date() }: { status: ReleaseTrainIssueStatus; now?: Date }) {
  const headline = issueTrainHeadline(status, now);
  if (!status.available || !headline) return null;
  const onTrack = status.state === "shipped" || status.state === "scheduled" || status.state === "merged";
  return (
    <div
      className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-md border border-border px-3 py-1.5 text-xs"
      data-testid="issue-release-train"
    >
      <Link to="/dashboard#release-train" className="font-semibold underline-offset-2 hover:underline">
        发车
      </Link>
      <span className={cn("font-medium", !onTrack && "text-amber-700 dark:text-amber-400")}>{headline}</span>
      {status.commit && <span className="font-mono text-muted-foreground">{status.commit}</span>}
      {status.redline.length > 0 && <span className="text-muted-foreground">红线 {status.redline.join("/")}</span>}
      {status.note && <span className="text-muted-foreground">{status.note}</span>}
      {status.state !== "shipped" && status.lastDeferred && (
        <span className="text-muted-foreground">
          上次 <span className="font-mono">{status.lastDeferred.version}</span> 顺延：{status.lastDeferred.reason}
        </span>
      )}
    </div>
  );
}

export function IssueReleaseTrainLine({ companyId, identifier }: { companyId: string; identifier: string | null }) {
  const { data: status } = useQuery({
    queryKey: queryKeys.releaseTrainIssue(companyId, identifier ?? ""),
    queryFn: () => dashboardApi.releaseTrainIssue(companyId, identifier!),
    enabled: Boolean(identifier),
    refetchInterval: RELEASE_TRAIN_REFRESH_MS,
    // A missing train line is not worth an error banner on the issue page.
    retry: false,
  });
  if (!status) return null;
  return <IssueReleaseTrainLineView status={status} />;
}
