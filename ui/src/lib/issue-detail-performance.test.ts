// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ISSUE_DETAIL_CONTENT_MEASURE,
  ISSUE_DETAIL_CONTENT_PAINT_MARK,
  ISSUE_DETAIL_HEADER_MEASURE,
  ISSUE_DETAIL_HEADER_PAINT_MARK,
  ISSUE_DETAIL_NAVIGATE_MARK,
  UI_TIMING_ENDPOINT,
  annotateIssueDetailNavigation,
  beginIssueDetailNavigation,
  endIssueDetailNavigation,
  installIssueDetailTiming,
  markIssueDetailNavigationStart,
  resetIssueDetailTimingForTests,
  scheduleIssueDetailPaintMeasure,
  type IssueDetailTimingReport,
} from "./issue-detail-performance";

let now = 0;
let navigationEntry: Partial<PerformanceNavigationTiming> | undefined;
const marks = new Map<string, number>();
const sendBeacon = vi.fn((_url: string, _body: Blob) => true);

async function sentReports(): Promise<IssueDetailTimingReport[]> {
  return Promise.all(sendBeacon.mock.calls.map(async ([, body]) => JSON.parse(await body.text())));
}

async function paint(markName: string, measureName: string, at: number, context?: { runCount?: number; commentCount?: number }) {
  now = at;
  scheduleIssueDetailPaintMeasure(markName as never, measureName as never, context);
  await vi.runAllTimersAsync();
}

beforeEach(() => {
  vi.useFakeTimers();
  now = 0;
  navigationEntry = undefined;
  marks.clear();
  sendBeacon.mockClear();
  resetIssueDetailTimingForTests();
  delete window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_START__;
  delete window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_TARGET__;
  window.history.replaceState(null, "", "/PEN/issues/PEN-1");
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(now), 0));
  vi.stubGlobal("navigator", { sendBeacon });
  vi.stubGlobal("performance", {
    now: () => now,
    mark: (name: string, options?: { startTime?: number }) => {
      const startTime = options?.startTime ?? now;
      marks.set(name, startTime);
      return { name, startTime };
    },
    measure: (name: string, start: string, end: string) => ({
      name,
      duration: (marks.get(end) ?? 0) - (marks.get(start) ?? 0),
    }),
    getEntriesByName: (name: string) => (marks.has(name) ? [{ name, startTime: marks.get(name) }] : []),
    getEntriesByType: (type: string) => (type === "navigation" && navigationEntry ? [navigationEntry] : []),
    clearMarks: (name: string) => marks.delete(name),
    clearMeasures: () => undefined,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("issue detail click → render timing", () => {
  it("measures from the captured click and beacons both paints with counts", async () => {
    now = 1000;
    markIssueDetailNavigationStart("/PEN/issues/PEN-1567", "click", 990);
    now = 1150;
    beginIssueDetailNavigation("pen-1567");
    expect(marks.get(ISSUE_DETAIL_NAVIGATE_MARK)).toBe(990);

    annotateIssueDetailNavigation({ issueId: "uuid-1567", identifier: "PEN-1567" });
    await paint(ISSUE_DETAIL_HEADER_PAINT_MARK, ISSUE_DETAIL_HEADER_MEASURE, 1300);
    expect(sendBeacon).not.toHaveBeenCalled();
    await paint(ISSUE_DETAIL_CONTENT_PAINT_MARK, ISSUE_DETAIL_CONTENT_MEASURE, 2100, { runCount: 6, commentCount: 24 });

    expect(sendBeacon).toHaveBeenCalledTimes(1);
    expect(sendBeacon.mock.calls[0]![0]).toBe(UI_TIMING_ENDPOINT);
    expect(sendBeacon.mock.calls[0]![1].type).toBe("text/plain");
    const [report] = await sentReports();
    expect(report).toMatchObject({
      kind: "issue-detail",
      issueRef: "PEN-1567",
      issueId: "uuid-1567",
      identifier: "PEN-1567",
      startSource: "click",
      cold: false,
      reason: "complete",
      headerMs: 310,
      contentMs: 1110,
      runCount: 6,
      commentCount: 24,
    });
  });

  it("starts a full page load on an issue at navigation timing 0", async () => {
    navigationEntry = { name: "http://localhost/PEN/issues/PEN-1567", requestStart: 20, responseStart: 65 };
    now = 900;
    beginIssueDetailNavigation("PEN-1567");
    expect(marks.get(ISSUE_DETAIL_NAVIGATE_MARK)).toBe(0);
    await paint(ISSUE_DETAIL_HEADER_PAINT_MARK, ISSUE_DETAIL_HEADER_MEASURE, 1200);
    await paint(ISSUE_DETAIL_CONTENT_PAINT_MARK, ISSUE_DETAIL_CONTENT_MEASURE, 2500);
    const [report] = await sentReports();
    expect(report).toMatchObject({ startSource: "document", cold: true, headerMs: 1200, contentMs: 2500, ttfbMs: 45 });

    // Later SPA mounts without a click are not cold.
    now = 5000;
    beginIssueDetailNavigation("PEN-2");
    expect(marks.get(ISSUE_DETAIL_NAVIGATE_MARK)).toBe(5000);
  });

  it("ignores a click that named a different issue or went stale", () => {
    now = 1000;
    markIssueDetailNavigationStart("/PEN/issues/PEN-9", "click", 1000);
    now = 1200;
    beginIssueDetailNavigation("PEN-1567");
    expect(marks.get(ISSUE_DETAIL_NAVIGATE_MARK)).toBe(1200);

    markIssueDetailNavigationStart("/PEN/issues/PEN-1567", "click", 1200);
    now = 60_000;
    beginIssueDetailNavigation("PEN-1567");
    expect(marks.get(ISSUE_DETAIL_NAVIGATE_MARK)).toBe(60_000);
  });

  it("keeps the click time when navigate() follows the same click", () => {
    now = 500;
    markIssueDetailNavigationStart("/PEN/issues/PEN-3", "click", 480);
    now = 520;
    markIssueDetailNavigationStart("/PEN/issues/PEN-3", "navigate");
    expect(window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_START__).toBe(480);
    markIssueDetailNavigationStart("/PEN/projects/x", "navigate");
    expect(window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_START__).toBe(480);
  });

  it("hands the start to the next mount when the first one unmounts before painting", async () => {
    now = 100;
    markIssueDetailNavigationStart("/PEN/issues/PEN-4", "click", 100);
    now = 120;
    beginIssueDetailNavigation("PEN-4");
    endIssueDetailNavigation();
    expect(sendBeacon).not.toHaveBeenCalled();
    now = 130;
    beginIssueDetailNavigation("PEN-4");
    expect(marks.get(ISSUE_DETAIL_NAVIGATE_MARK)).toBe(100);
  });

  it("keeps the click start through the canonical UUID → identifier redirect", async () => {
    now = 1000;
    markIssueDetailNavigationStart("/PEN/issues/0f8c1d2e-uuid", "click", 990);
    beginIssueDetailNavigation("0f8c1d2e-uuid");
    // Issue loads: the header effect annotates and schedules its paint, then the
    // canonicalize effect redirects (replace: true, so no new start is recorded).
    now = 1600;
    annotateIssueDetailNavigation({ issueId: "0f8c1d2e-uuid", identifier: "PEN-9" });
    scheduleIssueDetailPaintMeasure(ISSUE_DETAIL_HEADER_PAINT_MARK, ISSUE_DETAIL_HEADER_MEASURE);
    endIssueDetailNavigation();
    beginIssueDetailNavigation("PEN-9");
    // The same component keeps its paint effects (issue.id is unchanged), so the
    // header paint scheduled before the redirect must still count.
    now = 1650;
    await vi.runAllTimersAsync();
    await paint(ISSUE_DETAIL_CONTENT_PAINT_MARK, ISSUE_DETAIL_CONTENT_MEASURE, 1800);

    const reports = await sentReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      issueRef: "PEN-9",
      identifier: "PEN-9",
      startSource: "click",
      cold: false,
      reason: "complete",
      headerMs: 660,
      contentMs: 810,
    });
  });

  it("keeps a cold page load cold through the canonical redirect", async () => {
    navigationEntry = { name: "http://localhost/issues/0f8c1d2e-uuid", requestStart: 10, responseStart: 40 };
    now = 900;
    beginIssueDetailNavigation("0f8c1d2e-uuid");
    now = 1600;
    annotateIssueDetailNavigation({ issueId: "0f8c1d2e-uuid", identifier: "PEN-9" });
    // Even if something records a start for the redirect target, the remount keeps the load start.
    markIssueDetailNavigationStart("/PEN/issues/PEN-9", "navigate");
    endIssueDetailNavigation();
    beginIssueDetailNavigation("PEN-9");
    await paint(ISSUE_DETAIL_HEADER_PAINT_MARK, ISSUE_DETAIL_HEADER_MEASURE, 1700);
    await paint(ISSUE_DETAIL_CONTENT_PAINT_MARK, ISSUE_DETAIL_CONTENT_MEASURE, 1800);

    const [report] = await sentReports();
    expect(report).toMatchObject({ startSource: "document", cold: true, headerMs: 1700, contentMs: 1800, ttfbMs: 30 });
  });

  it("sends the unfinished report and starts fresh when the next mount is another issue", async () => {
    now = 100;
    markIssueDetailNavigationStart("/PEN/issues/PEN-6", "click", 100);
    beginIssueDetailNavigation("PEN-6");
    await paint(ISSUE_DETAIL_HEADER_PAINT_MARK, ISSUE_DETAIL_HEADER_MEASURE, 300);
    now = 500;
    markIssueDetailNavigationStart("/PEN/issues/PEN-7", "click", 500);
    endIssueDetailNavigation();
    beginIssueDetailNavigation("PEN-7");
    expect(marks.get(ISSUE_DETAIL_NAVIGATE_MARK)).toBe(500);
    await Promise.resolve();
    const reports = await sentReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ issueRef: "PEN-6", reason: "navigated", headerMs: 200, contentMs: null });
  });

  it("flushes a partial report when the user leaves before the conversation paints", async () => {
    now = 100;
    markIssueDetailNavigationStart("/PEN/issues/PEN-5", "click", 100);
    beginIssueDetailNavigation("PEN-5");
    await paint(ISSUE_DETAIL_HEADER_PAINT_MARK, ISSUE_DETAIL_HEADER_MEASURE, 400);
    endIssueDetailNavigation();
    await Promise.resolve();
    const [report] = await sentReports();
    expect(report).toMatchObject({ reason: "left", headerMs: 300, contentMs: null });
  });

  it("captures plain left-clicks on issue links only", () => {
    installIssueDetailTiming();
    const link = document.createElement("a");
    link.href = "/PEN/issues/PEN-77";
    document.body.appendChild(link);
    const label = document.createElement("span");
    link.appendChild(label);

    label.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true }));
    expect(window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_TARGET__).toBeUndefined();

    label.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_TARGET__).toBe("click:PEN-77");

    delete window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_TARGET__;
    link.href = "/PEN/projects/p1";
    label.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(window.__PAPERCLIP_ISSUE_DETAIL_NAVIGATE_TARGET__).toBeUndefined();
    link.remove();
  });
});
