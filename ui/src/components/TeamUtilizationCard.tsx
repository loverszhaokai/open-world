import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, XCircle } from "lucide-react";
import type { TeamUtilizationDay, TeamUtilizationReport } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { dashboardApi } from "@/api/dashboard";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

// The card recomputes from live tables; once every few minutes is plenty for
// a daily pass line and keeps the run-table scan off the hot path.
const REFRESH_MS = 5 * 60 * 1000;

function dayLabel(day: TeamUtilizationDay): string {
  const [, month, date] = day.date.split("-");
  return `${Number(month)}/${Number(date)}`;
}

/** Headline sentence: "今天：及格" or "今天：不及格 · 差在：…". */
export function teamUtilizationHeadline(report: TeamUtilizationReport): string {
  return report.pass ? "今天：及格" : `今天：不及格 · 差在：${report.gaps.join("；")}`;
}

function ActiveRateBars({ days, linePercent }: { days: TeamUtilizationDay[]; linePercent: number }) {
  const max = Math.max(100, ...days.map((day) => day.ratePercent));
  return (
    <div>
      <div className="relative flex h-12 items-end gap-(--sz-3px)">
        <div
          className="pointer-events-none absolute inset-x-0 border-t border-dashed border-muted-foreground/50"
          style={{ bottom: `${(linePercent / max) * 100}%` }}
          aria-hidden
        />
        {days.map((day) => (
          <div
            key={day.date}
            className="flex h-full flex-1 items-end"
            title={`${day.date}${day.partial ? "（截至现在）" : ""}：${day.ratePercent}%（${day.activeAgents}/${day.rosterAgents}）`}
          >
            <div
              className={cn(
                "w-full rounded-t-sm",
                day.activeRatePass ? "bg-foreground/70" : "bg-foreground/25",
                day.partial && "opacity-70",
              )}
              style={{ height: `${Math.max((day.ratePercent / max) * 100, day.activeAgents > 0 ? 4 : 0)}%` }}
            />
          </div>
        ))}
      </div>
      <div className="mt-1 flex gap-(--sz-3px)">
        {days.map((day) => (
          <span key={day.date} className="flex-1 text-center text-(length:--text-nano) tabular-nums text-muted-foreground">
            {day.partial ? "今天" : dayLabel(day)}
          </span>
        ))}
      </div>
    </div>
  );
}

function Cell({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 space-y-1.5 rounded-md bg-muted/40 p-3">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      {children}
    </div>
  );
}

/**
 * "团队利用率" card (PEN-394): the team pass line from PEN-372 on the first
 * screen of the dashboard. `id="team-utilization"` is the anchor the OKR
 * page's KR5 row links to.
 */
export function TeamUtilizationCard({ companyId }: { companyId: string }) {
  const { data: report, error } = useQuery({
    queryKey: queryKeys.teamUtilization(companyId),
    queryFn: () => dashboardApi.teamUtilization(companyId),
    refetchInterval: REFRESH_MS,
  });

  if (error) {
    return (
      <div id="team-utilization" className="rounded-lg border border-border p-4 text-sm text-muted-foreground">
        团队利用率暂时读不到：{error.message}
      </div>
    );
  }
  if (!report) return null;

  const { today, thresholds } = report;
  return (
    <section
      id="team-utilization"
      className="space-y-3 rounded-lg border border-border p-4"
      data-testid="team-utilization-card"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {report.pass ? (
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <XCircle className="h-4 w-4 shrink-0 text-destructive" />
          )}
          <h3 className="text-sm font-semibold">团队利用率</h3>
          <span className="text-sm" data-testid="team-utilization-headline">{teamUtilizationHeadline(report)}</span>
        </div>
        <span className="text-(length:--text-nano) text-muted-foreground">
          窗口 {String(thresholds.dayStartHourUtc).padStart(2, "0")}:00–次日 {String(thresholds.dayStartHourUtc).padStart(2, "0")}:00 UTC · 口径 PEN-372
        </span>
      </div>

      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
        <Cell label={`A 有活率（及格线 ${thresholds.activeRatePercent}%）`}>
          <p className="text-2xl font-semibold tabular-nums">
            {today.ratePercent}%
            <span className="ml-1.5 text-xs font-normal text-muted-foreground">
              {today.activeAgents}/{today.rosterAgents} · 截至现在
            </span>
          </p>
          <ActiveRateBars days={report.days} linePercent={thresholds.activeRatePercent} />
        </Cell>

        <Cell label={`B 卡死单（blocked > ${thresholds.stuckBlockedHours}h，及格线 0）`}>
          <p className="text-2xl font-semibold tabular-nums">{report.stuck.length}</p>
          {report.stuck.length > 0 ? (
            <details>
              <summary className="cursor-pointer text-xs text-muted-foreground">列出单号</summary>
              <ul className="mt-1 space-y-0.5">
                {report.stuck.map((issue) => (
                  <li key={issue.id} className="truncate text-xs">
                    <Link to={`/issues/${issue.identifier ?? issue.id}`} className="font-mono underline underline-offset-2">
                      {issue.identifier ?? issue.id.slice(0, 8)}
                    </Link>
                    <span className="text-muted-foreground"> {issue.blockedHours}h · {issue.title}</span>
                  </li>
                ))}
              </ul>
            </details>
          ) : (
            <p className="text-xs text-muted-foreground">没有卡死单（等依赖的不算）</p>
          )}
        </Cell>

        <Cell label="手上有未完成单的 agent">
          <p className="text-2xl font-semibold tabular-nums">
            {report.agentsWithOpenWork}
            <span className="ml-1.5 text-xs font-normal text-muted-foreground">/ {report.rosterAgents}</span>
          </p>
          <p className="text-xs text-muted-foreground">todo / in_progress / in_review / blocked</p>
        </Cell>

        <Cell label="按线拆的有活率（今天）">
          <table className="w-full text-xs tabular-nums">
            <tbody>
              {report.lines.map((line) => (
                <tr key={line.headAgentId}>
                  <td className="truncate py-0.5 pr-2">{line.headName}</td>
                  <td className="py-0.5 text-right text-muted-foreground">{line.activeAgents}/{line.rosterAgents}</td>
                  <td
                    className={cn(
                      "w-12 py-0.5 text-right font-medium",
                      line.ratePercent < thresholds.activeRatePercent && "text-muted-foreground",
                    )}
                  >
                    {line.ratePercent}%
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Cell>
      </div>
    </section>
  );
}
