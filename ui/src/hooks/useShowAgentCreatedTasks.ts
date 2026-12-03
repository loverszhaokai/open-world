import { useCallback, useSyncExternalStore } from "react";
import { taskCollectionPreferencesStorageKey, TASK_COLLECTION_PREFERENCES_CHANGED, TASK_COLLECTION_PREFERENCES_VERSION } from "../lib/task-collection-preferences";

/**
 * The persisted "show agent-created tasks" choice for a collection, or
 * `defaultValue` when the user has never made one (PEN-793: project pages
 * default to showing them, the Tasks page does not).
 */
export function readShowAgentCreatedTasks(companyId: string | null, collectionKey: string, defaultValue = false): boolean {
  try {
    const key = taskCollectionPreferencesStorageKey({ companyId: companyId ?? "__unscoped__", collectionKey });
    const current = localStorage.getItem(key);
    const legacy = localStorage.getItem(companyId ? `${collectionKey}:${companyId}` : collectionKey);
    const envelope = current ? JSON.parse(current) : null;
    const valid = envelope?.version === TASK_COLLECTION_PREFERENCES_VERSION
      && envelope.companyId === (companyId ?? "__unscoped__") && envelope.collectionKey === collectionKey;
    // A "default"-source envelope only carries the built-in defaults, not a choice.
    const view = valid
      ? envelope.viewStateSource === "default" ? null : envelope.viewState
      : legacy ? JSON.parse(legacy) : null;
    return typeof view?.showAgentCreatedTasks === "boolean" ? view.showAgentCreatedTasks : defaultValue;
  } catch {
    return defaultValue;
  }
}

/** Subscribe the collection's fetching owner to its persisted filter control. */
export function useShowAgentCreatedTasks(companyId: string | null, collectionKey: string, defaultValue = false): boolean {
  const getSnapshot = useCallback(
    () => readShowAgentCreatedTasks(companyId, collectionKey, defaultValue),
    [companyId, collectionKey, defaultValue],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => defaultValue);
}

function subscribe(onChange: () => void) {
  window.addEventListener(TASK_COLLECTION_PREFERENCES_CHANGED, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(TASK_COLLECTION_PREFERENCES_CHANGED, onChange);
    window.removeEventListener("storage", onChange);
  };
}
