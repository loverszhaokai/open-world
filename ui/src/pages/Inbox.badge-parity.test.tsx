// @vitest-environment jsdom

// PEN-644: the sidebar badge said 1 while Mine showed no unread row. The badge
// and the Mine list now share one filter path; these tests render both against
// the same data and require badge === number of rows carrying an unread dot.

import type { ComponentProps } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Approval, HeartbeatRun, Issue } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useInboxBadge } from "../hooks/useInboxBadge";
import { READ_ITEMS_KEY, RECENT_ISSUES_LIMIT } from "../lib/inbox";
import { inboxCollectionPreferenceLocation, DEFAULT_INBOX_FILTER_PREFERENCES } from "../lib/inbox-mine-visibility";
import {
  beginLocalInboxArchive,
  clearLocalInboxArchive,
  getLocalInboxArchiveIssueIds,
} from "../lib/inboxArchiveCache";
import { saveTaskCollectionPreferences } from "../lib/task-collection-preferences";
import { DEFAULT_INBOX_ISSUE_COLUMNS, isReadItemsMigrated, markReadItemsMigrated } from "../lib/inbox";

const routerMock = vi.hoisted(() => ({
  location: { pathname: "/", search: "", hash: "" },
  navigate: vi.fn(),
}));

const externalObjectMocks = vi.hoisted(() => ({
  summaries: new Map(),
}));

const apiMocks = vi.hoisted(() => ({
  approvalsList: vi.fn(),
  joinRequestsList: vi.fn(),
  userDirectoryList: vi.fn(),
  authSession: vi.fn(),
  dashboardSummary: vi.fn(),
  executionWorkspaceSummaries: vi.fn(),
  issuesList: vi.fn(),
  issuesCount: vi.fn(),
  issueLabels: vi.fn(),
  retryTask: vi.fn(),
  archiveFromInbox: vi.fn(),
  unarchiveFromInbox: vi.fn(),
  issuesUpdate: vi.fn(),
  agentsList: vi.fn(),
  heartbeatRunsList: vi.fn(),
  liveRunsForCompany: vi.fn(),
  experimentalSettings: vi.fn(),
  projectsList: vi.fn(),
  readItemsList: vi.fn(),
  readItemsMarkRead: vi.fn(),
  readItemsMarkUnread: vi.fn(),
}));

vi.mock("../api/approvals", () => ({
  approvalsApi: { list: apiMocks.approvalsList },
}));

vi.mock("../api/access", async () => {
  const actual = await vi.importActual<typeof import("../api/access")>("../api/access");
  return {
    ...actual,
    accessApi: {
      listJoinRequests: apiMocks.joinRequestsList,
      listUserDirectory: apiMocks.userDirectoryList,
    },
  };
});

vi.mock("../api/auth", () => ({
  authApi: { getSession: apiMocks.authSession },
}));

vi.mock("../api/dashboard", () => ({
  dashboardApi: { summary: apiMocks.dashboardSummary },
}));

vi.mock("../api/execution-workspaces", () => ({
  executionWorkspacesApi: { listSummaries: apiMocks.executionWorkspaceSummaries },
}));

vi.mock("../api/issues", () => ({
  issuesApi: {
    list: apiMocks.issuesList,
    // "Needs me" (PEN-698) is its own query; these parity cases cover Mine only.
    listCompact: (companyId: string, filters?: { needsUserId?: string }) =>
      filters?.needsUserId ? Promise.resolve([]) : apiMocks.issuesList(companyId, filters),
    count: apiMocks.issuesCount,
    listLabels: apiMocks.issueLabels,
    retryTask: apiMocks.retryTask,
    markRead: vi.fn(),
    markUnread: vi.fn(),
    archiveFromInbox: apiMocks.archiveFromInbox,
    unarchiveFromInbox: apiMocks.unarchiveFromInbox,
    update: apiMocks.issuesUpdate,
  },
}));

vi.mock("../api/agents", () => ({
  agentsApi: { list: apiMocks.agentsList },
}));

vi.mock("../api/heartbeats", () => ({
  heartbeatsApi: {
    list: apiMocks.heartbeatRunsList,
    liveRunsForCompany: apiMocks.liveRunsForCompany,
  },
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: { getExperimental: apiMocks.experimentalSettings },
}));

vi.mock("../api/projects", () => ({
  projectsApi: { list: apiMocks.projectsList },
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

const toastMocks = vi.hoisted(() => ({ pushToast: vi.fn() }));

vi.mock("../context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: toastMocks.pushToast }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn() }),
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("../api/inboxReadItems", () => ({
  inboxReadItemsApi: {
    list: () => apiMocks.readItemsList(),
    markRead: (companyId: string, itemKeys: string[]) => apiMocks.readItemsMarkRead(companyId, itemKeys),
    markUnread: (companyId: string, itemKey: string) => apiMocks.readItemsMarkUnread(companyId, itemKey),
  },
}));

vi.mock("../api/inboxDismissals", () => ({
  inboxDismissalsApi: { list: () => Promise.resolve([]), dismiss: vi.fn(), snooze: vi.fn(), restore: vi.fn() },
}));

vi.mock("../hooks/useIssueExternalObjects", () => ({
  useIssueExternalObjectSummaries: () => ({
    summaries: externalObjectMocks.summaries,
    isLoading: false,
    isReady: true,
  }),
}));

import { Inbox } from "./Inbox";

vi.mock("@/lib/router", () => ({
  Link: ({ children, className, to, ...props }: ComponentProps<"a"> & { to?: string }) => (
    <a className={className} href={to} {...props}>{children}</a>
  ),
  useLocation: () => routerMock.location,
  useNavigate: () => routerMock.navigate,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

function createIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-1",
    identifier: "PAP-904",
    companyId: "company-1",
    projectId: null,
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    title: "Inbox item",
    description: null,
    status: "todo",
    priority: "medium",
    reviewPolicy: null,
    assigneeAgentId: null,
    assigneeUserId: null,
    responsibleUserId: null,
    createdByAgentId: null,
    createdByUserId: null,
    issueNumber: 904,
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: new Date("2026-03-11T00:00:00.000Z"),
    updatedAt: new Date("2026-03-11T00:00:00.000Z"),
    labels: [],
    labelIds: [],
    myLastTouchAt: null,
    lastExternalCommentAt: null,
    lastActivityAt: new Date("2026-03-11T00:00:00.000Z"),
    isUnreadForMe: false,
    ...overrides,
    workMode: overrides.workMode ?? "standard",
  };
}

function createApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: "approval-1",
    companyId: "company-1",
    type: "hire_agent",
    requestedByAgentId: null,
    requestedByUserId: "local-board",
    status: "pending",
    payload: { name: "New teammate" },
    decisionNote: null,
    decidedByUserId: null,
    decidedAt: null,
    createdAt: new Date("2026-03-11T00:00:00.000Z"),
    updatedAt: new Date("2026-03-11T00:00:00.000Z"),
    ...overrides,
  };
}

function createFailedRun(overrides: Partial<HeartbeatRun> = {}): HeartbeatRun {
  return {
    id: "run-1",
    issueId: null,
    scopeKind: "company",
    companyId: "company-1",
    agentId: "agent-1",
    responsibleUserId: null,
    invocationSource: "assignment",
    triggerDetail: null,
    status: "failed",
    error: "boom",
    wakeupRequestId: null,
    exitCode: null,
    signal: null,
    usageJson: null,
    resultJson: null,
    sessionIdBefore: null,
    sessionIdAfter: null,
    logStore: null,
    logRef: null,
    logBytes: null,
    logSha256: null,
    logCompressed: false,
    stdoutExcerpt: null,
    stderrExcerpt: null,
    errorCode: null,
    externalRunId: null,
    processPid: null,
    processGroupId: null,
    processStartedAt: null,
    lastOutputAt: null,
    lastOutputSeq: 0,
    lastOutputStream: null,
    lastOutputBytes: null,
    retryOfRunId: null,
    processLossRetryCount: 0,
    livenessState: null,
    livenessReason: null,
    continuationAttempt: 0,
    lastUsefulActionAt: null,
    nextAction: null,
    contextSnapshot: null,
    startedAt: new Date("2026-03-11T00:00:00.000Z"),
    finishedAt: new Date("2026-03-11T00:01:00.000Z"),
    createdAt: new Date("2026-03-11T00:00:00.000Z"),
    updatedAt: new Date("2026-03-11T00:01:00.000Z"),
    ...overrides,
  };
}

const SCAN_LABEL = {
  id: "scan-label", companyId: "company-1", name: "automation:scan", color: "var(--muted)",
  createdAt: new Date(), updatedAt: new Date(),
};

function BadgeProbe() {
  const badge = useInboxBadge("company-1");
  return <output data-testid="inbox-badge">{badge.inbox}</output>;
}

function saveInboxView(patch: Partial<typeof DEFAULT_INBOX_FILTER_PREFERENCES>) {
  saveTaskCollectionPreferences(inboxCollectionPreferenceLocation("company-1"), {
    viewState: { ...DEFAULT_INBOX_FILTER_PREFERENCES, ...patch },
    columns: DEFAULT_INBOX_ISSUE_COLUMNS,
  });
}

function readRow(itemKey: string) {
  const now = new Date("2026-12-02T00:00:00.000Z");
  return { id: `read-${itemKey}`, companyId: "company-1", userId: "local-board", itemKey, readAt: now, createdAt: now };
}

describe("Inbox badge matches the Mine list (PEN-644)", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let client: QueryClient;

  beforeEach(() => {
    localStorage.clear();
    for (const mock of Object.values(apiMocks)) mock.mockReset();
    externalObjectMocks.summaries.clear();
    routerMock.location.pathname = "/inbox/mine";
    localStorage.setItem("paperclip:inbox:group-by", "none");
    apiMocks.approvalsList.mockResolvedValue([]);
    apiMocks.joinRequestsList.mockResolvedValue([]);
    apiMocks.userDirectoryList.mockResolvedValue({ users: [] });
    apiMocks.authSession.mockResolvedValue({ user: { id: "local-board" }, session: { userId: "local-board" } });
    apiMocks.dashboardSummary.mockResolvedValue({ agents: { error: 0 }, costs: { monthBudgetCents: 0, monthUtilizationPercent: 0 } });
    apiMocks.executionWorkspaceSummaries.mockResolvedValue([]);
    apiMocks.issuesList.mockResolvedValue([]);
    apiMocks.issuesCount.mockResolvedValue({ count: 0 });
    apiMocks.issueLabels.mockResolvedValue([]);
    apiMocks.agentsList.mockResolvedValue([]);
    apiMocks.heartbeatRunsList.mockResolvedValue([]);
    apiMocks.liveRunsForCompany.mockResolvedValue([]);
    apiMocks.experimentalSettings.mockResolvedValue({ enableIsolatedWorkspaces: false, enableStreamlinedUi: true });
    apiMocks.projectsList.mockResolvedValue([]);
    // A tiny server: uploaded / marked keys come back from list.
    const serverReadKeys = new Set<string>();
    apiMocks.readItemsList.mockImplementation(async () => [...serverReadKeys].map(readRow));
    apiMocks.readItemsMarkRead.mockImplementation(async (_companyId: string, keys: string[]) => {
      for (const key of keys) serverReadKeys.add(key);
      return keys.map(readRow);
    });
    apiMocks.readItemsMarkUnread.mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.appendChild(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: 0 } } });
  });

  afterEach(() => {
    if (root) act(() => root!.unmount());
    root = null;
    client.clear();
    for (const issueId of getLocalInboxArchiveIssueIds("company-1")) clearLocalInboxArchive("company-1", issueId);
    container.remove();
  });

  const badgeCount = () => Number(container.querySelector('[data-testid="inbox-badge"]')?.textContent ?? NaN);
  const unreadRowCount = () =>
    [...container.querySelectorAll("[data-inbox-item]")]
      .filter((row) => row.querySelector('button[aria-label="Mark as read"]') !== null).length;

  async function renderBoth(waitForText: string) {
    root = createRoot(container);
    await act(async () => {
      root!.render(<QueryClientProvider client={client}><BadgeProbe /><Inbox /></QueryClientProvider>);
    });
    await vi.waitFor(() => expect(container.textContent).toContain(waitForText));
  }

  async function expectParity(expected: number) {
    await vi.waitFor(() => {
      expect(unreadRowCount()).toBe(expected);
      expect(badgeCount()).toBe(expected);
    });
  }

  it("does not count a hidden scan task, and counts it once Show scan tasks is on", async () => {
    // The reported case: a done, medium, unassigned scan with a new comment.
    const scan = createIssue({
      id: "scan", identifier: "PEN-547", title: "Slack 待办 2026-12-01", status: "done",
      labels: [SCAN_LABEL], isUnreadForMe: true,
    });
    const read = createIssue({ id: "read", identifier: "PEN-2", title: "Already read task" });
    apiMocks.issuesList.mockResolvedValue([scan, read]);

    await renderBoth(read.title);
    expect(container.textContent).not.toContain(scan.title);
    await expectParity(0);

    const toggle = [...container.querySelectorAll("button")].find((button) => button.textContent === "Show scan tasks");
    expect(toggle).toBeDefined();
    await act(async () => toggle!.click());
    await vi.waitFor(() => expect(container.textContent).toContain(scan.title));
    await expectParity(1);
  });

  it("keeps counting a scan that needs attention, because Mine still shows it", async () => {
    const scan = createIssue({
      id: "scan", identifier: "PEN-3", title: "Scan waiting for review", status: "in_review",
      labels: [SCAN_LABEL], isUnreadForMe: true,
    });
    apiMocks.issuesList.mockResolvedValue([scan]);
    await renderBoth(scan.title);
    await expectParity(1);
  });

  it("applies the saved Mine filters to the badge", async () => {
    saveInboxView({ issueFilters: { ...DEFAULT_INBOX_FILTER_PREFERENCES.issueFilters, statuses: ["todo"] } });
    const todo = createIssue({ id: "todo", identifier: "PEN-4", title: "Unread todo", status: "todo", isUnreadForMe: true });
    const review = createIssue({ id: "review", identifier: "PEN-5", title: "Unread review", status: "in_review", isUnreadForMe: true });
    apiMocks.issuesList.mockResolvedValue([todo, review]);
    await renderBoth(todo.title);
    expect(container.textContent).not.toContain(review.title);
    await expectParity(1);
  });

  it("drops a locally archived unread task from both", async () => {
    const kept = createIssue({ id: "kept", identifier: "PEN-6", title: "Unread kept", isUnreadForMe: true });
    const archived = createIssue({ id: "archived", identifier: "PEN-7", title: "Unread archived", isUnreadForMe: true });
    apiMocks.issuesList.mockResolvedValue([kept, archived]);
    beginLocalInboxArchive("company-1", archived.id);
    await renderBoth(kept.title);
    expect(container.textContent).not.toContain(archived.title);
    await expectParity(1);
  });

  it("honors a read mark made on another device (PEN-664)", async () => {
    apiMocks.heartbeatRunsList.mockResolvedValue([
      createFailedRun({ id: "run-open", agentId: "agent-1" }),
      createFailedRun({ id: "run-read-elsewhere", agentId: "agent-2" }),
    ]);
    apiMocks.approvalsList.mockResolvedValue([createApproval({ id: "approval-pending" })]);
    // The mark comes from the server; this browser's storage is empty.
    apiMocks.readItemsList.mockResolvedValue([readRow("run:run-read-elsewhere")]);
    await renderBoth("Hire Agent: New teammate");
    await expectParity(2); // run-open + approval-pending
  });
  it("uploads legacy browser-local read marks once and keeps honoring them (PEN-664)", async () => {
    apiMocks.heartbeatRunsList.mockResolvedValue([
      createFailedRun({ id: "run-open", agentId: "agent-1" }),
      createFailedRun({ id: "run-old-local", agentId: "agent-2" }),
    ]);
    apiMocks.approvalsList.mockResolvedValue([createApproval({ id: "approval-pending" })]);
    const serverKeys: string[] = [];
    apiMocks.readItemsList.mockImplementation(async () => serverKeys.map(readRow));
    let finishUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => { finishUpload = resolve; });
    apiMocks.readItemsMarkRead.mockImplementation(async (_companyId: string, keys: string[]) => {
      await uploadGate;
      serverKeys.push(...keys);
      return keys.map(readRow);
    });
    localStorage.setItem(READ_ITEMS_KEY, JSON.stringify(["run:run-old-local", "issue:not-uploaded"]));
    await renderBoth("Hire Agent: New teammate");
    await vi.waitFor(() => expect(apiMocks.readItemsMarkRead).toHaveBeenCalledTimes(1));
    // Upload still in flight: the local mark keeps run-old-local read.
    await expectParity(2); // run-open + approval-pending
    await act(async () => finishUpload());
    expect(apiMocks.readItemsMarkRead).toHaveBeenCalledWith("company-1", ["run:run-old-local"]);
    await vi.waitFor(() => expect(isReadItemsMigrated("company-1")).toBe(true));

    // After the upload the server is the only source: a cleared browser no longer re-lights it.
    expect(serverKeys).toEqual(["run:run-old-local"]);
    localStorage.removeItem(READ_ITEMS_KEY);
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["inbox-read-items", "company-1"] });
    });
    await expectParity(2);
    expect(apiMocks.readItemsMarkRead).toHaveBeenCalledTimes(1);
  });

  it("does not re-upload after migration and drops an unread server mark from both (PEN-664)", async () => {
    markReadItemsMigrated("company-1");
    localStorage.setItem(READ_ITEMS_KEY, JSON.stringify(["run:run-a"]));
    apiMocks.heartbeatRunsList.mockResolvedValue([
      createFailedRun({ id: "run-a", agentId: "agent-1" }),
      createFailedRun({ id: "run-b", agentId: "agent-2" }),
    ]);
    apiMocks.approvalsList.mockResolvedValue([createApproval({ id: "approval-pending" })]);
    apiMocks.readItemsList.mockResolvedValue([readRow("run:run-b")]);
    await renderBoth("Hire Agent: New teammate");
    // Stale local mark for run-a is ignored once migrated; run-b is read on the server.
    await expectParity(2); // run-a + approval-pending
    expect(apiMocks.readItemsMarkRead).not.toHaveBeenCalled();
  });

  it("counts only failed runs and approvals that still show an unread dot", async () => {
    const resolvedIssue = createIssue({
      id: "resolved-issue", identifier: "PEN-8", title: "Interrupted then recovered",
      interruption: { intentId: "i", responsibility: "system", state: "resolved", nextRetryAt: null,
        canRetry: false, userAction: null, sourceRunIds: ["run-resolved"], observedRunId: "run-resolved" },
    });
    apiMocks.issuesList.mockResolvedValue([resolvedIssue]);
    apiMocks.heartbeatRunsList.mockResolvedValue([
      createFailedRun({ id: "run-open", agentId: "agent-1" }),
      createFailedRun({ id: "run-resolved", agentId: "agent-2", issueId: resolvedIssue.id }),
      createFailedRun({ id: "run-marked-read", agentId: "agent-3" }),
    ]);
    apiMocks.approvalsList.mockResolvedValue([
      createApproval({ id: "approval-pending" }),
      createApproval({ id: "approval-revision", status: "revision_requested", payload: { name: "Second teammate" } }),
    ]);
    localStorage.setItem(READ_ITEMS_KEY, JSON.stringify(["run:run-marked-read"]));
    await renderBoth("Hire Agent: New teammate");
    await expectParity(2); // run-open + approval-pending
  });

  it("PEN-662 ⑥: shows and counts a folded scan that has a card waiting on me", async () => {
    const scan = createIssue({
      id: "scan-card", identifier: "PEN-9", title: "Scan asking me something", status: "done",
      labels: [SCAN_LABEL], isUnreadForMe: true, hasPendingRequestForMe: true,
    });
    apiMocks.issuesList.mockResolvedValue([scan]);
    await renderBoth(scan.title);
    await expectParity(1);
  });

  it("PEN-662 ⑥: keeps a task with a card for me past the 100-row cap", async () => {
    const recent = Array.from({ length: RECENT_ISSUES_LIMIT }, (_, index) => createIssue({
      id: `recent-${index}`, identifier: `PEN-${1000 + index}`, title: `Recent read ${index}`,
      lastActivityAt: new Date(Date.UTC(2026, 2, 12, 0, index)),
    }));
    const old = createIssue({
      id: "old-card", identifier: "PEN-10", title: "Old task with a card", isUnreadForMe: true,
      hasPendingRequestForMe: true, lastActivityAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    apiMocks.issuesList.mockResolvedValue([...recent, old]);
    await renderBoth(old.title);
    await expectParity(1);
  });

  it("PEN-662: a failed run is not cleared by the same agent working on another task", async () => {
    apiMocks.heartbeatRunsList.mockResolvedValue([
      createFailedRun({ id: "run-failed-a", agentId: "agent-1", issueId: "issue-a" }),
      createFailedRun({
        id: "run-ok-b", agentId: "agent-1", issueId: "issue-b", status: "succeeded", error: null,
        createdAt: new Date("2026-03-11T00:05:00.000Z"),
      }),
    ]);
    apiMocks.issuesList.mockResolvedValue([createIssue({ id: "anchor", identifier: "PEN-11", title: "Anchor task" })]);
    await renderBoth("Anchor task");
    await expectParity(1);
  });
});
