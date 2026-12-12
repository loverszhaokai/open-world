import { useQuery } from "@tanstack/react-query";
import type {
  ReleaseTrainReport,
  ReleaseTrainRun,
  ReleaseTrainSlot,
  ReleaseTrainTicket,
  ReleaseTrainTicketState,
} from "@paperclipai/shared";
import { isExtraTrain } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { dashboardApi } from "@/api/dashboard";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

// QUEUE / roll call change a few times a day; the countdown only needs minutes.
const RELEASE_TRAIN_REFRESH_MS = 5 * 60 * 1000;

const STATE_ORDER: ReleaseTrainTicketState[] = ["scheduled", "merged", "waiting", "blocked", "not_queued"];
const STATE_LABEL: Record<ReleaseTrainTicketState, string> = {
  scheduled: "预计",
  merged: "并入",
  waiting: "排队",
  blocked: "卡住",
  not_queued: "没排车",
};

/** "pc-2026.12.01-08" → "12-01 08"; anything else as is. */
export function trainLabel(version: string): string {
  const m = version.match(/^pc-\d{4}\.(\d{2})\.(\d{2})-(\d{2})$/);
  return m ? `${m[1]}-${m[2]} ${m[3]}` : version;
}

/** Departure relative to now: "3h20m 后" / "进行中" / "12m 前". */
export function departsInLabel(departsAt: string, now: Date, running = false): string {
  if (running) return "进行中";
  const minutes = Math.round((new Date(departsAt).getTime() - now.getTime()) / 60000);
  const span = (value: number) => {
    const abs = Math.abs(value);
    const h = Math.floor(abs / 60);
    const m = abs % 60;
    return h > 0 ? `${h}h${m > 0 ? `${m}m` : ""}` : `${m}m`;
  };
  return minutes >= 0 ? `${span(minutes)} 后` : `${span(minutes)} 前`;
}

/** Scheduled first (by train), then the ones that need someone. */
export function sortTickets(tickets: ReleaseTrainTicket[]): ReleaseTrainTicket[] {
  return [...tickets].sort((a, b) => {
    const state = STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state);
    if (state !== 0) return state;
    return (a.version ?? "~").localeCompare(b.version ?? "~") || a.identifier.localeCompare(b.identifier);
  });
}

/**
 * 加开班（PEN-473）：00 / 08 / 16 / 17 以外的整点，运力紧时 train_lib 临时起的一班。
 * 它和固定班一样走门禁 / 冒烟、一样真上线，但不在时刻表上，所以标出来 —— 不标的话
 * 看板上看不出今天其实多发了几班，运力会被读得比实际紧（PEN-1881）。固定班不标。
 */
function ExtraTag({ version, kind, className }: { version: string | null; kind?: ReleaseTrainRun["kind"]; className?: string }) {
  if (kind === "recovery") return <span className={cn("text-muted-foreground", className)} data-testid="release-train-recovery">恢复班</span>;
  if (!version || !isExtraTrain(version)) return null;
  return <span className={cn("text-muted-foreground", className)} data-testid="release-train-extra">加开</span>;
}

function TicketLink({ identifier }: { identifier: string }) {
  return (
    <Link to={`/issues/${identifier}`} className="font-mono underline underline-offset-2">
      {identifier}
    </Link>
  );
}

function TicketList({ identifiers, empty }: { identifiers: string[]; empty: string }) {
  if (identifiers.length === 0) return <span className="text-muted-foreground">{empty}</span>;
  return (
    <span className="inline-flex flex-wrap gap-x-2">
      {identifiers.map((identifier) => <TicketLink key={identifier} identifier={identifier} />)}
    </span>
  );
}

function NextTrain({ slot, now, maxPerSlot }: { slot: ReleaseTrainSlot; now: Date; maxPerSlot: number }) {
  return (
    <div className="rounded-md border border-border p-3" data-testid="release-train-next">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-sm font-semibold">
          下一班 <span className="font-mono">{slot.version}</span> <ExtraTag kind={slot.kind} version={slot.version} />
        </span>
        <span className="text-xs tabular-nums text-muted-foreground">
          {trainLabel(slot.version)}:00 UTC · {departsInLabel(slot.departsAt, now, slot.running)}
        </span>
      </div>
      <div className="mt-1 text-sm">
        带：<TicketList identifiers={slot.tickets} empty="空车（没有到点、已审、依赖已满足的单）" />
        {slot.kind === "recovery" && <span className="ml-2 text-xs text-muted-foreground">登记恢复班，一班一张</span>}
        {slot.redline && <span className="ml-2 text-xs text-amber-700 dark:text-amber-400">红线专班，一班一张</span>}
        {!slot.redline && slot.tickets.length >= maxPerSlot && (
          <span className="ml-2 text-xs text-muted-foreground">已满 {maxPerSlot} 张</span>
        )}
      </div>
    </div>
  );
}

function Upcoming({ slots }: { slots: ReleaseTrainSlot[] }) {
  return (
    <ol className="space-y-0.5 text-xs" data-testid="release-train-upcoming">
      {slots.map((slot) => (
        <li key={slot.version} className="flex gap-2">
          <span className="w-16 shrink-0 font-mono tabular-nums text-muted-foreground">{trainLabel(slot.version)}</span>
          <TicketList identifiers={slot.tickets} empty="空" />
          {slot.redline && <span className="text-amber-700 dark:text-amber-400">红线</span>}
          <ExtraTag kind={slot.kind} version={slot.version} />
        </li>
      ))}
    </ol>
  );
}

function TicketRow({ ticket }: { ticket: ReleaseTrainTicket }) {
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 text-xs" data-testid="release-train-ticket">
      <TicketLink identifier={ticket.identifier} />
      <span className="min-w-0 max-w-(--sz-24rem) truncate">{ticket.title}</span>
      <span
        className={cn(
          "font-medium",
          ticket.state === "scheduled" || ticket.state === "merged"
            ? "text-foreground"
            : "text-amber-700 dark:text-amber-400",
        )}
      >
        {STATE_LABEL[ticket.state]}
        {ticket.version && <> <span className="font-mono">{trainLabel(ticket.version)}</span></>}
      </span>
      <ExtraTag kind={ticket.kind} version={ticket.version} />
      {ticket.redline.length > 0 && <span className="text-muted-foreground">红线 {ticket.redline.join("/")}</span>}
      {ticket.note && <span className="text-muted-foreground">{ticket.note}</span>}
    </li>
  );
}

function RecentRun({ run }: { run: ReleaseTrainRun }) {
  const label = run.outcome === "shipped" ? "带" : run.outcome === "empty" ? "空车" : "没发成";
  return (
    <li className="text-xs" data-testid="release-train-run">
      <span className="mr-2 font-mono tabular-nums text-muted-foreground">{trainLabel(run.version)}</span>
      <ExtraTag kind={run.kind} version={run.version} className="mr-1" />
      <span className={cn("mr-1 font-medium", run.outcome !== "shipped" && "text-amber-700 dark:text-amber-400")}>
        {label}
      </span>
      {run.outcome === "shipped" ? (
        <>
          <TicketList identifiers={run.tickets} empty="—" />
          {run.commit && <span className="ml-2 font-mono text-muted-foreground">{run.commit}</span>}
        </>
      ) : (
        <span className="text-muted-foreground">{run.reason}</span>
      )}
    </li>
  );
}

export function ReleaseTrainView({ report, now = new Date() }: { report: ReleaseTrainReport; now?: Date }) {
  const tickets = sortTickets(report.tickets);
  return (
    <section id="release-train" className="space-y-3 rounded-lg border border-border p-4" data-testid="release-train-card">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold">发车表</h3>
        <span className="text-(length:--text-nano) text-muted-foreground">
          每天 00 / 08 / 16 UTC 普通班，非红线每班最多 {report.maxPerSlot} 张 · 17 UTC 红线专班，一班一张
          {" · "}等不及的还会按需「加开」任意整点一班（每天最多 3 班）
          {report.rollCallFrom && ` · 审批状态取自 ${report.rollCallFrom} 点名`}
        </span>
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <div className="space-y-2">
          {report.nextTrain && <NextTrain slot={report.nextTrain} now={now} maxPerSlot={report.maxPerSlot} />}
          <Upcoming slots={report.upcoming.slice(1)} />
        </div>
        <div className="space-y-1">
          <h4 className="text-xs font-semibold">最近 {report.recentTrains.length} 班</h4>
          <ol className="space-y-1">
            {report.recentTrains.map((run) => <RecentRun key={run.version} run={run} />)}
          </ol>
        </div>
      </div>

      <div className="space-y-1">
        <h4 className="text-xs font-semibold">已审未上线 {tickets.length} 张</h4>
        <ul className="space-y-0.5">
          {tickets.map((ticket) => <TicketRow key={ticket.identifier} ticket={ticket} />)}
        </ul>
        <p className="text-(length:--text-nano) text-muted-foreground">
          「预计」按 QUEUE、ALLOW_REDLINE、RECOVERY 登记和上一班点名推算，并参考恢复班运行记录。
          普通临时加开班无法提前预测，仅显示正在运行的班次；登记恢复班可在启动前显示。
          预测不保证实际发车次数；预检、红线复核及其他门禁可能导致班次不发车，最终以发车检查和实际运行记录为准。
        </p>
      </div>
    </section>
  );
}

export function ReleaseTrainCard({ companyId }: { companyId: string }) {
  const { data: report, error } = useQuery({
    queryKey: queryKeys.releaseTrain(companyId),
    queryFn: () => dashboardApi.releaseTrain(companyId),
    refetchInterval: RELEASE_TRAIN_REFRESH_MS,
  });
  if (error) {
    return (
      <div id="release-train" className="rounded-lg border border-border p-4 text-sm text-muted-foreground">
        发车表暂时读不到：{error.message}
      </div>
    );
  }
  if (!report?.available) return null;
  return <ReleaseTrainView report={report} />;
}
