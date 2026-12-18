import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useInitialIssueReady } from "./useInitialIssueReady";
import { accessApi } from "../api/access";
import { ApiError } from "../api/client";
import { inboxDismissalsApi } from "../api/inboxDismissals";
import { inboxReadItemsApi, type InboxReadItem } from "../api/inboxReadItems";
import { approvalsApi } from "../api/approvals";
import { authApi } from "../api/auth";
import { dashboardApi } from "../api/dashboard";
import { heartbeatsApi } from "../api/heartbeats";
import { queryKeys } from "../lib/queryKeys";
import { useLocalInboxArchiveIssueIds } from "../lib/inboxArchiveCache";
import {
  fetchMineInboxIssues,
  loadInboxCollectionPreferences,
  mineInboxIssuesQueryKey,
  selectRecentInboxIssues,
  selectVisibleInboxIssues,
  type StreamlinedInboxViewState,
} from "../lib/inbox-mine-visibility";
import { collectLiveIssueIds } from "../lib/liveIssueIds";
import { TASK_COLLECTION_PREFERENCES_CHANGED } from "../lib/task-collection-preferences";
import { useIssueExternalObjectSummaries } from "./useIssueExternalObjects";
import { usePublishSharedQueryData, useSharedPollingQuery } from "./useSharedPolling";
import {
  buildInboxDismissedAtByKey,
  computeInboxBadgeData,
  loadDismissedInboxAlerts,
  saveDismissedInboxAlerts,
  loadReadInboxItems,
  saveReadInboxItems,
  isReadItemsMigrated,
  markReadItemsMigrated,
} from "../lib/inbox";

const INBOX_BADGE_HEARTBEAT_RUN_LIMIT = 200;
const INBOX_BADGE_HOT_PATH_STALE_MS = 30_000;

export function useDismissedInboxAlerts() {
  const [dismissed, setDismissed] = useState<Set<string>>(loadDismissedInboxAlerts);

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== "paperclip:inbox:dismissed") return;
      setDismissed(loadDismissedInboxAlerts());
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  const dismiss = (id: string) => {
    setDismissed((prev) => {
      const next = new Set(prev);
      next.add(id);
      saveDismissedInboxAlerts(next);
      return next;
    });
  };

  return { dismissed, dismiss };
}

export function useInboxDismissals(companyId: string | null | undefined) {
  const queryClient = useQueryClient();
  const queryKey = companyId
    ? queryKeys.inboxDismissals(companyId)
    : ["inbox-dismissals", "__disabled__"] as const;

  const { data: dismissals = [] } = useQuery({
    queryKey,
    queryFn: () => inboxDismissalsApi.list(companyId!),
    enabled: !!companyId,
  });

  const dismissMutation = useMutation({
    mutationFn: ({ itemKey }: { itemKey: string }) => inboxDismissalsApi.dismiss(companyId!, itemKey),
    onMutate: async ({ itemKey }) => {
      if (!companyId) return { previous: [] as typeof dismissals };
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<typeof dismissals>(queryKey) ?? [];
      const now = new Date();
      queryClient.setQueryData(queryKey, [
        {
          id: `optimistic:${itemKey}`,
          companyId,
          userId: "me",
          itemKey,
          dismissedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        ...previous.filter((dismissal) => dismissal.itemKey !== itemKey),
      ]);
      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (!context) return;
      queryClient.setQueryData(queryKey, context.previous);
    },
    onSettled: () => {
      if (!companyId) return;
      invalidateDismissalConsumers();
    },
  });

  function invalidateDismissalConsumers() {
    if (!companyId) return;
    queryClient.invalidateQueries({ queryKey });
    queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(companyId) });
    // The attention feed derives its rows from server-side dismissals, so any
    // dismiss/snooze/restore must re-pull it to keep the queue and curtains in sync.
    queryClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) });
  }

  const snoozeMutation = useMutation({
    mutationFn: ({ itemKey, snoozedUntil }: { itemKey: string; snoozedUntil: string }) =>
      inboxDismissalsApi.snooze(companyId!, itemKey, snoozedUntil),
    onSettled: invalidateDismissalConsumers,
  });

  const restoreMutation = useMutation({
    mutationFn: ({ itemKey }: { itemKey: string }) => inboxDismissalsApi.restore(companyId!, itemKey),
    onSettled: invalidateDismissalConsumers,
  });

  const dismissedAtByKey = useMemo(
    () => buildInboxDismissedAtByKey(dismissals),
    [dismissals],
  );

  // Stable identities (react-query keeps `mutate` referentially stable) so
  // consumers can hand these to memoized rows without breaking memoization.
  const dismissMutate = dismissMutation.mutate;
  const snoozeMutate = snoozeMutation.mutate;
  const restoreMutate = restoreMutation.mutate;
  const dismiss = useCallback((itemKey: string) => dismissMutate({ itemKey }), [dismissMutate]);
  const snooze = useCallback(
    (itemKey: string, snoozedUntil: string) => snoozeMutate({ itemKey, snoozedUntil }),
    [snoozeMutate],
  );
  const restore = useCallback((itemKey: string) => restoreMutate({ itemKey }), [restoreMutate]);

  return {
    dismissals,
    dismissedAtByKey,
    dismiss,
    snooze,
    restore,
    isPending: dismissMutation.isPending || snoozeMutation.isPending || restoreMutation.isPending,
  };
}

const READ_ITEM_KEY_RE = /^(approval|join|run):.+$/;
const READ_ITEMS_UPLOAD_CHUNK = 500;
/** In-flight uploads of the browser-local read marks, shared by every hook instance. */
const readItemsMigrationsInFlight = new Map<string, Promise<void>>();

/**
 * One-time upload of the legacy browser-local read marks to the server. The local
 * set isn't company-scoped, so every company uploads it once; ids from other
 * companies never match a row and are inert.
 */
async function migrateLocalReadItems(companyId: string) {
  const keys = [...loadReadInboxItems()].filter((key) => READ_ITEM_KEY_RE.test(key) && key.length <= 200);
  for (let i = 0; i < keys.length; i += READ_ITEMS_UPLOAD_CHUNK) {
    await inboxReadItemsApi.markRead(companyId, keys.slice(i, i + READ_ITEMS_UPLOAD_CHUNK));
  }
  markReadItemsMigrated(companyId);
}

/**
 * Read marks for non-issue inbox rows (approvals, failed runs, join requests),
 * stored per user on the server so they follow the user across devices.
 */
export function useReadInboxItems(companyId: string | null | undefined) {
  const queryClient = useQueryClient();
  const queryKey = companyId
    ? queryKeys.inboxReadItems(companyId)
    : ["inbox-read-items", "__disabled__"] as const;
  const [migrated, setMigrated] = useState(() => !companyId || isReadItemsMigrated(companyId));

  const { data: rows } = useQuery({
    queryKey,
    queryFn: () => inboxReadItemsApi.list(companyId!),
    enabled: !!companyId,
  });

  useEffect(() => {
    if (!companyId) return;
    if (isReadItemsMigrated(companyId)) {
      setMigrated(true);
      return;
    }
    setMigrated(false);
    let cancelled = false;
    let upload = readItemsMigrationsInFlight.get(companyId);
    if (!upload) {
      upload = migrateLocalReadItems(companyId)
        .then(() => queryClient.invalidateQueries({ queryKey: queryKeys.inboxReadItems(companyId) }))
        .finally(() => readItemsMigrationsInFlight.delete(companyId));
      readItemsMigrationsInFlight.set(companyId, upload);
    }
    upload.then(
      () => { if (!cancelled) setMigrated(true); },
      // Leave it unmigrated (local marks still count) and retry on the next mount.
      () => undefined,
    );
    return () => { cancelled = true; };
  }, [companyId, queryClient]);

  const readItems = useMemo(() => {
    const keys = new Set((rows ?? []).map((row) => row.itemKey));
    // Until the upload lands, keep honoring the local marks so nothing re-lights.
    if (!migrated) for (const key of loadReadInboxItems()) keys.add(key);
    return keys;
  }, [rows, migrated]);

  const setOptimistic = useCallback(
    (update: (rows: InboxReadItem[]) => InboxReadItem[]) => {
      if (!companyId) return;
      queryClient.setQueryData<InboxReadItem[]>(queryKeys.inboxReadItems(companyId), (prev) => update(prev ?? []));
    },
    [companyId, queryClient],
  );

  const settle = useCallback(() => {
    if (!companyId) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.inboxReadItems(companyId) });
  }, [companyId, queryClient]);

  const markRead = useCallback((itemKey: string) => {
    if (!companyId || !READ_ITEM_KEY_RE.test(itemKey)) return;
    const now = new Date();
    setOptimistic((prev) => prev.some((row) => row.itemKey === itemKey)
      ? prev
      : [{ id: `optimistic:${itemKey}`, companyId, userId: "me", itemKey, readAt: now, createdAt: now }, ...prev]);
    inboxReadItemsApi.markRead(companyId, [itemKey]).finally(settle);
  }, [companyId, setOptimistic, settle]);

  const markUnread = useCallback((itemKey: string) => {
    if (!companyId || !READ_ITEM_KEY_RE.test(itemKey)) return;
    setOptimistic((prev) => prev.filter((row) => row.itemKey !== itemKey));
    // Drop the legacy local mark too, so a pending upload can't bring it back.
    const local = loadReadInboxItems();
    if (local.delete(itemKey)) saveReadInboxItems(local);
    inboxReadItemsApi.markUnread(companyId, itemKey).finally(settle);
  }, [companyId, setOptimistic, settle]);

  return { readItems, markRead, markUnread };
}

function subscribeInboxViewState(onChange: () => void) {
  window.addEventListener(TASK_COLLECTION_PREFERENCES_CHANGED, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(TASK_COLLECTION_PREFERENCES_CHANGED, onChange);
    window.removeEventListener("storage", onChange);
  };
}

/** The Inbox page's saved view state (filters, Show scan tasks), kept live for the badge. */
export function useInboxViewState(companyId: string | null | undefined): StreamlinedInboxViewState {
  // Snapshot as a string so useSyncExternalStore sees a stable value between changes.
  const getSnapshot = useCallback(
    () => JSON.stringify(loadInboxCollectionPreferences(companyId).viewState),
    [companyId],
  );
  const serialized = useSyncExternalStore(subscribeInboxViewState, getSnapshot, getSnapshot);
  return useMemo(() => JSON.parse(serialized) as StreamlinedInboxViewState, [serialized]);
}

export function useInboxBadge(companyId: string | null | undefined) {
  const locallyArchivedIssueIds = useLocalInboxArchiveIssueIds(companyId);
  const { readItems } = useReadInboxItems(companyId);
  const { issueFilters, showAutomationScans } = useInboxViewState(companyId);
  const { dismissed: dismissedAlerts } = useDismissedInboxAlerts();
  const { dismissedAtByKey } = useInboxDismissals(companyId);
  const { data: session } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
  });

  const { data: approvals = [] } = useQuery({
    queryKey: queryKeys.approvals.list(companyId!),
    queryFn: () => approvalsApi.list(companyId!),
    enabled: !!companyId,
  });

  const { data: joinRequests = [] } = useQuery({
    queryKey: queryKeys.access.joinRequests(companyId!),
    queryFn: async () => {
      try {
        return await accessApi.listJoinRequests(companyId!, "pending_approval");
      } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          return [];
        }
        throw err;
      }
    },
    enabled: !!companyId,
    retry: false,
  });

  const loadBadgeDetails = useInitialIssueReady() && !!companyId;
  const dashboardQueryKey = queryKeys.dashboard(companyId!);
  const sharedDashboard = useSharedPollingQuery({
    companyId,
    resourceKey: "dashboard",
    queryKey: dashboardQueryKey,
    enabled: loadBadgeDetails,
  });
  const { data: dashboard, dataUpdatedAt: dashboardUpdatedAt } = useQuery({
    queryKey: dashboardQueryKey,
    queryFn: () => dashboardApi.summary(companyId!),
    enabled: loadBadgeDetails,
  });
  usePublishSharedQueryData(sharedDashboard, dashboard, dashboardUpdatedAt);

  // Same cache entry as the Inbox page's Mine query, so both read identical rows.
  const mineIssuesQueryKey = mineInboxIssuesQueryKey(companyId!);
  const sharedMineIssues = useSharedPollingQuery({
    companyId,
    resourceKey: "inbox:mine-issues",
    queryKey: mineIssuesQueryKey,
    enabled: loadBadgeDetails,
  });
  const { data: mineIssuesRaw = [], dataUpdatedAt: mineIssuesUpdatedAt } = useQuery({
    queryKey: mineIssuesQueryKey,
    queryFn: () => fetchMineInboxIssues(companyId!),
    enabled: loadBadgeDetails,
    refetchOnWindowFocus: false,
    staleTime: INBOX_BADGE_HOT_PATH_STALE_MS,
  });
  usePublishSharedQueryData(sharedMineIssues, mineIssuesRaw, mineIssuesUpdatedAt);

  const mineIssues = useMemo(
    () => selectRecentInboxIssues(mineIssuesRaw, locallyArchivedIssueIds),
    [locallyArchivedIssueIds, mineIssuesRaw],
  );
  const currentUserId = session?.user.id ?? session?.session.userId ?? null;

  // Only the "Live only" and external-status filters need extra data; fetch it just then.
  const { data: liveRuns } = useQuery({
    queryKey: queryKeys.liveRuns(companyId!),
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId!),
    enabled: !!companyId && issueFilters.liveOnly,
  });
  const liveIssueIds = useMemo(
    () => (issueFilters.liveOnly ? collectLiveIssueIds(liveRuns, mineIssuesRaw) : undefined),
    [issueFilters.liveOnly, liveRuns, mineIssuesRaw],
  );
  const externalSummaryIssueIds = useMemo(
    () => (issueFilters.externalObjectStatuses.length > 0 ? mineIssues.map((issue) => issue.id) : []),
    [issueFilters.externalObjectStatuses.length, mineIssues],
  );
  const {
    summaries: externalObjectSummaryByIssueId,
    isLoading: externalObjectSummariesLoading,
    isReady: externalObjectSummariesReady,
  } = useIssueExternalObjectSummaries(companyId, externalSummaryIssueIds);
  const issueFilterContext = useMemo(() => ({
    externalObjectSummaryByIssueId,
    externalObjectSummariesReady: externalObjectSummariesReady && !externalObjectSummariesLoading,
  }), [externalObjectSummariesLoading, externalObjectSummariesReady, externalObjectSummaryByIssueId]);

  const visibleMineIssues = useMemo(
    () => selectVisibleInboxIssues(mineIssues, {
      issueFilters,
      showAutomationScans,
      currentUserId,
      liveIssueIds,
      issueFilterContext,
    }),
    [mineIssues, issueFilters, showAutomationScans, currentUserId, liveIssueIds, issueFilterContext],
  );
  const issueById = useMemo(
    () => new Map(mineIssuesRaw.map((issue) => [issue.id, issue] as const)),
    [mineIssuesRaw],
  );

  const { data: heartbeatRuns = [] } = useQuery({
    queryKey: [...queryKeys.heartbeats(companyId!), "limit", INBOX_BADGE_HEARTBEAT_RUN_LIMIT],
    queryFn: () => heartbeatsApi.list(companyId!, undefined, INBOX_BADGE_HEARTBEAT_RUN_LIMIT, { summary: true }),
    enabled: loadBadgeDetails,
    refetchOnWindowFocus: false,
    staleTime: INBOX_BADGE_HOT_PATH_STALE_MS,
  });

  return useMemo(
    () =>
      computeInboxBadgeData({
        approvals,
        joinRequests,
        dashboard,
        heartbeatRuns,
        mineIssues: visibleMineIssues,
        dismissedAlerts,
        dismissedAtByKey,
        currentUserId,
        issueById,
        readItems,
      }),
    [approvals, joinRequests, dashboard, heartbeatRuns, visibleMineIssues, dismissedAlerts, dismissedAtByKey, currentUserId, issueById, readItems],
  );
}
