import type { Project } from "@paperclipai/shared";

type ProjectActivityFields = Pick<Project, "status" | "inProgressCount" | "inReviewCount" | "blockedCount">;

/** Tasks currently being worked or reviewed — the signal that a project is moving. */
export function projectActiveTaskCount(project: ProjectActivityFields): number {
  return (project.inProgressCount ?? 0) + (project.inReviewCount ?? 0);
}

/**
 * Status to display in the projects list (PEN-162). A project with tasks in
 * progress or in review reads as `in_progress` even when its stored status was
 * never advanced from `planned`/`backlog`. Display-only: `projects.status` is
 * not rewritten. Terminal/paused stored statuses are kept as-is.
 */
export function projectDisplayStatus(project: ProjectActivityFields): string {
  if (project.status !== "planned" && project.status !== "backlog") return project.status;
  return projectActiveTaskCount(project) > 0 ? "in_progress" : project.status;
}
