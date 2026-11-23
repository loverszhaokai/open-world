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

type ProjectTreeActivityFields = Pick<Project, "id" | "parentProjectId" | "lastActivityAt">;

/**
 * Sort key for "Recent activity": the newest `lastActivityAt` in each project's
 * subtree (self + descendants). Keeps a container project with no direct tasks
 * from sinking below its active children. Sort-only — counts stay direct.
 */
export function projectSubtreeActivityTimes(projects: ProjectTreeActivityFields[]): Map<string, number | null> {
  const byId = new Map(projects.map(project => [project.id, project]));
  const times = new Map<string, number | null>();
  for (const project of projects) {
    const raw = project.lastActivityAt ? new Date(project.lastActivityAt).getTime() : NaN;
    if (!Number.isFinite(raw)) continue;
    const seen = new Set<string>();
    let current: ProjectTreeActivityFields | undefined = project;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      const existing = times.get(current.id);
      if (existing == null || raw > existing) times.set(current.id, raw);
      current = current.parentProjectId ? byId.get(current.parentProjectId) : undefined;
    }
  }
  for (const project of projects) if (!times.has(project.id)) times.set(project.id, null);
  return times;
}
