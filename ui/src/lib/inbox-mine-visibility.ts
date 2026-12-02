import { INBOX_MINE_ISSUE_STATUS_FILTER } from "@paperclipai/shared";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";
import { filterInboxAutomationScans } from "./inbox-automation";
import {
  DEFAULT_INBOX_ISSUE_COLUMNS,
  INBOX_FILTER_PREFERENCES_KEY_PREFIX,
  INBOX_ISSUE_COLUMNS_KEY,
  getRecentTouchedIssues,
  normalizeInboxIssueColumns,
  upgradeStoredInboxIssueColumns,
  type InboxFilterPreferences,
} from "./inbox";
import {
  applyIssueFilters,
  defaultIssueFilterState,
  normalizeIssueFilterState,
  type IssueFilterState,
  type IssueFilterWorkspaceContext,
} from "./issue-filters";
import { queryKeys } from "./queryKeys";
import {
  loadTaskCollectionPreferences,
  type TaskCollectionPreferenceLocation,
} from "./task-collection-preferences";

/*
 * The sidebar Inbox badge and the Mine tab must agree: badge N <=> N unread rows
 * the user can actually see. Both sides read the same saved view state, the same
 * query and the same filters from this module, so a filter added to one side
 * cannot silently skip the other.
 */

export const INBOX_COLLECTION_KEY = "inbox";
export const INBOX_ISSUE_LIST_LIMIT = 500;

export type StreamlinedInboxViewState = InboxFilterPreferences & {
  showAutomationScans: boolean;
  showDateGroupSeparators: boolean;
};

export const DEFAULT_INBOX_FILTER_PREFERENCES: StreamlinedInboxViewState = {
  showAutomationScans: false,
  allCategoryFilter: "everything",
  allApprovalFilter: "all",
  issueFilters: { ...defaultIssueFilterState },
  showDateGroupSeparators: true,
};

export function normalizeInboxCollectionViewState(value: unknown): StreamlinedInboxViewState {
  const candidate = value && typeof value === "object"
    ? value as Partial<StreamlinedInboxViewState>
    : {};
  const category = candidate.allCategoryFilter;
  const approval = candidate.allApprovalFilter;
  return {
    allCategoryFilter:
      category === "issues_i_touched"
      || category === "join_requests"
      || category === "approvals"
      || category === "failed_runs"
      || category === "alerts"
        ? category
        : "everything",
    allApprovalFilter: approval === "actionable" || approval === "resolved" ? approval : "all",
    issueFilters: {
      ...normalizeIssueFilterState(candidate.issueFilters),
      // The filter menu no longer offers Workspace. Drop a saved selection so
      // it cannot keep hiding tasks. A task-link workspace query is applied
      // by the task list after this load.
      workspaces: [],
    },
    showDateGroupSeparators: candidate.showDateGroupSeparators !== false,
    showAutomationScans: candidate.showAutomationScans === true,
  };
}

export function inboxCollectionPreferenceLocation(
  companyId: string | null | undefined,
): TaskCollectionPreferenceLocation {
  return {
    companyId: companyId ?? "__unscoped__",
    collectionKey: INBOX_COLLECTION_KEY,
    legacyViewStorageKey: companyId
      ? `${INBOX_FILTER_PREFERENCES_KEY_PREFIX}:${companyId}`
      : undefined,
    legacyColumnsStorageKey: INBOX_ISSUE_COLUMNS_KEY,
  };
}

export function loadInboxCollectionPreferences(companyId: string | null | undefined) {
  return loadTaskCollectionPreferences({
    ...inboxCollectionPreferenceLocation(companyId),
    defaultViewState: DEFAULT_INBOX_FILTER_PREFERENCES,
    defaultColumns: DEFAULT_INBOX_ISSUE_COLUMNS,
    normalizeViewState: normalizeInboxCollectionViewState,
    normalizeColumns: (value) => Array.isArray(value)
      ? normalizeInboxIssueColumns(value)
      : DEFAULT_INBOX_ISSUE_COLUMNS,
    upgradeColumns: upgradeStoredInboxIssueColumns,
  });
}

/** One cache entry for the Mine issues, shared by the badge and the Inbox page. */
export function mineInboxIssuesQueryKey(companyId: string) {
  return [
    ...queryKeys.issues.listMineByMe(companyId),
    "compact",
    "with-routine-executions",
    "live-descendant-summary",
    INBOX_ISSUE_LIST_LIMIT,
  ] as const;
}

export function fetchMineInboxIssues(companyId: string): Promise<Issue[]> {
  return issuesApi.listCompact(companyId, {
    touchedByUserId: "me",
    inboxArchivedByUserId: "me",
    status: INBOX_MINE_ISSUE_STATUS_FILTER,
    includeRoutineExecutions: true,
    includeLiveDescendantSummary: true,
    limit: INBOX_ISSUE_LIST_LIMIT,
  }).then((rows) => rows as Issue[]);
}

/**
 * Recent touched issues minus local archives; archive first so the recent cap
 * counts kept rows. A task with a card waiting on you stays even past the cap.
 */
export function selectRecentInboxIssues(
  issues: readonly Issue[],
  locallyArchivedIssueIds: ReadonlySet<string>,
): Issue[] {
  const kept = issues.filter((issue) => !locallyArchivedIssueIds.has(issue.id));
  const recent = getRecentTouchedIssues(kept);
  const recentIds = new Set(recent.map((issue) => issue.id));
  const pinned = kept.filter((issue) => issue.hasPendingRequestForMe === true && !recentIds.has(issue.id));
  return pinned.length === 0 ? recent : [...recent, ...pinned];
}

export interface InboxIssueVisibilityOptions {
  issueFilters: IssueFilterState;
  showAutomationScans: boolean;
  currentUserId: string | null | undefined;
  liveIssueIds?: ReadonlySet<string>;
  issueFilterContext?: IssueFilterWorkspaceContext;
  searching?: boolean;
}

/** The rows a Mine / Recent / Unread tab actually shows, before search. */
export function selectVisibleInboxIssues(
  issues: Issue[],
  {
    issueFilters,
    showAutomationScans,
    currentUserId,
    liveIssueIds,
    issueFilterContext,
    searching = false,
  }: InboxIssueVisibilityOptions,
): Issue[] {
  return filterInboxAutomationScans(
    applyIssueFilters(issues, issueFilters, currentUserId, false, liveIssueIds, issueFilterContext),
    { showScans: showAutomationScans, currentUserId, searching },
  );
}
