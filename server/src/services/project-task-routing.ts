import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, agents } from "@paperclipai/db";
import {
  evaluateTeamDelegation,
  getAgentWorkEligibility,
  resolveProjectOwnerDefault,
  type AgentEligibilityAgent,
  type ProjectOwnerDefault,
  type ProjectOwnerSource,
  type TeamDelegationRelation,
} from "@paperclipai/shared";
import { conflict, unprocessable } from "../errors.js";

/**
 * Server side of project task routing (PEN-1387): the project-owner default
 * for new tasks, the team-delegation rule for agent handoffs inside projects
 * that have an owner, and where a challenged assignment goes back to.
 */

export type AssignmentChallengeHandlerSource = "delegator" | "project_owner" | "manager";

export interface AssignmentChallengeResolution {
  challengerAgentId: string;
  handlerAgentId: string | null;
  handlerUserId: string | null;
  handlerName: string | null;
  handlerSource: AssignmentChallengeHandlerSource;
}

interface ChallengeIssue {
  id: string;
  companyId: string;
  createdByAgentId: string | null;
  createdByUserId: string | null;
}

type Candidate = { agentId: string | null; userId: string | null; source: AssignmentChallengeHandlerSource };

/** Most recent activity rows read to find who handed the task over. */
const CHALLENGE_HISTORY_LIMIT = 200;

function readRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function projectTaskRoutingService(db: Db) {
  async function loadCompanyAgents(companyId: string): Promise<AgentEligibilityAgent[]> {
    return db
      .select({
        id: agents.id,
        companyId: agents.companyId,
        name: agents.name,
        status: agents.status,
        reportsTo: agents.reportsTo,
      })
      .from(agents)
      .where(eq(agents.companyId, companyId));
  }

  async function resolveOwnerDefault(project: ProjectOwnerSource | null | undefined): Promise<ProjectOwnerDefault> {
    // Only read the org chart when there is an owner to check.
    if (!project?.leadAgentId) return resolveProjectOwnerDefault({ project, agents: [] });
    return resolveProjectOwnerDefault({ project, agents: await loadCompanyAgents(project.companyId) });
  }

  /**
   * Agents handing work to other agents inside a project with an owner must go
   * through team leaders. Projects without an owner keep the old behaviour.
   */
  async function assertTeamDelegationAllowed(input: {
    project: ProjectOwnerSource | null | undefined;
    actorAgentId: string;
    targetAgentId: string | null;
  }): Promise<TeamDelegationRelation | null> {
    const { project, actorAgentId, targetAgentId } = input;
    if (!project?.leadAgentId || !targetAgentId) return null;
    const companyAgents = await loadCompanyAgents(project.companyId);
    const decision = evaluateTeamDelegation({
      actorAgentId,
      targetAgentId,
      agents: companyAgents,
      projectOwnerAgentId: project.leadAgentId,
    });
    if (decision.allowed) return decision.relation;
    const leader = companyAgents.find((agent) => agent.id === decision.teamLeaderAgentId);
    throw unprocessable(
      leader
        ? `This agent is on another team. Assign the task to their team leader ${leader.name}, who can pass it on.`
        : "This agent is on another team. Assign the task to that team's leader.",
      {
        code: "team_delegation_requires_leader",
        targetAgentId,
        teamLeaderAgentId: decision.teamLeaderAgentId,
      },
    );
  }

  /**
   * Picks who gets a challenged task back: the agent or user who handed it to
   * the challenger, else the project owner, else the challenger's manager.
   * The same challenger cannot send the task to the same handler twice, so a
   * handler who re-assigns after a challenge has the final say.
   */
  async function resolveAssignmentChallenge(input: {
    issue: ChallengeIssue;
    project: ProjectOwnerSource | null | undefined;
    challengerAgentId: string;
  }): Promise<AssignmentChallengeResolution> {
    const { issue, project, challengerAgentId } = input;
    const rows = await db
      .select({
        actorType: activityLog.actorType,
        actorId: activityLog.actorId,
        agentId: activityLog.agentId,
        details: activityLog.details,
      })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, issue.companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, issue.id),
          eq(activityLog.action, "issue.updated"),
        ),
      )
      .orderBy(desc(activityLog.createdAt))
      .limit(CHALLENGE_HISTORY_LIMIT);

    const priorHandlers: Array<{ agentId: string | null; userId: string | null }> = [];
    let delegator: Candidate | null = null;
    let foundHandoff = false;
    for (const row of rows) {
      const details = readRecord(row.details);
      const challenge = readRecord(details?.assignmentChallenge);
      if (challenge && readString(challenge.challengerAgentId) === challengerAgentId) {
        priorHandlers.push({
          agentId: readString(challenge.handlerAgentId),
          userId: readString(challenge.handlerUserId),
        });
      }
      const reassignment = readRecord(details?.reassignment);
      // A challenge return is not a delegation: following it would bounce the
      // task straight back to whoever challenged it.
      if (foundHandoff || !reassignment || reassignment.kind === "challenge") continue;
      if (readString(reassignment.toAgentId) !== challengerAgentId) continue;
      foundHandoff = true;
      if (row.actorType === "agent") {
        delegator = { agentId: readString(row.agentId) ?? readString(row.actorId), userId: null, source: "delegator" };
      } else if (row.actorType === "user") {
        delegator = { agentId: null, userId: readString(row.actorId), source: "delegator" };
      }
    }
    if (!foundHandoff) {
      delegator = issue.createdByAgentId
        ? { agentId: issue.createdByAgentId, userId: null, source: "delegator" }
        : issue.createdByUserId
          ? { agentId: null, userId: issue.createdByUserId, source: "delegator" }
          : null;
    }

    const companyAgents = await loadCompanyAgents(issue.companyId);
    const byId = new Map(companyAgents.map((agent) => [agent.id, agent]));
    const challenger = byId.get(challengerAgentId);
    const candidates: Candidate[] = [
      ...(delegator ? [delegator] : []),
      ...(project?.leadAgentId ? [{ agentId: project.leadAgentId, userId: null, source: "project_owner" as const }] : []),
      ...(challenger?.reportsTo ? [{ agentId: challenger.reportsTo, userId: null, source: "manager" as const }] : []),
    ];
    const runnable = (agentId: string) => {
      const agent = byId.get(agentId);
      if (!agent) return false;
      const eligibility = getAgentWorkEligibility({ agent, agents: companyAgents });
      return eligibility.assignable && eligibility.invokable;
    };
    const handler = candidates.find((candidate) =>
      candidate.agentId
        ? candidate.agentId !== challengerAgentId && runnable(candidate.agentId)
        : Boolean(candidate.userId));
    if (!handler) {
      throw conflict(
        "Nobody can take this challenge: the agent who handed it over, the project owner and your manager are all unavailable. Keep the task and explain the problem in a comment.",
        { code: "assignment_challenge_no_handler" },
      );
    }
    if (priorHandlers.some((prior) => prior.agentId === handler.agentId && prior.userId === handler.userId)) {
      throw conflict(
        "You already challenged this task back to the same person and they gave it to you again. Do the task, or explain the blocker in a comment.",
        { code: "assignment_challenge_repeated", handlerAgentId: handler.agentId, handlerUserId: handler.userId },
      );
    }
    return {
      challengerAgentId,
      handlerAgentId: handler.agentId,
      handlerUserId: handler.userId,
      handlerName: handler.agentId ? byId.get(handler.agentId)?.name ?? null : null,
      handlerSource: handler.source,
    };
  }

  return { resolveOwnerDefault, assertTeamDelegationAllowed, resolveAssignmentChallenge };
}

export function assignmentChallengeComment(input: {
  resolution: AssignmentChallengeResolution;
  reason: string;
}) {
  const handler = input.resolution.handlerName ?? "the person who assigned it";
  return [
    `**Assignment challenged.** Returned to ${handler}.`,
    "",
    `Reason: ${input.reason}`,
    "",
    `${handler} decides what happens next: do it, give it to someone on their own team, or pass it to another team's leader. ` +
      "The same challenge cannot be sent to them twice.",
  ].join("\n");
}
