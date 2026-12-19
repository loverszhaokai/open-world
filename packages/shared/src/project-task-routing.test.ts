import { describe, expect, it } from "vitest";
import {
  evaluateTeamDelegation,
  isTeamLeader,
  resolveProjectOwnerDefault,
} from "./project-task-routing.js";

const COMPANY = "company-1";

function agent(id: string, reportsTo: string | null, status = "idle", companyId = COMPANY) {
  return { id, companyId, name: id, status, reportsTo };
}

// ceo
// ├── paidLead ── buyer1, buyer2
// └── organicLead ── analyst
//                 └── productLead ── product
const ORG = [
  agent("ceo", null),
  agent("paidLead", "ceo"),
  agent("buyer1", "paidLead"),
  agent("buyer2", "paidLead"),
  agent("organicLead", "ceo"),
  agent("analyst", "organicLead"),
  agent("productLead", "organicLead"),
  agent("product", "productLead"),
];

describe("resolveProjectOwnerDefault", () => {
  it("returns the owner when the project has a runnable owner", () => {
    expect(resolveProjectOwnerDefault({ project: { companyId: COMPANY, leadAgentId: "organicLead" }, agents: ORG }))
      .toEqual({ kind: "owner", agentId: "organicLead" });
  });

  it("explains why there is no default", () => {
    expect(resolveProjectOwnerDefault({ project: null, agents: ORG })).toEqual({ kind: "none", reason: "no_project" });
    expect(resolveProjectOwnerDefault({ project: { companyId: COMPANY, leadAgentId: null }, agents: ORG }))
      .toEqual({ kind: "none", reason: "no_owner" });
    expect(resolveProjectOwnerDefault({ project: { companyId: COMPANY, leadAgentId: "ghost" }, agents: ORG }))
      .toEqual({ kind: "none", reason: "owner_not_found" });
  });

  it("ignores an owner from another company", () => {
    const agents = [...ORG, agent("foreign", null, "idle", "company-2")];
    expect(resolveProjectOwnerDefault({ project: { companyId: COMPANY, leadAgentId: "foreign" }, agents }))
      .toEqual({ kind: "none", reason: "owner_not_found" });
  });

  it.each(["paused", "terminated", "pending_approval"])("skips a %s owner", (status) => {
    const agents = ORG.map((entry) => (entry.id === "organicLead" ? { ...entry, status } : entry));
    expect(resolveProjectOwnerDefault({ project: { companyId: COMPANY, leadAgentId: "organicLead" }, agents }))
      .toEqual({ kind: "none", reason: "owner_not_runnable" });
  });

  it("skips an owner whose reporting chain is broken", () => {
    const agents = ORG.map((entry) => (entry.id === "ceo" ? { ...entry, status: "terminated" } : entry));
    expect(resolveProjectOwnerDefault({ project: { companyId: COMPANY, leadAgentId: "organicLead" }, agents }))
      .toEqual({ kind: "none", reason: "owner_not_runnable" });
  });
});

describe("evaluateTeamDelegation", () => {
  const decide = (actorAgentId: string, targetAgentId: string, projectOwnerAgentId?: string) =>
    evaluateTeamDelegation({ actorAgentId, targetAgentId, agents: ORG, projectOwnerAgentId });

  it("lets the owner keep the task or give it to anyone in their subtree", () => {
    expect(decide("organicLead", "organicLead")).toEqual({ allowed: true, relation: "self" });
    expect(decide("organicLead", "analyst")).toEqual({ allowed: true, relation: "own_team" });
    expect(decide("organicLead", "product")).toEqual({ allowed: true, relation: "own_team" });
  });

  it("lets work go to another team's leader", () => {
    expect(decide("productLead", "paidLead")).toEqual({ allowed: true, relation: "team_leader" });
    expect(decide("organicLead", "paidLead")).toEqual({ allowed: true, relation: "same_team" });
    expect(decide("analyst", "productLead")).toEqual({ allowed: true, relation: "same_team" });
    expect(decide("product", "paidLead")).toEqual({ allowed: true, relation: "team_leader" });
  });

  it("blocks skipping another team's leader and names who to use", () => {
    expect(decide("organicLead", "buyer1")).toEqual({
      allowed: false,
      reason: "bypasses_team_leader",
      teamLeaderAgentId: "paidLead",
    });
    expect(decide("analyst", "product")).toEqual({
      allowed: false,
      reason: "bypasses_team_leader",
      teamLeaderAgentId: "productLead",
    });
  });

  it("lets a receiving leader pass work to their own team", () => {
    expect(decide("paidLead", "buyer2")).toEqual({ allowed: true, relation: "own_team" });
  });

  it("allows handing work back up the chain, to teammates, or to the project owner", () => {
    expect(decide("buyer1", "paidLead")).toEqual({ allowed: true, relation: "manager_chain" });
    expect(decide("buyer1", "ceo")).toEqual({ allowed: true, relation: "manager_chain" });
    expect(decide("buyer1", "buyer2")).toEqual({ allowed: true, relation: "same_team" });
    expect(decide("buyer1", "analyst", "analyst")).toEqual({ allowed: true, relation: "project_owner" });
  });

  it("lets a receiving leader hand the task back to the ordinary member who sent it", () => {
    expect(evaluateTeamDelegation({ actorAgentId: "paidLead", targetAgentId: "analyst", agents: ORG }))
      .toMatchObject({ allowed: false, teamLeaderAgentId: "organicLead" });
    expect(evaluateTeamDelegation({
      actorAgentId: "paidLead",
      targetAgentId: "analyst",
      agents: ORG,
      delegatorAgentId: "analyst",
    })).toEqual({ allowed: true, relation: "return_to_delegator" });
  });

  it("does not loop on a reporting cycle", () => {
    const agents = [agent("a", "b"), agent("b", "a"), agent("c", null)];
    expect(evaluateTeamDelegation({ actorAgentId: "c", targetAgentId: "a", agents })).toEqual({
      allowed: true,
      relation: "team_leader",
    });
  });
});

describe("isTeamLeader", () => {
  it("needs a direct report that is not terminated", () => {
    expect(isTeamLeader("paidLead", ORG)).toBe(true);
    expect(isTeamLeader("buyer1", ORG)).toBe(false);
    expect(isTeamLeader("productLead", ORG.map((entry) => (entry.id === "product" ? { ...entry, status: "terminated" } : entry))))
      .toBe(false);
  });
});
