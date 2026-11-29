import { useQuery } from "@tanstack/react-query";
import { Target } from "lucide-react";
import type {
  OkrProgressAcquisitionBlock,
  OkrProgressObjective,
  OkrProgressPlatformBlock,
  OkrProgressReport,
  OkrProgressSource,
  OkrProgressTable,
} from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { dashboardApi } from "@/api/dashboard";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

// Both sources are rewritten once a day; a slow refresh is plenty.
const REFRESH_MS = 10 * 60 * 1000;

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
      <BlockHeader title="O1 买量" block={block} staleAfterHours={staleAfterHours} />
      {block.table ? <SmallTable table={block.table} wrapColumns={["当前"]} /> : <Fallback block={block} />}
      {block.state === "ok" && block.note && <p className="text-(length:--text-nano) text-muted-foreground">{block.note}</p>}
    </div>
  );
}

function PlatformBlock({ block, staleAfterHours }: { block: OkrProgressPlatformBlock; staleAfterHours: number }) {
  return (
    <div className={blockClass(block.stale)} data-testid="okr-o2">
      <BlockHeader title="O2 平台" block={block} staleAfterHours={staleAfterHours} />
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

function GoalTree({ objectives }: { objectives: OkrProgressObjective[] }) {
  return (
    <div className="min-w-0 space-y-2 rounded-md bg-muted/40 p-3" data-testid="okr-goals">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="text-xs font-semibold">目标树</h4>
        <span className="text-(length:--text-nano) text-muted-foreground">读数 实时（goals 表）</span>
      </div>
      {objectives.length === 0 ? (
        <p className="text-xs text-muted-foreground">没找到 O1 / O2 目标 · <Link to="/goals" className="underline underline-offset-2">看目标页</Link></p>
      ) : (
        objectives.map((objective) => (
          <div key={objective.id} className="space-y-0.5">
            <Link to={`/goals/${objective.id}`} className="block truncate text-xs font-medium hover:underline">
              {objective.title}
            </Link>
            <ul className="space-y-0.5">
              {objective.keyResults.map((kr) => (
                <li key={kr.id} className="flex items-baseline gap-2 text-xs">
                  <Link to={`/goals/${kr.id}`} className="min-w-0 flex-1 truncate hover:underline">{kr.title}</Link>
                  <span className="shrink-0 text-muted-foreground">{kr.ownerName ?? "无 owner"}</span>
                  <span className="w-14 shrink-0 text-right text-muted-foreground">{kr.status}</span>
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
    </div>
  );
}

/**
 * "OKR 进度" card (PEN-446): O1 daily reading, O2 platform report and the goal
 * tree, right under the team utilization card. Every block shows when it was
 * read and turns amber past `staleAfterHours`.
 */
export function OkrProgressCard({ companyId }: { companyId: string }) {
  const { data: report, error } = useQuery({
    queryKey: queryKeys.okrProgress(companyId),
    queryFn: () => dashboardApi.okrProgress(companyId),
    refetchInterval: REFRESH_MS,
  });

  if (error) {
    return (
      <div id="okr-progress" className="rounded-lg border border-border p-4 text-sm text-muted-foreground">
        OKR 进度暂时读不到：{error.message}
      </div>
    );
  }
  if (!report) return null;

  return <OkrProgressView report={report} />;
}

export function OkrProgressView({ report }: { report: OkrProgressReport }) {
  return (
    <section id="okr-progress" className="space-y-3 rounded-lg border border-border p-4" data-testid="okr-progress-card">
      <div className="flex items-center gap-2">
        <Target className="h-4 w-4 shrink-0 text-muted-foreground" />
        <h3 className="text-sm font-semibold">OKR 进度</h3>
      </div>
      <div className="grid gap-2 lg:grid-cols-2">
        <div className="min-w-0 space-y-2">
          <AcquisitionBlock block={report.o1} staleAfterHours={report.staleAfterHours} />
          <GoalTree objectives={report.objectives} />
        </div>
        <PlatformBlock block={report.o2} staleAfterHours={report.staleAfterHours} />
      </div>
    </section>
  );
}
