import { describe, expect, it } from "vitest";
import {
  DEFAULT_INBOX_ISSUE_COLUMNS,
  normalizeInboxIssueColumns,
  upgradeStoredInboxIssueColumns,
  type InboxIssueColumn,
} from "./inbox";
import {
  TASK_COLLECTION_COLUMNS_REVISION,
  loadTaskCollectionPreferences,
  saveTaskCollectionPreferences,
  taskCollectionPreferencesStorageKey,
} from "./task-collection-preferences";

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
}

type ViewState = { sort: "updated" | "created"; filters: string[] };
type Column = "status" | "id" | "updated";

const defaults: ViewState = { sort: "updated", filters: [] };
const columns: Column[] = ["status", "id", "updated"];
const normalizeViewState = (value: unknown): ViewState => {
  const candidate = value as Partial<ViewState> | null;
  return {
    sort: candidate?.sort === "created" ? "created" : "updated",
    filters: Array.isArray(candidate?.filters)
      ? candidate.filters.filter((entry): entry is string => typeof entry === "string")
      : [],
  };
};
const normalizeColumns = (value: unknown): Column[] => Array.isArray(value)
  ? value.filter((entry): entry is Column => columns.includes(entry as Column))
  : columns;

describe("task collection preferences", () => {
  it("migrates legacy view and column keys into a versioned company scope", () => {
    const storage = new MemoryStorage();
    storage.setItem("legacy:view", JSON.stringify({ sort: "created", filters: ["active"] }));
    storage.setItem("legacy:columns", JSON.stringify(["status", "id"]));

    const loaded = loadTaskCollectionPreferences<ViewState, Column>({
      storage,
      companyId: "company-a",
      collectionKey: "tasks",
      legacyViewStorageKey: "legacy:view",
      legacyColumnsStorageKey: "legacy:columns",
      defaultViewState: defaults,
      defaultColumns: columns,
      normalizeViewState,
      normalizeColumns,
    });

    expect(loaded).toEqual({
      viewState: { sort: "created", filters: ["active"] },
      columns: ["status", "id"],
      migrated: true,
      source: "legacy",
    });
    const current = storage.getItem(taskCollectionPreferencesStorageKey({
      companyId: "company-a",
      collectionKey: "tasks",
    }));
    expect(JSON.parse(current ?? "{}")).toMatchObject({ version: 1, companyId: "company-a", collectionKey: "tasks" });
  });

  it("keeps preferences isolated between companies", () => {
    const storage = new MemoryStorage();
    saveTaskCollectionPreferences<ViewState, Column>(
      { companyId: "company-a", collectionKey: "tasks" },
      { viewState: { sort: "created", filters: [] }, columns: ["id"] },
      storage,
    );

    const companyB = loadTaskCollectionPreferences<ViewState, Column>({
      storage,
      companyId: "company-b",
      collectionKey: "tasks",
      defaultViewState: defaults,
      defaultColumns: columns,
      normalizeViewState,
      normalizeColumns,
    });
    expect(companyB.viewState).toEqual(defaults);
    expect(companyB.columns).toEqual(columns);
  });

  it("dual-writes legacy keys for compatibility", () => {
    const storage = new MemoryStorage();
    saveTaskCollectionPreferences<ViewState, Column>(
      {
        companyId: "company-a",
        collectionKey: "tasks",
        legacyViewStorageKey: "legacy:view",
        legacyColumnsStorageKey: "legacy:columns",
      },
      { viewState: { sort: "created", filters: ["active"] }, columns: ["status"] },
      storage,
    );

    expect(JSON.parse(storage.getItem("legacy:view") ?? "{}")).toEqual({ sort: "created", filters: ["active"] });
    expect(JSON.parse(storage.getItem("legacy:columns") ?? "[]")).toEqual(["status"]);
  });

  it("preserves a collection default when only legacy columns existed", () => {
    const storage = new MemoryStorage();
    storage.setItem("legacy:columns", JSON.stringify(["id"]));
    const options = {
      storage,
      companyId: "company-a",
      collectionKey: "tasks",
      legacyViewStorageKey: "legacy:view",
      legacyColumnsStorageKey: "legacy:columns",
      defaultViewState: defaults,
      defaultColumns: columns,
      normalizeViewState,
      normalizeColumns,
    } as const;

    const migrated = loadTaskCollectionPreferences<ViewState, Column>(options);
    const reloaded = loadTaskCollectionPreferences<ViewState, Column>(options);
    expect(migrated.source).toBe("default");
    expect(reloaded.source).toBe("default");
    expect(reloaded.columns).toEqual(["id"]);
  });
});

// PEN-549: `project` joined the inbox / issues default columns.
describe("inbox issue column defaults upgrade", () => {
  const location = { companyId: "company-a", collectionKey: "issues:list" };
  const inboxOptions = (storage: MemoryStorage) => ({
    storage,
    ...location,
    legacyColumnsStorageKey: "legacy:columns",
    defaultViewState: defaults,
    defaultColumns: DEFAULT_INBOX_ISSUE_COLUMNS,
    normalizeViewState,
    normalizeColumns: (value: unknown) => normalizeInboxIssueColumns(Array.isArray(value) ? value : []),
    upgradeColumns: upgradeStoredInboxIssueColumns,
  });
  const writeEnvelope = (storage: MemoryStorage, columns: InboxIssueColumn[], columnsRevision?: number) => {
    storage.setItem(taskCollectionPreferencesStorageKey(location), JSON.stringify({
      version: 1,
      ...location,
      viewState: { sort: "created", filters: ["active"] },
      viewStateSource: "stored",
      columns,
      ...(columnsRevision === undefined ? {} : { columnsRevision }),
    }));
  };

  it("shows the project column by default for a fresh browser", () => {
    expect(DEFAULT_INBOX_ISSUE_COLUMNS).toContain("project");
    const loaded = loadTaskCollectionPreferences<ViewState, InboxIssueColumn>(inboxOptions(new MemoryStorage()));
    expect(loaded.columns).toEqual(["status", "id", "project", "updated"]);
  });

  it("adds project to columns that were stored as the old default", () => {
    const storage = new MemoryStorage();
    writeEnvelope(storage, ["status", "id", "updated"]);
    const loaded = loadTaskCollectionPreferences<ViewState, InboxIssueColumn>(inboxOptions(storage));
    expect(loaded.columns).toEqual(["status", "id", "project", "updated"]);
    // The rest of the stored preferences are left alone.
    expect(loaded.viewState).toEqual({ sort: "created", filters: ["active"] });
  });

  it("adds project to legacy-key columns that equal the old default", () => {
    const storage = new MemoryStorage();
    storage.setItem("legacy:columns", JSON.stringify(["updated", "id", "status"]));
    const loaded = loadTaskCollectionPreferences<ViewState, InboxIssueColumn>(inboxOptions(storage));
    expect(loaded.columns).toEqual(["status", "id", "project", "updated"]);
  });

  it("keeps a customized column choice stored before the change", () => {
    const storage = new MemoryStorage();
    writeEnvelope(storage, ["status", "assignee", "updated"]);
    expect(loadTaskCollectionPreferences<ViewState, InboxIssueColumn>(inboxOptions(storage)).columns)
      .toEqual(["status", "assignee", "updated"]);

    const legacyOnly = new MemoryStorage();
    legacyOnly.setItem("legacy:columns", JSON.stringify(["id"]));
    expect(loadTaskCollectionPreferences<ViewState, InboxIssueColumn>(inboxOptions(legacyOnly)).columns)
      .toEqual(["id"]);
  });

  it("respects removing project after the change instead of re-adding it", () => {
    const storage = new MemoryStorage();
    saveTaskCollectionPreferences<ViewState, InboxIssueColumn>(
      location,
      { viewState: defaults, columns: ["status", "id", "updated"] },
      storage,
    );
    const stored = JSON.parse(storage.getItem(taskCollectionPreferencesStorageKey(location)) ?? "{}");
    expect(stored.columnsRevision).toBe(TASK_COLLECTION_COLUMNS_REVISION);

    const loaded = loadTaskCollectionPreferences<ViewState, InboxIssueColumn>(inboxOptions(storage));
    expect(loaded.columns).toEqual(["status", "id", "updated"]);
  });

  it("only upgrades an exact old-default selection below the project revision", () => {
    expect(upgradeStoredInboxIssueColumns(["status", "id", "updated"], 1)).toEqual(["status", "id", "project", "updated"]);
    expect(upgradeStoredInboxIssueColumns(["status", "id", "updated"], 2)).toEqual(["status", "id", "updated"]);
    expect(upgradeStoredInboxIssueColumns(["status", "id"], 1)).toEqual(["status", "id"]);
    expect(upgradeStoredInboxIssueColumns([], 1)).toEqual([]);
  });
});
