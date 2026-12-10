import { type ThreadScrollAnchor, hasThreadScrollAnchor, threadScrollAnchorDelta } from "./scroll-anchor";
import { createContext, useContext, useRef } from "react";

export const TaskChatScrollNavigation = createContext<{ key: string; restore: boolean; hash: string } | null>(null);
export const TaskChatScrollReady = createContext(true);

/** Document navigation opens a pane without starting a new thread reading. */
export function taskChatScrollEntry(location: { key: string; hash: string; pathname: string; state: unknown }): { key: string; hash: string; pathname: string } {
  const saved = location.state && typeof location.state === "object" && "taskDocumentScrollEntry" in location.state
    ? location.state.taskDocumentScrollEntry : null;
  if (saved && typeof saved === "object" && "key" in saved && "hash" in saved && "pathname" in saved && saved.pathname === location.pathname && typeof saved.key === "string" && typeof saved.hash === "string") {
    return { key: saved.key, hash: saved.hash, pathname: location.pathname };
  }
  return { key: location.key, hash: location.hash, pathname: location.pathname };
}

// Scoped to browser-history entries, not issues: opening the same task from a
// new Inbox click starts at latest, while Back restores the previous reading.
const positions = new Map<string, { top: number; anchor: ThreadScrollAnchor | null }>();
// Which rows were expanded (folded replies, tool groups) in each entry. A saved
// anchor only lands on the same reading spot if rows above it, and the anchor
// row itself, come back with the heights the reader left.
const expansions = new Map<string, Map<string, boolean>>();

function remember<T>(store: Map<string, T>, key: string, value: T) {
  store.delete(key);
  store.set(key, value);
  if (store.size > 100) store.delete(store.keys().next().value!);
}

// Native hash links can reuse React Router's history key. Keep those entries
// separate so their POP event does not restore the previous hash's position.
function entryKey(navigation: { key: string; hash: string } | null): string | null {
  return navigation ? JSON.stringify([navigation.key, navigation.hash]) : null;
}

/**
 * The thread's expansion memory, scoped to the browser-history entry: Back
 * restores the expansions the reader left; a new entry within the same mount
 * carries the current ones over, so its own Back sees the same layout.
 */
export function useTaskChatEntryExpansion(): Map<string, boolean> {
  const navigation = useContext(TaskChatScrollNavigation);
  const key = entryKey(navigation);
  const current = useRef<{ key: string | null; memory: Map<string, boolean> } | null>(null);
  if (!current.current || current.current.key !== key) {
    const saved = key && navigation?.restore ? expansions.get(key) : undefined;
    const memory = saved ?? new Map(current.current?.memory);
    if (key) remember(expansions, key, memory);
    current.current = { key, memory };
  }
  return current.current.memory;
}

export function useTaskChatScrollNavigation() {
  const navigation = useContext(TaskChatScrollNavigation);
  const ready = useContext(TaskChatScrollReady);
  const positionKey = entryKey(navigation);
  return {
    key: navigation?.key,
    hash: navigation?.hash,
    ready,
    initialPosition(root: Element, viewportTop: number, scrollTop: number): number | null {
      if (!navigation) return null;
      if (navigation.restore && positionKey && positions.has(positionKey)) {
        const saved = positions.get(positionKey)!;
        if (hasThreadScrollAnchor(root, saved.anchor)) {
          return scrollTop + threadScrollAnchorDelta(root, saved.anchor, viewportTop);
        }
        return saved.top;
      }
      if (navigation.hash) {
        let id: string;
        try { id = decodeURIComponent(navigation.hash.slice(1)); } catch { return null; }
        const target = document.getElementById(id);
        if (target && root.contains(target)) return scrollTop + target.getBoundingClientRect().top - viewportTop;
      }
      return null;
    },
    /**
     * The anchor Back restores to, when present in `root`. Scroll owners keep
     * it as their reading anchor: re-reading one right after restoring would
     * sample a layout that may still change (rows measuring, folding).
     */
    savedAnchor(root: Element): ThreadScrollAnchor | null {
      if (!navigation?.restore || !positionKey) return null;
      const anchor = positions.get(positionKey)?.anchor ?? null;
      return hasThreadScrollAnchor(root, anchor) ? anchor : null;
    },
    remember(top: number, anchor: ThreadScrollAnchor | null) {
      if (!positionKey || !ready) return;
      positions.set(positionKey, { top, anchor });
      if (positions.size > 100) positions.delete(positions.keys().next().value!);
    },
  };
}
