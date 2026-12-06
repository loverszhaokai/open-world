import { and, eq, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, type Db } from "@paperclipai/db";
import { forbidden } from "./errors.js";

/**
 * A legacy run that hands its own task to another agent (for example submitting
 * it to a reviewer) finishes its turn instead of being cancelled. This
 * run-scoped record names that hand-off so later writes from the outgoing run
 * are rejected. The new assignee's wake defers behind the still-running run, so
 * the two never execute the task at the same time.
 */
export const LEGACY_AGENT_SELF_HANDOFF_KEY = "agentSelfHandoff";

export function legacyAgentSelfHandoffEnabled() {
  return process.env.PAPERCLIP_AGENT_SELF_HANDOFF_ENABLED !== "false";
}

/**
 * A reassignment made by someone other than the running run (board, manager,
 * another run) lets that run finish its turn too, with the same record and
 * fence as a self hand-off (PEN-1038). Board users can still stop it at once
 * with an interrupting comment.
 */
export function legacyReassignDeferEnabled() {
  return process.env.PAPERCLIP_REASSIGN_DEFER_ENABLED !== "false";
}

export async function recordLegacyAgentSelfHandoff(db: Db, input: {
  companyId: string; runId: string; agentId: string; issueId: string;
  assigneeAgentId: string | null; assigneeUserId?: string | null;
  mode?: "self" | "deferred"; reason?: string | null;
}): Promise<boolean> {
  const record = {
    issueId: input.issueId, fromAgentId: input.agentId, assigneeAgentId: input.assigneeAgentId,
    ...(input.assigneeUserId ? { assigneeUserId: input.assigneeUserId } : {}),
    mode: input.mode ?? "self",
    ...(input.reason ? { reason: input.reason } : {}),
    recordedAt: new Date().toISOString(),
  };
  const updated = await db.update(heartbeatRuns)
    .set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb)
      || jsonb_build_object(${LEGACY_AGENT_SELF_HANDOFF_KEY}::text, ${JSON.stringify(record)}::jsonb)` })
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, input.agentId), eq(heartbeatRuns.runtimeMode, "legacy"),
      eq(heartbeatRuns.status, "running"),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${input.issueId}`))
    .returning({ id: heartbeatRuns.id });
  return updated.length > 0;
}

/**
 * When a task is reassigned again while the outgoing run still works, the
 * previous recipient's assignment wake is still waiting behind that run. It is
 * obsolete: promoted first, it would be cancelled at dispatch and strand the
 * final assignee's wake. Comment-carrying wakes are kept.
 */
export async function cancelSupersededAssignmentWakes(db: Db, input: {
  companyId: string; agentId: string; issueId: string;
}): Promise<number> {
  const now = new Date();
  const cancelled = await db.update(agentWakeupRequests)
    .set({ status: "cancelled", finishedAt: now, updatedAt: now,
      error: "Superseded: the task was reassigned again before this wake could run" })
    .where(and(
      eq(agentWakeupRequests.companyId, input.companyId),
      eq(agentWakeupRequests.agentId, input.agentId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"),
      sql`${agentWakeupRequests.payload} ->> 'issueId' = ${input.issueId}`,
      sql`${agentWakeupRequests.payload} #>> '{_paperclipWakeContext,wakeReason}' = 'issue_assigned'`,
      sql`not coalesce(jsonb_typeof(${agentWakeupRequests.payload} #> '{_paperclipWakeContext,wakeCommentIds}') = 'array'
        and ${agentWakeupRequests.payload} #> '{_paperclipWakeContext,wakeCommentIds}' <> '[]'::jsonb, false)`,
    ))
    .returning({ id: agentWakeupRequests.id });
  return cancelled.length;
}

function handedOffToAnotherAgent(
  resultJson: unknown,
  issue: { id: string; assigneeAgentId: string | null },
) {
  const handoff = resultJson && typeof resultJson === "object"
    ? (resultJson as Record<string, unknown>)[LEGACY_AGENT_SELF_HANDOFF_KEY] : null;
  if (!handoff || typeof handoff !== "object") return false;
  const { issueId, fromAgentId } = handoff as Record<string, unknown>;
  return issueId === issue.id && issue.assigneeAgentId !== fromAgentId;
}

export function assertLegacyRunTaskOwnership(
  run: {
    companyId: string;
    runtimeMode: string;
    contextSnapshot?: Record<string, unknown> | null;
    resultJson?: unknown;
  } | null | undefined,
  issue: {
    id: string;
    companyId: string;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
  },
) {
  if (run?.runtimeMode === "legacy" && run.companyId === issue.companyId &&
      run.contextSnapshot?.issueId === issue.id &&
      issue.assigneeAgentId === null && issue.assigneeUserId) {
    throw forbidden("This task is assigned to a human; the outgoing run can no longer change it", {
      code: "issue_handed_off",
      issueId: issue.id,
    });
  }
  if (run?.runtimeMode === "legacy" && run.companyId === issue.companyId &&
      run.contextSnapshot?.issueId === issue.id &&
      handedOffToAnotherAgent(run.resultJson, issue)) {
    throw forbidden("This run handed the task to another agent; it can no longer change it. End the turn.", {
      code: "issue_handed_off",
      issueId: issue.id,
    });
  }
}
