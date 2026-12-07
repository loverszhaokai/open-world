import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";

/** Every readable descendant kind, including routine runs and plugin operations. */
export function projectSyncDescendantFilters(rootIssueId: string) {
  return {
    descendantOf: rootIssueId,
    includeAgentCreatedTasks: true,
    includeRoutineExecutions: true,
    includePluginOperations: true,
  };
}

/**
 * Keep every mutation on the standard permission-checked and audited API path.
 * `issueRef` is the caller's route reference (identifier or id) and is used for
 * the parent update so ordinary edits behave exactly as before.
 */
export async function updateIssueWithSubtaskProjects(
  issueRef: string,
  issue: Issue | undefined,
  data: Record<string, unknown>,
) {
  const { includeSubtasks, ...patch } = data;
  if (!issue || !includeSubtasks || !(typeof patch.projectId === "string" || patch.projectId === null)) {
    return issuesApi.update(issueRef, patch);
  }

  // Snapshot all readable descendants before changing projects. listAll uses an
  // ID cursor, so project/updatedAt changes cannot skip tasks between pages.
  const descendants = await issuesApi.listAll(issue.companyId, projectSyncDescendantFilters(issue.id));
  const result = await issuesApi.update(issueRef, patch);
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
