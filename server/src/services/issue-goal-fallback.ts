import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

type MaybeId = string | null | undefined;

/** Upper bound on the parent chain walked when looking for an ancestor goal. */
export const ISSUE_GOAL_ANCESTOR_MAX_DEPTH = 50;

/**
 * Goal of the nearest issue on the parent chain (starting at `parentId`
 * itself) that has one. Stays inside the company and stops after
 * ISSUE_GOAL_ANCESTOR_MAX_DEPTH hops, which also bounds parent cycles.
 * The goal's own status is not checked: the child follows its ancestor.
 */
export async function findNearestAncestorGoalId(
  db: Pick<Db, "execute">,
  companyId: string,
  parentId: MaybeId,
): Promise<string | null> {
  if (!parentId) return null;
  const rows = await db.execute(sql`
    WITH RECURSIVE ancestors(id, parent_id, goal_id, depth) AS (
      SELECT id, parent_id, goal_id, 0
      FROM issues
      WHERE company_id = ${companyId}
        AND id = ${parentId}
      UNION ALL
      SELECT parent.id, parent.parent_id, parent.goal_id, ancestors.depth + 1
      FROM issues parent
      JOIN ancestors ON parent.id = ancestors.parent_id
      WHERE parent.company_id = ${companyId}
        AND ancestors.goal_id IS NULL
        AND ancestors.depth < ${ISSUE_GOAL_ANCESTOR_MAX_DEPTH - 1}
    )
    SELECT goal_id FROM ancestors
    WHERE goal_id IS NOT NULL
    ORDER BY depth
    LIMIT 1
  `);
  const first = Array.isArray(rows) ? rows[0] : null;
  const goalId =
    first && typeof first === "object"
      ? (first as Record<string, unknown>).goal_id
      : null;
  return typeof goalId === "string" ? goalId : null;
}

export function resolveIssueGoalId(input: {
  projectId: MaybeId;
  goalId: MaybeId;
  /** Nearest goal on the parent chain; outranks the project / company fallback. */
  ancestorGoalId?: MaybeId;
  projectGoalId?: MaybeId;
  defaultGoalId: MaybeId;
}): string | null {
  if (input.goalId) return input.goalId;
  if (input.ancestorGoalId) return input.ancestorGoalId;
  if (input.projectId) return input.projectGoalId ?? null;
  return input.defaultGoalId ?? null;
}

export function resolveNextIssueGoalId(input: {
  currentProjectId: MaybeId;
  currentGoalId: MaybeId;
  currentProjectGoalId?: MaybeId;
  projectId?: MaybeId;
  goalId?: MaybeId;
  projectGoalId?: MaybeId;
  defaultGoalId: MaybeId;
}): string | null {
  const projectId =
    input.projectId !== undefined ? input.projectId : input.currentProjectId;
  const projectGoalId =
    input.projectGoalId !== undefined
      ? input.projectGoalId
      : projectId
        ? input.currentProjectGoalId
        : null;

  const resolveFallbackGoalId = (targetProjectId: MaybeId, targetProjectGoalId: MaybeId) => {
    if (targetProjectId) return targetProjectGoalId ?? null;
    return input.defaultGoalId ?? null;
  };

  if (input.goalId !== undefined) {
    return input.goalId ?? resolveFallbackGoalId(projectId, projectGoalId);
  }

  const currentFallbackGoalId = resolveFallbackGoalId(
    input.currentProjectId,
    input.currentProjectGoalId,
  );
  const nextFallbackGoalId = resolveFallbackGoalId(projectId, projectGoalId);

  if (!input.currentGoalId) {
    return nextFallbackGoalId;
  }

  if (input.currentGoalId === currentFallbackGoalId) {
    return nextFallbackGoalId;
  }

  return input.currentGoalId;
}
