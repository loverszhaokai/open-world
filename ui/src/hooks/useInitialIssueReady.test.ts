// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { signalThreadVisible, waitForInitialIssue } from "./useInitialIssueReady";

afterEach(() => { vi.useRealTimers(); });

it("releases background work once when the thread is visible", () => {
  vi.useFakeTimers();
  const ready = vi.fn();
  waitForInitialIssue(window, ready);
  expect(ready).not.toHaveBeenCalled();
  signalThreadVisible();
  expect(ready).toHaveBeenCalledTimes(1);
  signalThreadVisible();
  vi.advanceTimersByTime(4000);
  expect(ready).toHaveBeenCalledTimes(1);
});

it("releases a stalled route and cleans up on unmount", () => {
  vi.useFakeTimers();
  const ready = vi.fn();
  waitForInitialIssue(window, ready)();
  waitForInitialIssue(window, ready);
  vi.advanceTimersByTime(3000);
  expect(ready).toHaveBeenCalledTimes(1);
});
