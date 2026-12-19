import { getAgentWorkEligibility, type AgentEligibilityAgent } from "./agent-eligibility.js";

/**
 * Project task routing (PEN-1387).
 *
 * A project's `leadAgentId` is its owner. Work started in a project goes to the
 * owner unless the creator picked an assignee. The owner, and any team leader
 * who receives the work, may do it, hand it to someone in their own reporting
 * subtree, or pass it to another team's leader. Ordinary members of another
 * team are reached through that team's leader.
 *
 * The UI and the server both call these functions so the default they show and
 * the default they apply cannot drift apart.
 */

export type ProjectOwnerDefaultSkipReason =
  | "no_project"
  | "no_owner"
  | "owner_not_found"
  | "owner_not_runnable";

export type ProjectOwnerDefault =
  | { kind: "owner"; agentId: string }
  | { kind: "none"; reason: ProjectOwnerDefaultSkipReason };

export interface ProjectOwnerSource {
  companyId: string;
  leadAgentId?: string | null;
}

export function resolveProjectOwnerDefault(input: {
  project: ProjectOwnerSource | null | undefined;
  agents: readonly AgentEligibilityAgent[];
}): ProjectOwnerDefault {
  const { project } = input;
  if (!project) return { kind: "none", reason: "no_project" };
  if (!project.leadAgentId) return { kind: "none", reason: "no_owner" };
  const owner = input.agents.find(
    (agent) => agent.id === project.leadAgentId && agent.companyId === project.companyId,
  );
  if (!owner) return { kind: "none", reason: "owner_not_found" };
  // A paused, pending or terminated owner, or one whose reporting chain is
  // broken, would leave the task sitting with nobody to run it.
  const eligibility = getAgentWorkEligibility({ agent: owner, agents: [...input.agents] });
  if (!eligibility.assignable || !eligibility.invokable) {
    return { kind: "none", reason: "owner_not_runnable" };
  }
  return { kind: "owner", agentId: owner.id };
}

export type TeamDelegationRelation =
  | "self"
  | "project_owner"
  | "own_team"
  | "manager_chain"
  | "same_team"
  | "team_leader"
  | "return_to_delegator";

export type TeamDelegationDecision =
  | { allowed: true; relation: TeamDelegationRelation }
  | { allowed: false; reason: "bypasses_team_leader"; teamLeaderAgentId: string | null };

const MAX_CHAIN_DEPTH = 64;

function managerChain(agentId: string, byId: Map<string, AgentEligibilityAgent>): string[] {
  const chain: string[] = [];
  const seen = new Set<string>([agentId]);
  let current = byId.get(agentId)?.reportsTo ?? null;
  while (current && !seen.has(current) && chain.length < MAX_CHAIN_DEPTH) {
    chain.push(current);
    seen.add(current);
    current = byId.get(current)?.reportsTo ?? null;
  }
  return chain;
}

/** A team leader is an agent with at least one non-terminated direct report. */
export function isTeamLeader(agentId: string, agents: readonly AgentEligibilityAgent[]): boolean {
  return agents.some((agent) => agent.reportsTo === agentId && agent.status !== "terminated");
}

export function evaluateTeamDelegation(input: {
  actorAgentId: string;
  targetAgentId: string;
  agents: readonly AgentEligibilityAgent[];
  projectOwnerAgentId?: string | null;
  /** The agent who handed this task to the actor; it can always go back to them. */
  delegatorAgentId?: string | null;
}): TeamDelegationDecision {
  const { actorAgentId, targetAgentId, agents } = input;
  if (actorAgentId === targetAgentId) return { allowed: true, relation: "self" };
  if (input.projectOwnerAgentId && targetAgentId === input.projectOwnerAgentId) {
    return { allowed: true, relation: "project_owner" };
  }
  if (input.delegatorAgentId && targetAgentId === input.delegatorAgentId) {
    return { allowed: true, relation: "return_to_delegator" };
  }
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const targetManagers = managerChain(targetAgentId, byId);
  if (targetManagers.includes(actorAgentId)) return { allowed: true, relation: "own_team" };
  if (managerChain(actorAgentId, byId).includes(targetAgentId)) {
    return { allowed: true, relation: "manager_chain" };
  }
  const actorManager = byId.get(actorAgentId)?.reportsTo ?? null;
  if (actorManager && actorManager === (byId.get(targetAgentId)?.reportsTo ?? null)) {
    return { allowed: true, relation: "same_team" };
  }
  if (isTeamLeader(targetAgentId, agents)) return { allowed: true, relation: "team_leader" };
  return {
    allowed: false,
    reason: "bypasses_team_leader",
    teamLeaderAgentId: targetManagers[0] ?? null,
  };
}
