import { parseIssuePathIdFromPath } from "./issue-reference";

export const ISSUE_DETAIL_NAVIGATE_MARK = "issue-detail:navigate";
export const ISSUE_DETAIL_HEADER_PAINT_MARK = "issue-detail:header-paint";
export const ISSUE_DETAIL_CONTENT_PAINT_MARK = "issue-detail:content-paint";
export const ISSUE_DETAIL_HEADER_MEASURE = "issue-detail:navigate→header-paint";
export const ISSUE_DETAIL_CONTENT_MEASURE = "issue-detail:navigate→content-paint";
export const UI_TIMING_ENDPOINT = "/api/telemetry/ui-timing";

// A click older than this did not start the issue detail that is mounting now.
const NAVIGATE_START_MAX_AGE_MS = 15_000;
// A navigate() right after a captured click is the same navigation; keep the click time.
const NAVIGATE_START_DEDUPE_MS = 1_000;
const ISSUE_IDENTIFIER_RE = /^[A-Z][A-Z0-9]*-\d+$/;

let issueDetailNavigationGeneration = 0;
const readinessGates = ["issue", "comments", "interactions", "attachments", "work-products", "activity", "linked-runs", "runtime", "plan", "transcripts", "history"] as const;
type ReadinessGate = typeof readinessGates[number];
const readinessState = new Map<ReadinessGate, boolean>();

declare global {
  interface Window {
    __PAPERCLIP_ISSUE_DETAIL_NAVIGATE_START__?: number;
    __PAPERCLIP_ISSUE_DETAIL_NAVIGATE_TARGET__?: string;
    __PAPERCLIP_ISSUE_DETAIL_PROFILE__?: boolean;
  }
}

export type IssueDetailStartSource = "click" | "navigate" | "document" | "mount";
export type IssueDetailReportReason = "complete" | "navigated" | "left" | "pagehide";

export type IssueDetailTimingReport = {
  v: 1;
  kind: "issue-detail";
  issueRef: string;
  issueId: string | null;
  identifier: string | null;
  startSource: IssueDetailStartSource;
  cold: boolean;
  hidden: boolean;
  reason: IssueDetailReportReason;
  headerMs: number | null;
  contentMs: number | null;
  runCount: number | null;
  commentCount: number | null;
  ttfbMs: number | null;
  lcpMs: number | null;
  inpMs: number | null;
};

type PendingReport = Omit<IssueDetailTimingReport, "reason"> & { generation: number };

let pendingReport: PendingReport | null = null;
// Set between an unmount and the next mount of the same commit. A remount of the
// same issue (StrictMode, or the canonical UUID → identifier redirect, which keeps
// the component and its paint effects) adopts it and keeps measuring from the
// original start; otherwise it is sent once the commit settles.
let handedOffReport: PendingReport | null = null;
let issueDetailNavigationSeen = false;
let latestLcpMs: number | null = null;
let longestInteractionMs = 0;

function supportsPerformanceMarks(): boolean {
  return typeof window !== "undefined" && typeof performance !== "undefined" && typeof performance.mark === "function";
}

function normalizeIssueRef(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.toUpperCase() : null;
}

function roundMs(value: number): number {
  return Math.round(value * 10) / 10;
}

function documentNavigationEntry(): PerformanceNavigationTiming | undefined {
  if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") return undefined;
  return performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
}

function documentLoadedOnIssueDetail(): boolean {
  const entryUrl = documentNavigationEntry()?.name;
  if (!entryUrl) return false;
  try {
    return parseIssuePathIdFromPath(new URL(entryUrl).pathname) !== null;
  } catch {
    return false;
  }
}

/**
 * Record when the user asked for an issue detail page. Called from link clicks
 * (captured globally) and programmatic navigate(); consumed by the next
 * `beginIssueDetailNavigation` so the measures include routing and chunk loading.
 */
export function markIssueDetailNavigationStart(
  targetPath: string,
  source: "click" | "navigate",
  startTime?: number,
): void {
  if (typeof window === "undefined" || typeof performance === "undefined") return;
  const target = parseIssuePathIdFromPath(targetPath);
  if (!target) return;
  const now = performance.now();
  const existing = window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_START__;
  if (
    source === "navigate" &&
    typeof existing === "number" &&
    now - existing < NAVIGATE_START_DEDUPE_MS &&
    window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_TARGET__ === `click:${normalizeIssueRef(target)}`
  ) {
    return;
  }
  window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_START__ =
    typeof startTime === "number" && startTime > 0 && startTime <= now ? startTime : now;
  window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_TARGET__ = `${source}:${normalizeIssueRef(target)}`;
}

function handleDocumentClick(event: MouseEvent): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
  if (!anchor || anchor.hasAttribute("download")) return;
  const target = anchor.getAttribute("target");
  if (target && target !== "_self") return;
  let url: URL;
  try {
    url = new URL(anchor.href, window.location.href);
  } catch {
    return;
  }
  if (url.origin !== window.location.origin || url.pathname === window.location.pathname) return;
  markIssueDetailNavigationStart(url.pathname, "click", event.timeStamp);
}

function takeNavigationStart(issueRef: string | null): { startTime: number; source: IssueDetailStartSource } | null {
  const start = window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_START__;
  const target = window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_TARGET__;
  delete window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_START__;
  delete window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_TARGET__;
  if (typeof start !== "number" || performance.now() - start > NAVIGATE_START_MAX_AGE_MS) return null;
  if (!target) return { startTime: start, source: "click" };
  const separator = target.indexOf(":");
  const source = target.slice(0, separator) === "navigate" ? "navigate" : "click";
  const targetRef = target.slice(separator + 1);
  // The route may still carry a UUID; only reject a start that names another issue.
  if (issueRef && targetRef && targetRef !== issueRef && ISSUE_IDENTIFIER_RE.test(issueRef)) return null;
  return { startTime: start, source };
}

function sendReport(report: IssueDetailTimingReport): void {
  if (import.meta.env.DEV) console.info("[issue-detail:timing]", report);
  if (typeof navigator === "undefined" || typeof navigator.sendBeacon !== "function") return;
  try {
    // text/plain keeps the beacon a simple request (no preflight).
    navigator.sendBeacon(UI_TIMING_ENDPOINT, new Blob([JSON.stringify(report)], { type: "text/plain" }));
  } catch {
    // Telemetry must never break the page.
  }
}

function sendPendingReport(pending: PendingReport | null, reason: IssueDetailReportReason): IssueDetailTimingReport | null {
  if (!pending || (pending.headerMs === null && pending.contentMs === null)) return null;
  const { generation: _generation, ...fields } = pending;
  const report: IssueDetailTimingReport = {
    ...fields,
    reason,
    lcpMs: fields.cold && latestLcpMs !== null ? roundMs(latestLcpMs) : null,
    inpMs: longestInteractionMs > 0 ? roundMs(longestInteractionMs) : null,
  };
  sendReport(report);
  return report;
}

/** Send whatever the current navigation has measured. Reports with no paint are dropped. */
export function flushIssueDetailTiming(reason: IssueDetailReportReason): IssueDetailTimingReport | null {
  const pending = pendingReport;
  pendingReport = null;
  return sendPendingReport(pending, reason);
}

function isSameIssue(report: PendingReport, issueRef: string): boolean {
  return (
    report.issueRef === issueRef ||
    normalizeIssueRef(report.identifier) === issueRef ||
    normalizeIssueRef(report.issueId) === issueRef
  );
}

export function beginIssueDetailNavigation(routeIssueRef?: string | null): void {
  const issueRef = normalizeIssueRef(routeIssueRef);
  const handedOff = handedOffReport;
  handedOffReport = null;
  if (handedOff && issueRef && isSameIssue(handedOff, issueRef)) {
    // Same issue remounting: keep the start, generation and in-flight paint measures.
    handedOff.issueRef = issueRef;
    pendingReport = handedOff;
    return;
  }
  issueDetailNavigationGeneration += 1;
  if (!supportsPerformanceMarks()) return;
  sendPendingReport(handedOff, "navigated");
  flushIssueDetailTiming("navigated");

  performance.clearMarks(ISSUE_DETAIL_NAVIGATE_MARK);
  performance.clearMarks(ISSUE_DETAIL_HEADER_PAINT_MARK);
  performance.clearMarks(ISSUE_DETAIL_CONTENT_PAINT_MARK);
  performance.clearMeasures(ISSUE_DETAIL_HEADER_MEASURE);
  performance.clearMeasures(ISSUE_DETAIL_CONTENT_MEASURE);
  for (const gate of readinessState.keys()) performance.clearMarks(`issue-detail:gate:${gate}`);
  readinessState.clear();

  const captured = takeNavigationStart(issueRef);
  // A full page load straight onto an issue starts at navigation timing 0.
  const cold = !captured && !issueDetailNavigationSeen && documentLoadedOnIssueDetail();
  const start = captured ?? (cold ? { startTime: 0, source: "document" as const } : { startTime: performance.now(), source: "mount" as const });
  issueDetailNavigationSeen = true;
  longestInteractionMs = 0;

  performance.mark(ISSUE_DETAIL_NAVIGATE_MARK, { startTime: start.startTime });

  if (!issueRef) return;
  const navigation = cold ? documentNavigationEntry() : undefined;
  pendingReport = {
    v: 1,
    kind: "issue-detail",
    generation: issueDetailNavigationGeneration,
    issueRef,
    issueId: null,
    identifier: null,
    startSource: start.source,
    cold,
    hidden: typeof document !== "undefined" && document.visibilityState === "hidden",
    headerMs: null,
    contentMs: null,
    runCount: null,
    commentCount: null,
    ttfbMs: navigation && navigation.responseStart > 0 ? roundMs(navigation.responseStart - navigation.requestStart) : null,
    lcpMs: null,
    inpMs: null,
  };
}

/** Leaving the issue page (unmount) closes the measurement window. */
export function endIssueDetailNavigation(): void {
  const pending = pendingReport;
  pendingReport = null;
  if (!pending) {
    issueDetailNavigationGeneration += 1;
    return;
  }
  // The next mount runs in this same commit; if it is not this issue again, the
  // user left, so close the window (dropping late paints) and send what we have.
  handedOffReport = pending;
  void Promise.resolve().then(() => {
    if (handedOffReport !== pending) return;
    handedOffReport = null;
    issueDetailNavigationGeneration += 1;
    sendPendingReport(pending, "left");
  });
}

export function annotateIssueDetailNavigation(fields: {
  issueId?: string | null;
  identifier?: string | null;
  runCount?: number | null;
  commentCount?: number | null;
}): void {
  if (!pendingReport || pendingReport.generation !== issueDetailNavigationGeneration) return;
  for (const key of ["issueId", "identifier", "runCount", "commentCount"] as const) {
    const value = fields[key];
    if (value !== undefined && value !== null) (pendingReport as Record<typeof key, unknown>)[key] = value;
  }
}

export function recordIssueDetailReadiness(gates: Partial<Record<ReadinessGate, boolean>>): void {
  if (!supportsPerformanceMarks() || !window.__PAPERCLIP_ISSUE_DETAIL_PROFILE__) return;
  for (const gate of readinessGates) {
    const ready = gates[gate];
    if (ready === undefined || readinessState.get(gate) === ready) continue;
    readinessState.set(gate, ready);
    performance.mark(`issue-detail:gate:${gate}`, { detail: { ready } });
  }
}

function recordMeasuredDuration(
  measureName: typeof ISSUE_DETAIL_HEADER_MEASURE | typeof ISSUE_DETAIL_CONTENT_MEASURE,
  generation: number,
  durationMs: number,
): void {
  const pending = pendingReport;
  if (!pending || pending.generation !== generation) return;
  const field = measureName === ISSUE_DETAIL_HEADER_MEASURE ? "headerMs" : "contentMs";
  if (pending[field] !== null) return;
  pending[field] = roundMs(durationMs);
  if (pending.headerMs !== null && pending.contentMs !== null) flushIssueDetailTiming("complete");
}

export function scheduleIssueDetailPaintMeasure(
  markName: typeof ISSUE_DETAIL_HEADER_PAINT_MARK | typeof ISSUE_DETAIL_CONTENT_PAINT_MARK,
  measureName: typeof ISSUE_DETAIL_HEADER_MEASURE | typeof ISSUE_DETAIL_CONTENT_MEASURE,
  context?: { runCount?: number | null; commentCount?: number | null },
): void {
  if (!supportsPerformanceMarks() || performance.getEntriesByName(measureName).length > 0) return;

  const navigationGeneration = issueDetailNavigationGeneration;
  requestAnimationFrame(() => {
    if (navigationGeneration !== issueDetailNavigationGeneration) return;
    requestAnimationFrame(() => {
      if (navigationGeneration !== issueDetailNavigationGeneration) return;
      if (performance.getEntriesByName(measureName).length > 0) return;
      if (performance.getEntriesByName(ISSUE_DETAIL_NAVIGATE_MARK).length === 0) {
        performance.mark(ISSUE_DETAIL_NAVIGATE_MARK);
      }
      const start = performance.getEntriesByName(ISSUE_DETAIL_NAVIGATE_MARK).at(-1)?.startTime ?? 0;
      const paint = performance.mark(markName);
      const measure = performance.measure(measureName, ISSUE_DETAIL_NAVIGATE_MARK, markName);
      if (context) annotateIssueDetailNavigation(context);
      // The perf-measure reaper clears measures every few seconds, so keep the duration now.
      recordMeasuredDuration(
        measureName,
        navigationGeneration,
        measure?.duration ?? (paint?.startTime ?? performance.now()) - start,
      );
    });
  });
}

let installed = false;

/**
 * Install once at boot: capture issue-link clicks as navigation starts, observe
 * LCP / INP for the report, and flush the in-flight report when the tab hides.
 */
export function installIssueDetailTiming(): void {
  if (installed || typeof window === "undefined" || typeof document === "undefined") return;
  installed = true;
  document.addEventListener("click", handleDocumentClick, { capture: true });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") return;
    if (pendingReport) pendingReport.hidden = true;
    flushIssueDetailTiming("pagehide");
  });
  window.addEventListener("pagehide", () => flushIssueDetailTiming("pagehide"));

  if (typeof PerformanceObserver === "undefined") return;
  try {
    new PerformanceObserver((list) => {
      const latest = list.getEntries().at(-1);
      if (latest) latestLcpMs = latest.startTime;
    }).observe({ type: "largest-contentful-paint", buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const interactionEntry = entry as PerformanceEventTiming & { interactionId?: number };
        if (!interactionEntry.interactionId) continue;
        longestInteractionMs = Math.max(longestInteractionMs, interactionEntry.duration);
      }
    }).observe({ type: "event", buffered: true, durationThreshold: 40 } as PerformanceObserverInit);
  } catch {}
}

/** Test-only: reset module state between cases. */
export function resetIssueDetailTimingForTests(): void {
  pendingReport = null;
  handedOffReport = null;
  issueDetailNavigationSeen = false;
  latestLcpMs = null;
  longestInteractionMs = 0;
  issueDetailNavigationGeneration += 1;
}
