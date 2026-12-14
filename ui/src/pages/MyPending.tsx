import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "@/lib/router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AskUserQuestionsAnswer,
  IssueThreadInteraction,
  RequestItemVerdictValue,
} from "@paperclipai/shared";
import { api } from "../api/client";
import { issuesApi } from "../api/issues";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { IssueThreadInteractionCard } from "../components/IssueThreadInteractionCard";
import { Button } from "@/components/ui/button";
import { cn } from "../lib/utils";

// PEN-2343 「我的待答」: every pending card on one page. Cards are the real
// IssueThreadInteractionCard; their own submit buttons only STAGE a decision
// here, and the fixed footer button sends all staged decisions through the
// existing per-issue interaction endpoints.

type PendingRow = {
  id: string;
  kind: string;
  title: string | null;
  summary: string | null;
  waitingHours: number;
  issue: { id: string; identifier: string | null; title: string; status: string };
};
type PendingList = { total: number; items: PendingRow[] };

type Staged =
  | { type: "respond"; answers: AskUserQuestionsAnswer[]; note?: string }
  | { type: "accept"; selectedClientKeys?: string[]; selectedOptionIds?: string[]; rememberAction?: boolean }
  | { type: "reject"; reason?: string }
  | { type: "verdicts"; verdicts: { id: string; verdict: RequestItemVerdictValue; reason?: string }[] }
  | { type: "ignore" };

type Result = { ok: true } | { ok: false; error: string };

const STALE_HOURS = 72;
const IGNORE_REASON = "Kai 在「我的待答」页选择忽略（不再问）";

function stagedLabel(s: Staged) {
  switch (s.type) {
    case "respond": return "已作答";
    case "accept": return "已同意";
    case "reject": return "已拒绝";
    case "verdicts": return `已逐项裁决（${s.verdicts.length}）`;
    case "ignore": return "已标记忽略";
  }
}

async function submitStaged(row: PendingRow, s: Staged) {
  const issueId = row.issue.id;
  switch (s.type) {
    case "respond":
      return issuesApi.respondToInteraction(issueId, row.id, { answers: s.answers, note: s.note });
    case "accept":
      return issuesApi.acceptInteraction(issueId, row.id, {
        selectedClientKeys: s.selectedClientKeys,
        selectedOptionIds: s.selectedOptionIds,
        rememberAction: s.rememberAction,
      });
    case "reject":
      return issuesApi.rejectInteraction(issueId, row.id, s.reason);
    case "verdicts":
      return issuesApi.submitInteractionVerdicts(issueId, row.id, s.verdicts);
    case "ignore":
      // reject is the resolving "no" for confirmations; other kinds use dismiss.
      return row.kind === "request_confirmation"
        ? issuesApi.rejectInteraction(issueId, row.id, IGNORE_REASON)
        : issuesApi.dismissInteraction(issueId, row.id);
  }
}

export function MyPending() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const [kindFilter, setKindFilter] = useState<string>("all");
  const [staged, setStaged] = useState<Record<string, Staged>>({});
  const [results, setResults] = useState<Record<string, Result>>({});
  const [submitting, setSubmitting] = useState(false);
  const [doneIds, setDoneIds] = useState<Set<string>>(new Set());

  useEffect(() => setBreadcrumbs([{ label: "我的待答" }]), [setBreadcrumbs]);

  const listKey = ["my-pending", selectedCompanyId] as const;
  const list = useQuery({
    queryKey: listKey,
    enabled: !!selectedCompanyId,
    queryFn: () => api.get<PendingList>(`/companies/${selectedCompanyId}/interactions?status=pending`),
  });
  const rows = useMemo(
    () => [...(list.data?.items ?? [])].sort((a, b) => b.waitingHours - a.waitingHours),
    [list.data],
  );
  const issueIds = useMemo(() => [...new Set(rows.map((r) => r.issue.id))], [rows]);

  // The company list carries no payload, so fetch full interactions per issue
  // (existing endpoint) and join by id.
  const full = useQuery({
    queryKey: ["my-pending-full", selectedCompanyId, issueIds.join(",")],
    enabled: issueIds.length > 0,
    queryFn: async () => {
      const entries = await Promise.all(
        issueIds.map(async (id) => [id, await issuesApi.listInteractions(id)] as const),
      );
      const byId = new Map<string, IssueThreadInteraction>();
      for (const [, list] of entries) for (const i of list) byId.set(i.id, i);
      return byId;
    },
  });

  const visible = rows.filter(
    (r) => !doneIds.has(r.id) && (kindFilter === "all" || r.kind === kindFilter),
  );
  const kinds = useMemo(() => [...new Set(rows.map((r) => r.kind))], [rows]);
  const counts = useMemo(() => {
    const m: Record<string, number> = {};
    for (const r of rows) m[r.kind] = (m[r.kind] ?? 0) + 1;
    return m;
  }, [rows]);

  const stage = useCallback((id: string, s: Staged) => {
    setStaged((prev) => ({ ...prev, [id]: s }));
    setResults((prev) => {
      const { [id]: _drop, ...rest } = prev;
      return rest;
    });
  }, []);
  const unstage = useCallback((id: string) => {
    setStaged((prev) => {
      const { [id]: _drop, ...rest } = prev;
      return rest;
    });
  }, []);

  const stagedIds = Object.keys(staged).filter((id) => !doneIds.has(id));

  const submitAll = async () => {
    setSubmitting(true);
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of stagedIds) {
      const row = byId.get(id);
      if (!row) continue;
      try {
        await submitStaged(row, staged[id]);
        setResults((p) => ({ ...p, [id]: { ok: true } }));
        setDoneIds((p) => new Set(p).add(id));
        unstage(id);
      } catch (err) {
        setResults((p) => ({
          ...p,
          [id]: { ok: false, error: err instanceof Error ? err.message : String(err) },
        }));
      }
    }
    setSubmitting(false);
    void queryClient.invalidateQueries({ queryKey: ["my-pending"] });
  };

  return (
    <div className="mx-auto max-w-3xl space-y-4 px-4 pb-28 pt-6" data-testid="my-pending-page">
      <header className="space-y-2">
        <h1 className="text-xl font-semibold">我的待答</h1>
        <p className="text-sm text-muted-foreground">
          共 {list.data?.total ?? "…"} 张待答卡，已等最久的在前。在卡上作答只是暂存，页底「提交」才会一次写回各卡。
        </p>
        <div className="flex flex-wrap gap-2" role="group" aria-label="按类型过滤">
          <Button size="sm" variant={kindFilter === "all" ? "default" : "outline"} onClick={() => setKindFilter("all")}>
            全部 {rows.length}
          </Button>
          {kinds.map((k) => (
            <Button key={k} size="sm" variant={kindFilter === k ? "default" : "outline"} onClick={() => setKindFilter(k)}>
              {k} {counts[k]}
            </Button>
          ))}
        </div>
      </header>

      {list.isLoading || full.isLoading ? <p className="text-sm text-muted-foreground">加载中…</p> : null}
      {list.error ? <p className="text-sm text-destructive">加载失败：{String(list.error)}</p> : null}
      {!list.isLoading && visible.length === 0 ? (
        <p className="text-sm text-muted-foreground">没有待答的卡 🎉</p>
      ) : null}

      {visible.map((row) => {
        const interaction = full.data?.get(row.id);
        const s = staged[row.id];
        const res = results[row.id];
        const stale = row.waitingHours > STALE_HOURS;
        return (
          <section
            key={row.id}
            data-testid="my-pending-card"
            data-kind={row.kind}
            className={cn("rounded-md border bg-card p-3", s && "border-primary/60")}
          >
            <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
              <Link to={`/issues/${row.issue.identifier ?? row.issue.id}`} className="font-medium underline-offset-2 hover:underline">
                {row.issue.identifier ?? row.issue.id.slice(0, 8)}
              </Link>
              <span className="truncate text-muted-foreground">{row.issue.title}</span>
              <span className="ml-auto rounded bg-muted px-1.5 py-0.5 text-xs">{row.kind}</span>
              <span className={cn("text-xs", stale ? "font-semibold text-red-600" : "text-muted-foreground")}>
                已等 {row.waitingHours}h{stale ? "（>72h）" : ""}
              </span>
            </div>
            {row.title ? <div className="mb-1 text-sm font-medium">{row.title}</div> : null}
            {row.kind === "connection_intent" ? (
              <p className="text-sm">
                这张卡不在此页处理，
                <Link to={`/issues/${row.issue.identifier ?? row.issue.id}`} className="underline">
                  去单里处理 →
                </Link>
              </p>
            ) : interaction ? (
              <IssueThreadInteractionCard
                interaction={interaction}
                onAcceptInteraction={(_i, selectedClientKeys, selectedOptionIds, rememberAction) =>
                  stage(row.id, { type: "accept", selectedClientKeys, selectedOptionIds, rememberAction })
                }
                onRejectInteraction={(_i, reason) => stage(row.id, { type: "reject", reason })}
                onSubmitInteractionAnswers={(_i, answers, note) =>
                  stage(row.id, { type: "respond", answers, note })
                }
                onSubmitInteractionVerdicts={(_i, verdicts) => stage(row.id, { type: "verdicts", verdicts })}
              />
            ) : (
              <p className="text-sm text-muted-foreground">{row.summary ?? "（正在加载卡内容…）"}</p>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
              {s ? (
                <>
                  <span className="rounded bg-primary/10 px-2 py-0.5 text-primary" data-testid="staged-badge">
                    ✓ {stagedLabel(s)} · 待提交
                  </span>
                  <Button size="sm" variant="ghost" onClick={() => unstage(row.id)}>撤销</Button>
                </>
              ) : (
                <Button size="sm" variant="ghost" onClick={() => stage(row.id, { type: "ignore" })}>
                  忽略（不再问）
                </Button>
              )}
              {res && !res.ok ? (
                <span className="text-destructive" data-testid="card-error">提交失败：{res.error}（可重试）</span>
              ) : null}
            </div>
          </section>
        );
      })}

      <div className="fixed inset-x-0 bottom-0 z-30 border-t bg-background/95 px-4 py-3 backdrop-blur">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">
            已暂存 {stagedIds.length} 张{doneIds.size ? ` · 已提交成功 ${doneIds.size} 张` : ""}
          </span>
          <Button disabled={stagedIds.length === 0 || submitting} onClick={() => void submitAll()} data-testid="submit-all">
            {submitting ? "提交中…" : `提交 ${stagedIds.length} 张`}
          </Button>
        </div>
      </div>
    </div>
  );
}
