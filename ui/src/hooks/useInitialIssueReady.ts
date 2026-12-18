import { useEffect, useState } from "react";
import { parseIssuePathIdFromPath } from "../lib/issue-reference";

const THREAD_VISIBLE = "paperclip:initial-thread-visible";

export function signalThreadVisible() {
  window.dispatchEvent(new Event(THREAD_VISIBLE));
}

// Release on the first visible thread, including a navigation away to another
// issue. The deadline also covers error pages and layouts without a thread.
export function waitForInitialIssue(target: EventTarget, ready: () => void) {
  const timeout = setTimeout(finish, 3000);
  function dispose() {
    clearTimeout(timeout);
    target.removeEventListener(THREAD_VISIBLE, finish);
  }
  function finish() {
    dispose();
    ready();
  }
  target.addEventListener(THREAD_VISIBLE, finish);
  return dispose;
}

export function useInitialIssueReady() {
  const [ready, setReady] = useState(() => {
    if (typeof window === "undefined") return true;
    try {
      return !parseIssuePathIdFromPath(window.location.pathname);
    } catch {
      return true;
    }
  });
  useEffect(() => {
    if (!ready) return waitForInitialIssue(window, () => setReady(true));
  }, [ready]);
  return ready;
}
