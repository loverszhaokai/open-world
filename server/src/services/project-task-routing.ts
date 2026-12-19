import { and, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, issues, projects } from "@paperclipai/db";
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
/** Activity for a challenge that asked the handler to decide instead of moving the task. */
export const ASSIGNMENT_CHALLENGED_ACTION = "issue.assignment_challenged";
const CHALLENGE_INTERACTION_KEY_PREFIX = "assignment-challenge:";
/** Ancestors walked to find a project for a subtask that has none. */
const MAX_ANCESTOR_DEPTH = 16;

export interface RoutingProject {
  id: string;
  companyId: string;
  leadAgentId: string | null;
}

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
   * The project that routes a task: its own, else the nearest ancestor's. A
   * subtask created without a projectId still belongs to its parent's project.
   */
  async function resolveRoutingProject(input: {
    companyId: string;
    projectId: string | null | undefined;
    parentIssueId: string | null | undefined;
  }): Promise<RoutingProject | null> {
    let projectId = input.projectId ?? null;
    let parentId = input.parentIssueId ?? null;
    const seen = new Set<string>();
    while (!projectId && parentId && !seen.has(parentId) && seen.size < MAX_ANCESTOR_DEPTH) {
      seen.add(parentId);
      const parent = await db
        .select({ companyId: issues.companyId, projectId: issues.projectId, parentId: issues.parentId })
        .from(issues)
        .where(eq(issues.id, parentId))
        .then((rows) => rows[0] ?? null);
      if (!parent || parent.companyId !== input.companyId) return null;
      projectId = parent.projectId;
      parentId = parent.parentId;
    }
    if (!projectId) return null;
    const project = await db
      .select({ id: projects.id, companyId: projects.companyId, leadAgentId: projects.leadAgentId })
      .from(projects)
      .where(eq(projects.id, projectId))
      .then((rows) => rows[0] ?? null);
    return project?.companyId === input.companyId ? project : null;
  }

  async function loadReassignmentHistory(issue: { id: string; companyId: string }) {
    return db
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
          inArray(activityLog.action, ["issue.updated", ASSIGNMENT_CHALLENGED_ACTION]),
        ),
      )
      .orderBy(desc(activityLog.createdAt))
      .limit(CHALLENGE_HISTORY_LIMIT);
  }

  /**
   * Who handed the task to `assigneeAgentId`: the actor of the latest
   * reassignment to them (challenge returns do not count), else the creator.
   */
  function findDelegator(
    rows: Awaited<ReturnType<typeof loadReassignmentHistory>>,
    issue: ChallengeIssue,
    assigneeAgentId: string,
  ): Candidate | null {
    for (const row of rows) {
      const reassignment = readRecord(readRecord(row.details)?.reassignment);
      // A challenge return is not a delegation: following it would bounce the
      // task straight back to whoever challenged it.
      if (!reassignment || reassignment.kind === "challenge") continue;
      if (readString(reassignment.toAgentId) !== assigneeAgentId) continue;
      if (row.actorType === "agent") {
        return { agentId: readString(row.agentId) ?? readString(row.actorId), userId: null, source: "delegator" };
      }
      if (row.actorType === "user") return { agentId: null, userId: readString(row.actorId), source: "delegator" };
      return null;
    }
    if (issue.createdByAgentId) return { agentId: issue.createdByAgentId, userId: null, source: "delegator" };
    if (issue.createdByUserId) return { agentId: null, userId: issue.createdByUserId, source: "delegator" };
    return null;
  }

  /**
   * Agents handing work to other agents inside a project with an owner must go
   * through team leaders. Projects without an owner keep the old behaviour.
   * When `issue` is given and the actor is its assignee, handing it back to
   * whoever delegated it is always allowed.
   */
  async function assertTeamDelegationAllowed(input: {
    project: ProjectOwnerSource | null | undefined;
    actorAgentId: string;
    targetAgentId: string | null;
    issue?: (ChallengeIssue & { assigneeAgentId: string | null }) | null;
  }): Promise<TeamDelegationRelation | null> {
    const { project, actorAgentId, targetAgentId, issue } = input;
    if (!project?.leadAgentId || !targetAgentId) return null;
    const companyAgents = await loadCompanyAgents(project.companyId);
    const evaluate = (delegatorAgentId: string | null) => evaluateTeamDelegation({
      actorAgentId,
      targetAgentId,
      agents: companyAgents,
      projectOwnerAgentId: project.leadAgentId,
      delegatorAgentId,
    });
    let decision = evaluate(null);
    if (!decision.allowed && issue && issue.assigneeAgentId === actorAgentId) {
      const delegator = findDelegator(await loadReassignmentHistory(issue), issue, actorAgentId);
      decision = evaluate(delegator?.agentId ?? null);
    }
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
    const rows = await loadReassignmentHistory(issue);
    const priorHandlers: Array<{ agentId: string | null; userId: string | null }> = [];
    for (const row of rows) {
      const challenge = readRecord(readRecord(row.details)?.assignmentChallenge);
      if (challenge && readString(challenge.challengerAgentId) === challengerAgentId) {
        priorHandlers.push({
          agentId: readString(challenge.handlerAgentId),
          userId: readString(challenge.handlerUserId),
        });
      }
    }
    const delegator = findDelegator(rows, issue, challengerAgentId);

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

  return { resolveOwnerDefault, resolveRoutingProject, assertTeamDelegationAllowed, resolveAssignmentChallenge };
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

/** One open challenge request per challenger and handler on a task. */
export function assignmentChallengeInteractionKey(input: {
  issueId: string;
  resolution: AssignmentChallengeResolution;
}) {
  const handler = input.resolution.handlerAgentId
    ? `agent:${input.resolution.handlerAgentId}`
    : `user:${input.resolution.handlerUserId}`;
  return `${CHALLENGE_INTERACTION_KEY_PREFIX}${input.issueId}:${input.resolution.challengerAgentId}:${handler}`;
}

export function isAssignmentChallengeInteractionKey(key: string | null | undefined) {
  return typeof key === "string" && key.startsWith(CHALLENGE_INTERACTION_KEY_PREFIX);
}

export function assignmentChallengeRequestPayload(input: {
  resolution: AssignmentChallengeResolution;
  reason: string;
  challengerName: string;
  reviewStageActive: boolean;
}) {
  return {
    version: 1 as const,
    prompt: `${input.challengerName} challenged this assignment and asks you to take it back.`,
    acceptLabel: input.reviewStageActive ? "I'll rearrange the review" : "Take it back",
    rejectLabel: `Keep it with ${input.challengerName}`,
    rejectRequiresReason: true,
    detailsMarkdown: [
      `**Reason:** ${input.reason}`,
      "",
      input.reviewStageActive
        ? "A review stage is active, so the task stays where it is. Accepting records that you will change the reviewers."
        : "Accepting hands the task to you; you can then do it, give it to your own team, or pass it to another team's leader. " +
          "Rejecting keeps it with the challenger, who cannot challenge it to you again.",
    ].join("\n"),
  };
}

export function assignmentChallengeRequestComment(input: {
  resolution: AssignmentChallengeResolution;
  reason: string;
  reviewStageActive: boolean;
}) {
  const handler = input.resolution.handlerName ?? "the person who assigned it";
  return [
    `**Assignment challenged.** Asked ${handler} to decide; the task stays with me until they answer.`,
    "",
    `Reason: ${input.reason}`,
    "",
    input.reviewStageActive
      ? "A review stage is active, so its status and reviewers are unchanged."
      : `${handler} can take it back or keep it with me. I cannot send it to them a second time.`,
  ].join("\n");
}
