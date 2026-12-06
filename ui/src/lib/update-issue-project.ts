import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";

/** Keep every mutation on the standard permission-checked and audited API path. */
export async function updateIssueWithSubtaskProjects(issue: Issue, data: Record<string, unknown>) {
  const { includeSubtasks, ...patch } = data;
  if (!includeSubtasks || !(typeof patch.projectId === "string" || patch.projectId === null)) {
    return issuesApi.update(issue.id, patch);
  }

  // Snapshot all readable descendants before changing projects. listAll uses an
  // ID cursor, so project/updatedAt changes cannot skip tasks between pages.
  const descendants = await issuesApi.listAll(issue.companyId, {
    descendantOf: issue.id,
    includeAgentCreatedTasks: true,
    includeRoutineExecutions: true,
  });
  const result = await issuesApi.update(issue.id, patch);
  let updated = 0;
  for (const child of descendants) {
    if (child.id === issue.id || child.projectId === patch.projectId) continue;
    try {
      await issuesApi.update(child.id, { projectId: patch.projectId });
      updated += 1;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Unable to save changes";
      throw new Error(`The task and ${updated} ${updated === 1 ? "subtask" : "subtasks"} were updated. Could not update ${child.identifier ?? child.id}: ${reason}. Select the project with subtask updates checked to retry.`);
    }
  }
  return result;
}
