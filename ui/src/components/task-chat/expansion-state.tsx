import { createContext, useCallback, useContext, useState, type Dispatch, type SetStateAction } from "react";

// A phase can move from the live tail into persisted history. Its expansion
// belongs to the logical phase, not whichever component currently hosts it.
export const TaskChatExpansionState = createContext<Map<string, boolean> | null>(null);

/**
 * `rememberInitial` also records the starting state, so a remount (e.g. Back to
 * this thread) reproduces it even when `initial` would now differ.
 */
export function useTaskChatExpansion(
  id: string,
  initial: boolean,
  rememberInitial = false,
): [boolean, Dispatch<SetStateAction<boolean>>] {
  const memory = useContext(TaskChatExpansionState);
  const [open, setOpen] = useState(() => {
    const saved = memory?.get(id);
    if (saved !== undefined) return saved;
    if (rememberInitial) memory?.set(id, initial);
    return initial;
  });
  const update = useCallback<Dispatch<SetStateAction<boolean>>>((value) => {
    setOpen((previous) => {
      const next = typeof value === "function" ? value(previous) : value;
      memory?.set(id, next);
      return next;
    });
  }, [id, memory]);
  return [open, update];
}

/**
 * Flips to true once the thread's initial history has been revealed. Replies
 * that mount afterwards arrived live (streamed, or swapped in from the live
 * tail), so they open expanded instead of folding under the reader.
 */
export const TaskChatHistorySettled = createContext<{ current: boolean } | null>(null);
