import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";
import { updateIssueWithSubtaskProjects } from "./update-issue-project";

vi.mock("../api/issues", () => ({ issuesApi: { listAll: vi.fn(), update: vi.fn() } }));
const parent = { id: "root", companyId: "company", projectId: "old" } as Issue;
const response = { ...parent, changes: {} };
describe("project changes with subtasks", () => {
  beforeEach(() => { vi.resetAllMocks(); vi.mocked(issuesApi.update).mockResolvedValue(response); });
  it("keeps ordinary changes to one task", async () => {
    await updateIssueWithSubtaskProjects("TEST-1", parent, { projectId: "new" });
    expect(issuesApi.listAll).not.toHaveBeenCalled();
    expect(issuesApi.update).toHaveBeenCalledExactlyOnceWith("TEST-1", { projectId: "new" });
  });
  it.each(["new", null])("updates descendants and skips tasks already in project %s", async (projectId) => {
    vi.mocked(issuesApi.listAll).mockResolvedValue([
      { ...parent, id: "child", projectId: "old", status: "done", originKind: "routine_execution" },
      { ...parent, id: "grandchild", parentId: "child", projectId: "other", status: "cancelled", originKind: "plugin:acme.sync:operation" },
      { ...parent, id: "already", projectId },
    ] as Issue[]);
    await updateIssueWithSubtaskProjects("TEST-1", parent, { projectId, includeSubtasks: true });
    expect(issuesApi.listAll).toHaveBeenCalledWith("company", {
      descendantOf: "root", includeAgentCreatedTasks: true, includeRoutineExecutions: true, includePluginOperations: true,
    });
    expect(vi.mocked(issuesApi.update).mock.calls).toEqual([
      ["TEST-1", { projectId }], ["child", { projectId }], ["grandchild", { projectId }],
    ]);
  });
  it("updates only the task when it has not loaded yet", async () => {
    await updateIssueWithSubtaskProjects("TEST-1", undefined, { projectId: "new", includeSubtasks: true });
    expect(issuesApi.listAll).not.toHaveBeenCalled();
    expect(issuesApi.update).toHaveBeenCalledExactlyOnceWith("TEST-1", { projectId: "new" });
  });
  it("does not change anything when descendant discovery fails", async () => {
    vi.mocked(issuesApi.listAll).mockRejectedValue(new Error("Network unavailable"));
    await expect(updateIssueWithSubtaskProjects("TEST-1", parent, { projectId: "new", includeSubtasks: true })).rejects.toThrow("Network unavailable");
    expect(issuesApi.update).not.toHaveBeenCalled();
  });
  it("does not change children when the parent update fails", async () => {
    vi.mocked(issuesApi.listAll).mockResolvedValue([{ ...parent, id: "child", projectId: "old" }] as Issue[]);
    vi.mocked(issuesApi.update).mockRejectedValue(new Error("Forbidden"));
    await expect(updateIssueWithSubtaskProjects("TEST-1", parent, { projectId: "new", includeSubtasks: true })).rejects.toThrow("Forbidden");
    expect(issuesApi.update).toHaveBeenCalledTimes(1);
  });
  it("reports partial progress and stops after a rejected child", async () => {
    vi.mocked(issuesApi.listAll).mockResolvedValue([
      { ...parent, id: "child", projectId: "old" }, { ...parent, id: "denied", identifier: "TEST-2", projectId: "old" }, { ...parent, id: "later", projectId: "old" },
    ] as Issue[]);
    vi.mocked(issuesApi.update).mockResolvedValueOnce(response).mockResolvedValueOnce(response).mockRejectedValueOnce(new Error("Forbidden"));
    await expect(updateIssueWithSubtaskProjects("TEST-1", parent, { projectId: "new", includeSubtasks: true })).rejects.toThrow("The task and 1 subtask were updated. Could not update TEST-2: Forbidden");
    expect(issuesApi.update).toHaveBeenCalledTimes(3);
  });
});
