import { useEffect, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Loader2, Search } from "lucide-react";
import type { AttentionRecentDelivery } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { attentionApi } from "../api/attention";
import { queryKeys } from "../lib/queryKeys";
import { formatDateTime, relativeTime } from "../lib/utils";
import { Curtain } from "./DecisionShelf";
import { DeliveryDocumentLink } from "./DeliveryDocumentLink";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export const RECENT_DELIVERIES_PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 300;

/**
 * "最近交付" (PEN-1297): done issues that have a deliverable document, so a
 * delivery stays findable after it leaves `in_review`. Read-only history — no
 * verbs, and it is a separate query, so it never touches the desk badge. Pages
 * through the whole history with 查看更多, and the search reaches anything
 * beyond the loaded window. Mounted on the Dashboard (above Recent Tasks, not
 * gated by enableDecisions) and on /decisions — same component, same query.
 */
export function RecentDeliveries({ companyId }: { companyId: string }) {
  // Open by default: the point is that a finished delivery is one click away.
  const [open, setOpen] = useState(true);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");

  useEffect(() => {
    const handle = window.setTimeout(() => setQuery(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(handle);
  }, [search]);

  const history = useInfiniteQuery({
    queryKey: queryKeys.attentionRecentDeliveries(companyId, query),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => attentionApi.recentDeliveries(companyId, {
      q: query || undefined,
      cursor: pageParam ?? undefined,
      limit: RECENT_DELIVERIES_PAGE_SIZE,
    }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: open,
  });
  const deliveries = history.data?.pages.flatMap((page) => page.items) ?? [];
  const count = history.data
    ? `${deliveries.length}${history.hasNextPage ? "+" : ""}`
    : undefined;

  return (
    <Curtain label="最近交付" count={count} open={open} onToggle={() => setOpen((prev) => !prev)}>
      <div className="space-y-3" data-testid="recent-deliveries">
        <p className="text-xs text-muted-foreground">
          已完成且附了文档的任务，按完成时间倒序。只供回查成果，不计入待办。
        </p>
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="按编号或标题查历史交付，如 PEN-834"
            aria-label="搜索历史交付"
            className="h-8 pl-8 text-sm"
          />
        </div>
        {history.isLoading ? (
          <p className="text-xs text-muted-foreground">Loading deliveries…</p>
        ) : history.isError ? (
          <p role="alert" className="text-xs text-destructive">
            {(history.error as Error)?.message ?? "最近交付加载失败。"}
          </p>
        ) : deliveries.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {query ? `没有匹配「${query}」的已完成交付。` : "还没有已完成且附了文档的任务。"}
          </p>
        ) : (
          <ul className="divide-y divide-border rounded-xl border border-border bg-card">
            {deliveries.map((delivery) => (
              <RecentDeliveryRow key={delivery.issueId} delivery={delivery} />
            ))}
          </ul>
        )}
        {history.hasNextPage && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => history.fetchNextPage()}
            disabled={history.isFetchingNextPage}
            data-testid="recent-deliveries-more"
          >
            {history.isFetchingNextPage && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
            查看更多
          </Button>
        )}
      </div>
    </Curtain>
  );
}

function RecentDeliveryRow({ delivery }: { delivery: AttentionRecentDelivery }) {
  return (
    <li className="flex flex-col gap-1 px-4 py-3" data-testid="recent-delivery" data-issue-id={delivery.issueId}>
      <div className="flex min-w-0 items-baseline gap-2">
        <Link
          to={delivery.href}
          className="shrink-0 font-mono text-(length:--text-nano) text-muted-foreground hover:text-foreground"
        >
          {delivery.identifier ?? "Task"}
        </Link>
        <span className="min-w-0 truncate text-sm font-medium text-foreground" title={delivery.title}>
          {delivery.title}
        </span>
      </div>
      <DeliveryDocumentLink document={delivery.document} />
      <span className="text-(length:--text-nano) text-muted-foreground" title={formatDateTime(delivery.completedAt)}>
        {delivery.deliveredByAgentName ? `${delivery.deliveredByAgentName} · ` : ""}完成于 {relativeTime(delivery.completedAt)}
      </span>
    </li>
  );
}
