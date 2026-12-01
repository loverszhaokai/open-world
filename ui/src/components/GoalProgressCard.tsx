import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, XCircle } from "lucide-react";
import type {
  OkrProgressAcquisitionBlock,
  OkrProgressFraction,
  OkrProgressGoalCompletionBlock,
  OkrProgressGoalCompletionRow,
  OkrProgressKaiRequestsBlock,
  OkrProgressObjective,
  OkrProgressPlatformBlock,
  OkrProgressReport,
  OkrProgressSource,
  OkrProgressTable,
  TeamUtilizationDay,
  TeamUtilizationGoalTeam,
  TeamUtilizationReport,
  TeamUtilizationStuckIssue,
} from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { dashboardApi } from "@/api/dashboard";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

// Utilization recomputes from live tables; every few minutes is plenty for a
// daily pass line. The OKR documents are rewritten once a day.
const UTILIZATION_REFRESH_MS = 5 * 60 * 1000;
const OKR_REFRESH_MS = 10 * 60 * 1000;

// Columns of the O2 main table worth a dashboard row; the rest stay in the report.
const PLATFORM_MAIN_COLUMNS = ["#", "指标", "本期", "对比"];

/** "2026-11-29T07:00:00.000Z" → "11-29 07:00 UTC". */
export function okrReadAtLabel(readAt: string | null): string {
  if (!readAt) return "读数日期未知";
  const date = new Date(readAt);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

/** Picks columns by header name; a target column is whichever one ends in 目标. */
export function pickColumns(table: OkrProgressTable, names: string[]): OkrProgressTable {
  const indexes = names.map((name) => table.headers.indexOf(name)).filter((index) => index >= 0);
  const target = table.headers.findIndex((header) => header.endsWith("目标"));
  if (target >= 0 && !indexes.includes(target)) indexes.push(target);
  return {
    headers: indexes.map((index) => table.headers[index]!),
    rows: table.rows.map((row) => indexes.map((index) => row[index] ?? "")),
  };
}

function SourceLink({ source, children }: { source: OkrProgressSource; children?: React.ReactNode }) {
  return (
    <Link to={source.href} className="font-mono underline underline-offset-2">
      {children ?? `${source.identifier ?? source.issueId.slice(0, 8)} · ${source.documentKey}`}
    </Link>
  );
}

function BlockHeader({
  title,
  block,
  staleAfterHours,
}: {
  title: string;
  block: OkrProgressPlatformBlock | OkrProgressAcquisitionBlock;
  staleAfterHours: number;
}) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h4 className="text-xs font-semibold">{title}</h4>
      <span
        className={cn(
          "text-(length:--text-nano) tabular-nums",
          block.stale ? "font-medium text-amber-700 dark:text-amber-400" : "text-muted-foreground",
        )}
        data-testid="okr-read-at"
      >
        读数 {okrReadAtLabel(block.readAt)}
        {block.stale && block.readAt && ` · 过期（超过 ${staleAfterHours}h）`}
        {block.source && (
          <>
            {" · "}
            <SourceLink source={block.source} />
          </>
        )}
      </span>
    </div>
  );
}

/** Shown instead of numbers when the source is absent or off-contract. */
function Fallback({ block }: { block: OkrProgressPlatformBlock | OkrProgressAcquisitionBlock }) {
  return (
    <p className="text-xs text-muted-foreground" data-testid="okr-fallback">
      {block.state === "unparsed" ? "解析失败" : "暂无读数"}
      {block.note && `：${block.note}`}
      {block.source && (
        <>
          {" · "}
          <SourceLink source={block.source}>看原文</SourceLink>
        </>
      )}
    </p>
  );
}

function SmallTable({ table, wrapColumns = [] }: { table: OkrProgressTable; wrapColumns?: string[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead>
          <tr className="text-left text-muted-foreground">
            {table.headers.map((header) => (
              <th key={header} className="whitespace-nowrap py-0.5 pr-2 font-medium">{header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, rowIndex) => (
            <tr key={rowIndex} className="border-t border-border/50 align-top">
              {row.map((cell, cellIndex) => (
                <td key={cellIndex} title={cell} className="py-0.5 pr-2 tabular-nums">
                  {wrapColumns.includes(table.headers[cellIndex]!) ? (
                    <div className="line-clamp-2 min-w-40">{cell}</div>
                  ) : (
                    <span className="whitespace-nowrap">{cell}</span>
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function blockClass(stale: boolean) {
  return cn(
    "min-w-0 space-y-2 rounded-md p-3",
    stale ? "bg-amber-500/10 ring-1 ring-amber-500/40" : "bg-muted/40",
  );
}

function AcquisitionBlock({ block, staleAfterHours }: { block: OkrProgressAcquisitionBlock; staleAfterHours: number }) {
  return (
    <div className={blockClass(block.stale)} data-testid="okr-o1">
      <BlockHeader title="OKR 读数 · o1-daily" block={block} staleAfterHours={staleAfterHours} />
      {block.table ? <SmallTable table={block.table} wrapColumns={["当前"]} /> : <Fallback block={block} />}
      {block.state === "ok" && block.note && <p className="text-(length:--text-nano) text-muted-foreground">{block.note}</p>}
    </div>
  );
}

function PlatformBlock({ block, staleAfterHours }: { block: OkrProgressPlatformBlock; staleAfterHours: number }) {
  return (
    <div className={blockClass(block.stale)} data-testid="okr-o2">
      <BlockHeader title="OKR 读数 · 仪表盘 report" block={block} staleAfterHours={staleAfterHours} />
      {block.suggestion && <p className="text-xs leading-relaxed">{block.suggestion}</p>}
      {block.main && <SmallTable table={pickColumns(block.main, PLATFORM_MAIN_COLUMNS)} wrapColumns={["本期"]} />}
      {block.auxiliary && (
        <div className="space-y-1">
          <p className="text-(length:--text-nano) font-medium text-muted-foreground">辅助指标</p>
          <SmallTable table={block.auxiliary} />
        </div>
      )}
      {block.state !== "ok" && <Fallback block={block} />}
    </div>
  );
}

/** 1 → "1", 2.5 → "2.5". */
function daysLabel(days: number): string {
  return Number.isInteger(days) ? String(days) : days.toFixed(1);
}

/** "还没上线 3 条 · 提出→上线中位 1 天" (PEN-529). */
export function kaiRequestsSummary(block: OkrProgressKaiRequestsBlock): string {
  if (block.state !== "ok" || block.openCount == null) return "数据不可用";
  const median = block.medianDays == null ? "还没有上线的" : `${daysLabel(block.medianDays)} 天`;
  return `还没上线 ${block.openCount} 条 · 提出→上线中位 ${median}`;
}

const ISSUE_IDENTIFIER = /^[A-Z]+-\d+$/;

/** O2 · Kai 的需求: two numbers, the rows behind a disclosure. Yellow when stale or unreadable. */
function KaiRequestsBlock({ block }: { block: OkrProgressKaiRequestsBlock }) {
  const ok = block.state === "ok";
  const warn = block.stale || !ok;
  return (
    <div className={blockClass(warn)} data-testid="okr-kai-requests">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="text-xs font-semibold">Kai 的需求</h4>
        <span
          className={cn(
            "text-(length:--text-nano) tabular-nums",
            warn ? "font-medium text-amber-700 dark:text-amber-400" : "text-muted-foreground",
          )}
          data-testid="kai-requests-read-at"
        >
          更新 {okrReadAtLabel(block.readAt)}
          {block.stale && block.readAt && ` · 过期（超过 ${block.staleAfterHours}h）`}
          {block.source && (
            <>
              {" · "}
              <SourceLink source={block.source} />
            </>
          )}
        </span>
      </div>
      <p
        className={cn("text-sm font-medium tabular-nums", !ok && "text-amber-700 dark:text-amber-400")}
        data-testid="kai-requests-summary"
      >
        {kaiRequestsSummary(block)}
      </p>
      {block.note && <p className="text-(length:--text-nano) text-muted-foreground">{block.note}</p>}
      {ok && block.items.length > 0 && (
        <details>
          <summary className="cursor-pointer text-xs text-muted-foreground">看每一条（{block.items.length}）</summary>
          <table className="mt-1 w-full text-xs" data-testid="kai-requests-items">
            <thead>
              <tr className="text-left text-muted-foreground">
                <th className="whitespace-nowrap py-0.5 pr-2 font-medium">单号</th>
                <th className="whitespace-nowrap py-0.5 pr-2 font-medium">现状</th>
                <th className="whitespace-nowrap py-0.5 pr-2 font-medium">上线日</th>
                <th className="py-0.5 font-medium">原话大意</th>
              </tr>
            </thead>
            <tbody>
              {block.items.map((item, index) => (
                <tr key={`${item.identifier}-${index}`} className="border-t border-border/50 align-top">
                  <td className="whitespace-nowrap py-0.5 pr-2 font-mono">
                    {ISSUE_IDENTIFIER.test(item.identifier) ? (
                      <Link to={`/issues/${item.identifier}`} className="underline underline-offset-2">{item.identifier}</Link>
                    ) : (
                      item.identifier
                    )}
                  </td>
                  <td
                    className={cn(
                      "whitespace-nowrap py-0.5 pr-2",
                      (item.status === "待做" || item.status === "在做") && "font-medium",
                    )}
                  >
                    {item.status}
                  </td>
                  <td className="whitespace-nowrap py-0.5 pr-2 tabular-nums">{item.shippedOn ?? "—"}</td>
                  <td className="py-0.5" title={item.summary}>
                    <div className="line-clamp-2 min-w-40">{item.summary}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </div>
  );
}

function fraction({ done, total }: OkrProgressFraction): string {
  return `${done} / ${total}`;
}

/**
 * "完成了多少" for one goal (PEN-545), one part per kind of work:
 * 指标 到线 8 / 18 · 单 做完 81 / 101（非例行 57 / 77，例行 24 / 24）· 近 7 天做完 97、上线 18 · 里程碑 ….
 * 指标 is left out when the report doesn't measure the goal, 里程碑 when it says 无.
 */
export function goalCompletionParts(row: OkrProgressGoalCompletionRow): { label: string; value: string }[] {
  const split = [
    row.nonRoutine && `非例行 ${fraction(row.nonRoutine)}`,
    row.routine && `例行 ${fraction(row.routine)}`,
  ].filter(Boolean);
  const recent = [
    row.done7d != null && `做完 ${row.done7d}`,
    row.shipped7d != null && `上线 ${row.shipped7d}`,
  ].filter(Boolean);
  return [
    row.metrics && { label: "指标", value: `到线 ${fraction(row.metrics)}` },
    { label: "单", value: `做完 / 接 ${fraction(row.issues)}${split.length > 0 ? `（${split.join("，")}）` : ""}` },
    recent.length > 0 && { label: "近 7 天", value: recent.join("、") },
    row.milestones && { label: "里程碑", value: row.milestones },
  ].filter((part): part is { label: string; value: string } => Boolean(part));
}

/** The goal's row in the report's 目标完成度 table, matched by O1/O2. */
export function goalCompletionRow(
  block: OkrProgressGoalCompletionBlock,
  entry: { title: string; objective?: OkrProgressObjective },
): OkrProgressGoalCompletionRow | null {
  const key = entry.objective?.key ?? goalTag(entry.title);
  return block.rows.find((row) => row.key === key) ?? null;
}

/** First line of a goal block, next to the utilization: how much of the goal's work is done. Yellow when stale or unreadable. */
function GoalCompletionLine({ block, row, staleAfterHours }: {
  block: OkrProgressGoalCompletionBlock;
  row: OkrProgressGoalCompletionRow | null;
  staleAfterHours: number;
}) {
  const ok = block.state === "ok" && row != null;
  const warn = block.stale || !ok;
  const why = block.state !== "ok" ? block.note : row == null ? "report 里没有这个目标" : null;
  return (
    <div className={cn(blockClass(warn), "space-y-1 py-2")} data-testid="goal-completion">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h4 className="text-xs font-semibold">完成了多少</h4>
        <span
          className={cn(
            "text-(length:--text-nano) tabular-nums",
            warn ? "font-medium text-amber-700 dark:text-amber-400" : "text-muted-foreground",
          )}
          data-testid="goal-completion-read-at"
        >
          读数 {okrReadAtLabel(block.readAt)}
          {block.stale && block.readAt && ` · 过期（超过 ${staleAfterHours}h）`}
          {block.source && (
            <>
              {" · "}
              <SourceLink source={block.source} />
            </>
          )}
        </span>
      </div>
      {ok ? (
        <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs tabular-nums" data-testid="goal-completion-parts">
          {goalCompletionParts(row).map((part) => (
            <span key={part.label}>
              <span className="text-muted-foreground">{part.label}</span> <span className="font-medium">{part.value}</span>
            </span>
          ))}
        </p>
      ) : (
        <p className="text-xs font-medium text-amber-700 dark:text-amber-400" data-testid="goal-completion-unavailable">
          数据不可用{why && `：${why}`}
        </p>
      )}
    </div>
  );
}

function KeyResults({ objective }: { objective: OkrProgressObjective }) {
  if (objective.keyResults.length === 0) return null;
  return (
    <ul className="space-y-0.5" data-testid="okr-key-results">
      {objective.keyResults.map((kr) => (
        <li key={kr.id} className="flex items-baseline gap-2 text-xs">
          <Link to={`/goals/${kr.id}`} className="min-w-0 flex-1 truncate hover:underline">{kr.title}</Link>
          <span className="shrink-0 text-muted-foreground">{kr.ownerName ?? "无 owner"}</span>
          <span className="w-14 shrink-0 text-right text-muted-foreground">{kr.status}</span>
        </li>
      ))}
    </ul>
  );
}

function dayLabel(day: TeamUtilizationDay): string {
  const [, month, date] = day.date.split("-");
  return `${Number(month)}/${Number(date)}`;
}

function ActiveRateBars({ days, linePercent }: { days: TeamUtilizationDay[]; linePercent: number }) {
  const max = Math.max(100, ...days.map((day) => day.ratePercent));
  return (
    <div>
      <div className="relative flex h-10 items-end gap-(--sz-3px)">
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

function StuckList({ stuck }: { stuck: TeamUtilizationStuckIssue[] }) {
  return (
    <ul className="mt-1 space-y-0.5">
      {stuck.map((issue) => (
        <li key={issue.id} className="truncate text-xs">
          <Link to={`/issues/${issue.identifier ?? issue.id}`} className="font-mono underline underline-offset-2">
            {issue.identifier ?? issue.id.slice(0, 8)}
          </Link>
          <span className="text-muted-foreground"> {issue.blockedHours}h · {issue.title}</span>
        </li>
      ))}
    </ul>
  );
}

function Verdict({ pass }: { pass: boolean }) {
  return pass ? (
    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
  ) : (
    <XCircle className="h-4 w-4 shrink-0 text-destructive" />
  );
}

/** "26Q4 O1 · Q4 买量增长" → "O1", the way the daily report names goals. */
export function goalTag(title: string): string {
  return title.replace(/^\d+Q\d\s*/, "").split(" · ")[0]!;
}

function verdictText(pass: boolean, gaps: string[]): string {
  return pass ? "及格" : `不及格（差在：${gaps.join("；")}）`;
}

/** Headline: one verdict per goal, e.g. "今天：O1 及格 · O2 不及格（差在：B 有 1 张卡死单）". */
export function goalProgressHeadline(report: TeamUtilizationReport): string {
  if (report.goalTeams.length === 0) return "今天：没有带负责人的顶层目标";
  return `今天：${report.goalTeams.map((team) => `${goalTag(team.goalTitle)} ${verdictText(team.pass, team.gaps)}`).join(" · ")}`;
}

/** The team's A and B for one goal. */
function TeamUtilization({ team, linePercent, stuckHours }: {
  team: TeamUtilizationGoalTeam;
  linePercent: number;
  stuckHours: number;
}) {
  const today = team.days[team.days.length - 1]!;
  return (
    <div className="grid gap-2 sm:grid-cols-2" data-testid="goal-team-utilization">
      <div className="min-w-0 space-y-1.5 rounded-md bg-muted/40 p-3">
        <p className="text-xs font-medium text-muted-foreground">A 有活率（团队内，及格线 {linePercent}%）</p>
        <p className="text-xl font-semibold tabular-nums">
          {today.ratePercent}%
          <span className="ml-1.5 text-xs font-normal text-muted-foreground">
            {today.activeAgents}/{today.rosterAgents} · 截至现在
          </span>
        </p>
        <ActiveRateBars days={team.days} linePercent={linePercent} />
      </div>
      <div className="min-w-0 space-y-1.5 rounded-md bg-muted/40 p-3">
        <p className="text-xs font-medium text-muted-foreground">B 卡死单（团队内，blocked &gt; {stuckHours}h，及格线 0）</p>
        <p className="text-xl font-semibold tabular-nums">{team.stuck.length}</p>
        {team.stuck.length > 0 ? (
          <StuckList stuck={team.stuck} />
        ) : (
          <p className="text-xs text-muted-foreground">没有卡死单（等依赖的不算）</p>
        )}
      </div>
    </div>
  );
}

function OkrReading({ objective, okr, okrError }: {
  objective: OkrProgressObjective | undefined;
  okr: OkrProgressReport | undefined;
  okrError: Error | null;
}) {
  if (okrError) return <p className="text-xs text-muted-foreground">OKR 进度暂时读不到：{okrError.message}</p>;
  if (!okr) return null;
  if (!objective) return <p className="text-xs text-muted-foreground">这个目标没有 OKR 读数</p>;
  return (
    <>
      {objective.key === "O1" && <AcquisitionBlock block={okr.o1} staleAfterHours={okr.staleAfterHours} />}
      {objective.key === "O2" && <PlatformBlock block={okr.o2} staleAfterHours={okr.staleAfterHours} />}
      {objective.key === "O2" && okr.kaiRequests && <KaiRequestsBlock block={okr.kaiRequests} />}
      <KeyResults objective={objective} />
    </>
  );
}

type GoalBlockEntry = {
  goalId: string;
  title: string;
  team: TeamUtilizationGoalTeam | null;
  objective: OkrProgressObjective | undefined;
};

/** Goal teams in title order, then any O1/O2 objective nobody owns. */
export function goalBlockEntries(report: TeamUtilizationReport, okr: OkrProgressReport | undefined): GoalBlockEntry[] {
  const objectives = new Map((okr?.objectives ?? []).map((objective) => [objective.id, objective]));
  const entries: GoalBlockEntry[] = report.goalTeams.map((team) => ({
    goalId: team.goalId,
    title: team.goalTitle,
    team,
    objective: objectives.get(team.goalId),
  }));
  for (const objective of okr?.objectives ?? []) {
    if (!entries.some((entry) => entry.goalId === objective.id)) {
      entries.push({ goalId: objective.id, title: objective.title, team: null, objective });
    }
  }
  return entries;
}

export function GoalProgressView({ report, okr, okrError = null }: {
  report: TeamUtilizationReport;
  okr: OkrProgressReport | undefined;
  okrError?: Error | null;
}) {
  const { today, thresholds } = report;
  const hour = String(thresholds.dayStartHourUtc).padStart(2, "0");
  const unassignedTotal = report.unassigned.reduce((sum, group) => sum + group.rosterAgents, 0);
  return (
    <section
      id="team-utilization"
      className="space-y-3 rounded-lg border border-border p-4"
      data-testid="goal-progress-card"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="text-sm font-semibold">目标进度 · 团队利用率</h3>
          <span className="text-sm" data-testid="goal-progress-headline">{goalProgressHeadline(report)}</span>
        </div>
        <span className="text-(length:--text-nano) text-muted-foreground">
          窗口 {hour}:00–次日 {hour}:00 UTC · 口径 PEN-372 v0.2
        </span>
      </div>

      <div id="okr-progress" className="grid gap-3 lg:grid-cols-2">
        {goalBlockEntries(report, okr).map((entry) => (
          <div key={entry.goalId} className="min-w-0 space-y-2 rounded-md border border-border/70 p-3" data-testid="goal-block">
            <div className="flex flex-wrap items-center gap-2">
              {entry.team && <Verdict pass={entry.team.pass} />}
              <Link to={`/goals/${entry.goalId}`} className="min-w-0 truncate text-sm font-semibold hover:underline">
                {entry.title}
              </Link>
              <span className="text-xs text-muted-foreground">
                {entry.team
                  ? `${entry.team.ownerName} 团队 · ${verdictText(entry.team.pass, entry.team.gaps)}`
                  : "没有负责人，不算团队利用率"}
              </span>
            </div>
            {okr?.goalCompletion && (
              <GoalCompletionLine
                block={okr.goalCompletion}
                row={goalCompletionRow(okr.goalCompletion, entry)}
                staleAfterHours={okr.staleAfterHours}
              />
            )}
            {entry.team && (
              <TeamUtilization
                team={entry.team}
                linePercent={thresholds.activeRatePercent}
                stuckHours={thresholds.stuckBlockedHours}
              />
            )}
            <OkrReading objective={entry.objective} okr={okr} okrError={okrError} />
          </div>
        ))}
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <div className="min-w-0 space-y-1 rounded-md bg-muted/40 p-3" data-testid="goal-unassigned">
          <p className="text-xs font-medium text-muted-foreground">
            不挂目标 {unassignedTotal} 个（不设及格线，不进任何目标的分母）
          </p>
          <table className="w-full text-xs tabular-nums">
            <tbody>
              {report.unassigned.map((group) => (
                <tr key={group.key}>
                  <td className="py-0.5 pr-2">{group.label}</td>
                  <td className="py-0.5 text-right text-muted-foreground">{group.rosterAgents} 人</td>
                  <td className="w-16 py-0.5 text-right">{group.activeAgents} 有活</td>
                </tr>
              ))}
            </tbody>
          </table>
          {report.stuckOutsideGoals.length > 0 && (
            <div>
              <p className="text-xs text-muted-foreground">负责人不挂目标的卡死单（只算进全队）</p>
              <StuckList stuck={report.stuckOutsideGoals} />
            </div>
          )}
        </div>
        <div className="min-w-0 space-y-1 rounded-md bg-muted/40 p-3 text-xs" data-testid="goal-company-row">
          <p className="font-medium text-muted-foreground">全队（口径 v0，和 11-23 以来的日报对比用）</p>
          <p className="flex items-center gap-1.5">
            <Verdict pass={report.pass} />
            <span>
              {verdictText(report.pass, report.gaps)} · A {today.ratePercent}%（{today.activeAgents}/{today.rosterAgents}）
              · B {report.stuck.length} 张
            </span>
          </p>
          <p className="text-muted-foreground">
            手上有未完成单的 agent {report.agentsWithOpenWork}/{report.rosterAgents}（todo / in_progress / in_review / blocked）
          </p>
        </div>
      </div>
    </section>
  );
}

/**
 * "目标进度" card (PEN-452): one block per top-level goal, holding that goal's
 * OKR reading next to its team's utilization (PEN-394 / PEN-446 merged), then
 * the agents under no goal and the company-wide row. `#team-utilization` is
 * the anchor the OKR page's KR5 row links to; `#okr-progress` stays too.
 */
export function GoalProgressCard({ companyId }: { companyId: string }) {
  const { data: report, error } = useQuery({
    queryKey: queryKeys.teamUtilization(companyId),
    queryFn: () => dashboardApi.teamUtilization(companyId),
    refetchInterval: UTILIZATION_REFRESH_MS,
  });
  const { data: okr, error: okrError } = useQuery({
    queryKey: queryKeys.okrProgress(companyId),
    queryFn: () => dashboardApi.okrProgress(companyId),
    refetchInterval: OKR_REFRESH_MS,
  });

  if (error) {
    return (
      <div id="team-utilization" className="rounded-lg border border-border p-4 text-sm text-muted-foreground">
        团队利用率暂时读不到：{error.message}
      </div>
    );
  }
  if (!report) return null;

  return <GoalProgressView report={report} okr={okr} okrError={okrError} />;
}
