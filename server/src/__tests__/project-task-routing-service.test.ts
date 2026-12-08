import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { projectTaskRoutingService } from "../services/project-task-routing.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("project task routing service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-project-task-routing-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  // ceo ── growthLead ── paidLead ── buyer
  //                  └── organicLead ── analyst
  async function seedOrg() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Routing",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    const add = async (name: string, reportsTo: string | null, status = "idle") =>
      db.insert(agents).values({
        companyId,
        name,
        role: "worker",
        status,
        reportsTo,
        adapterType: "process",
        adapterConfig: {},
      }).returning().then((rows) => rows[0]!.id);
    const ceo = await add("CEO", null);
    const growthLead = await add("Head of Growth", ceo);
    const paidLead = await add("Head of Paid Growth", growthLead);
    const buyer = await add("Buyer", paidLead);
    const organicLead = await add("Head of Organic Growth", growthLead);
    const analyst = await add("Analyst", organicLead);
    return { companyId, ceo, growthLead, paidLead, buyer, organicLead, analyst, add };
  }

  async function logReassignment(input: {
    companyId: string;
    issueId: string;
    actorType: "agent" | "user";
    actorId: string;
    toAgentId: string | null;
    toUserId?: string | null;
    kind?: string;
    assignmentChallenge?: Record<string, unknown>;
    createdAt: Date;
  }) {
    await db.insert(activityLog).values({
      companyId: input.companyId,
      actorType: input.actorType,
      actorId: input.actorId,
      agentId: input.actorType === "agent" ? input.actorId : null,
      action: "issue.updated",
      entityType: "issue",
      entityId: input.issueId,
      createdAt: input.createdAt,
      details: {
        reassignment: {
          toAgentId: input.toAgentId,
          toUserId: input.toUserId ?? null,
          kind: input.kind ?? "management",
        },
        ...(input.assignmentChallenge ? { assignmentChallenge: input.assignmentChallenge } : {}),
      },
    });
  }

  const at = (minute: number) => new Date(Date.UTC(2026, 11, 7, 10, minute));

  it("defaults to a runnable owner and skips a paused one", async () => {
    const org = await seedOrg();
    const routing = projectTaskRoutingService(db);
    await expect(routing.resolveOwnerDefault({ companyId: org.companyId, leadAgentId: org.organicLead }))
      .resolves.toEqual({ kind: "owner", agentId: org.organicLead });
    await expect(routing.resolveOwnerDefault({ companyId: org.companyId, leadAgentId: null }))
      .resolves.toEqual({ kind: "none", reason: "no_owner" });

    const paused = await org.add("Paused owner", org.growthLead, "paused");
    await expect(routing.resolveOwnerDefault({ companyId: org.companyId, leadAgentId: paused }))
      .resolves.toEqual({ kind: "none", reason: "owner_not_runnable" });
  });

  it("enforces the team-leader rule only in projects with an owner", async () => {
    const org = await seedOrg();
    const routing = projectTaskRoutingService(db);
    const owned = { companyId: org.companyId, leadAgentId: org.organicLead };

    await expect(routing.assertTeamDelegationAllowed({ project: owned, actorAgentId: org.organicLead, targetAgentId: org.analyst }))
      .resolves.toBe("own_team");
    await expect(routing.assertTeamDelegationAllowed({ project: owned, actorAgentId: org.organicLead, targetAgentId: org.paidLead }))
      .resolves.toBe("same_team");
    await expect(routing.assertTeamDelegationAllowed({ project: owned, actorAgentId: org.paidLead, targetAgentId: org.buyer }))
      .resolves.toBe("own_team");
    await expect(routing.assertTeamDelegationAllowed({ project: owned, actorAgentId: org.organicLead, targetAgentId: org.buyer }))
      .rejects.toMatchObject({
        status: 422,
        details: { code: "team_delegation_requires_leader", teamLeaderAgentId: org.paidLead },
      });
    await expect(routing.assertTeamDelegationAllowed({
      project: { companyId: org.companyId, leadAgentId: null },
      actorAgentId: org.organicLead,
      targetAgentId: org.buyer,
    })).resolves.toBeNull();
  });

  it("returns a challenged task to the agent who handed it over", async () => {
    const org = await seedOrg();
    const routing = projectTaskRoutingService(db);
    const issue = { id: randomUUID(), companyId: org.companyId, createdByAgentId: org.ceo, createdByUserId: null };
    await logReassignment({
      companyId: org.companyId, issueId: issue.id, actorType: "agent", actorId: org.organicLead,
      toAgentId: org.paidLead, createdAt: at(1),
    });

    await expect(routing.resolveAssignmentChallenge({
      issue,
      project: { companyId: org.companyId, leadAgentId: org.organicLead },
      challengerAgentId: org.paidLead,
    })).resolves.toEqual({
      challengerAgentId: org.paidLead,
      handlerAgentId: org.organicLead,
      handlerUserId: null,
      handlerName: "Head of Organic Growth",
      handlerSource: "delegator",
    });
  });

  it("returns the task to the board user who assigned it", async () => {
    const org = await seedOrg();
    const routing = projectTaskRoutingService(db);
    const issue = { id: randomUUID(), companyId: org.companyId, createdByAgentId: null, createdByUserId: "creator" };
    await logReassignment({
      companyId: org.companyId, issueId: issue.id, actorType: "user", actorId: "board-user",
      toAgentId: org.paidLead, createdAt: at(1),
    });

    await expect(routing.resolveAssignmentChallenge({ issue, project: null, challengerAgentId: org.paidLead }))
      .resolves.toMatchObject({ handlerAgentId: null, handlerUserId: "board-user", handlerSource: "delegator" });
  });

  it("falls back to the creator, then the owner, then the challenger's manager", async () => {
    const org = await seedOrg();
    const routing = projectTaskRoutingService(db);
    const project = { companyId: org.companyId, leadAgentId: org.organicLead };

    const created = { id: randomUUID(), companyId: org.companyId, createdByAgentId: org.ceo, createdByUserId: null };
    await expect(routing.resolveAssignmentChallenge({ issue: created, project, challengerAgentId: org.paidLead }))
      .resolves.toMatchObject({ handlerAgentId: org.ceo, handlerSource: "delegator" });

    // The challenger assigned it to itself: not a delegation, go to the owner.
    const selfAssigned = { id: randomUUID(), companyId: org.companyId, createdByAgentId: org.paidLead, createdByUserId: null };
    await expect(routing.resolveAssignmentChallenge({ issue: selfAssigned, project, challengerAgentId: org.paidLead }))
      .resolves.toMatchObject({ handlerAgentId: org.organicLead, handlerSource: "project_owner" });

    // The owner challenges its own default: back to its manager.
    await expect(routing.resolveAssignmentChallenge({
      issue: { ...selfAssigned, id: randomUUID(), createdByAgentId: org.organicLead },
      project,
      challengerAgentId: org.organicLead,
    })).resolves.toMatchObject({ handlerAgentId: org.growthLead, handlerSource: "manager" });
  });

  it("skips a delegator who can no longer run", async () => {
    const org = await seedOrg();
    const routing = projectTaskRoutingService(db);
    const gone = await org.add("Former lead", org.growthLead, "terminated");
    const issue = { id: randomUUID(), companyId: org.companyId, createdByAgentId: null, createdByUserId: null };
    await logReassignment({
      companyId: org.companyId, issueId: issue.id, actorType: "agent", actorId: gone,
      toAgentId: org.paidLead, createdAt: at(1),
    });

    await expect(routing.resolveAssignmentChallenge({
      issue,
      project: { companyId: org.companyId, leadAgentId: org.organicLead },
      challengerAgentId: org.paidLead,
    })).resolves.toMatchObject({ handlerAgentId: org.organicLead, handlerSource: "project_owner" });
  });

  it("does not treat a challenge return as a delegation", async () => {
    const org = await seedOrg();
    const routing = projectTaskRoutingService(db);
    const issue = { id: randomUUID(), companyId: org.companyId, createdByAgentId: org.ceo, createdByUserId: null };
    // organicLead -> paidLead, paidLead challenges back to organicLead.
    await logReassignment({
      companyId: org.companyId, issueId: issue.id, actorType: "agent", actorId: org.organicLead,
      toAgentId: org.paidLead, createdAt: at(1),
    });
    await logReassignment({
      companyId: org.companyId, issueId: issue.id, actorType: "agent", actorId: org.paidLead,
      toAgentId: org.organicLead, kind: "challenge", createdAt: at(2),
      assignmentChallenge: { challengerAgentId: org.paidLead, handlerAgentId: org.organicLead, handlerUserId: null },
    });

    // If organicLead now challenges, it goes up to whoever gave it the task
    // (the creator), not back to paidLead.
    await expect(routing.resolveAssignmentChallenge({
      issue,
      project: { companyId: org.companyId, leadAgentId: org.organicLead },
      challengerAgentId: org.organicLead,
    })).resolves.toMatchObject({ handlerAgentId: org.ceo, handlerSource: "delegator" });
  });

  it("blocks the same challenge a second time", async () => {
    const org = await seedOrg();
    const routing = projectTaskRoutingService(db);
    const issue = { id: randomUUID(), companyId: org.companyId, createdByAgentId: null, createdByUserId: null };
    await logReassignment({
      companyId: org.companyId, issueId: issue.id, actorType: "agent", actorId: org.organicLead,
      toAgentId: org.paidLead, createdAt: at(1),
    });
    await logReassignment({
      companyId: org.companyId, issueId: issue.id, actorType: "agent", actorId: org.paidLead,
      toAgentId: org.organicLead, kind: "challenge", createdAt: at(2),
      assignmentChallenge: { challengerAgentId: org.paidLead, handlerAgentId: org.organicLead, handlerUserId: null },
    });
    // organicLead confirms and assigns it again.
    await logReassignment({
      companyId: org.companyId, issueId: issue.id, actorType: "agent", actorId: org.organicLead,
      toAgentId: org.paidLead, createdAt: at(3),
    });

    await expect(routing.resolveAssignmentChallenge({
      issue,
      project: { companyId: org.companyId, leadAgentId: org.organicLead },
      challengerAgentId: org.paidLead,
    })).rejects.toMatchObject({ status: 409, details: { code: "assignment_challenge_repeated" } });
  });

  it("refuses when nobody can take the task back", async () => {
    const org = await seedOrg();
    const routing = projectTaskRoutingService(db);
    const issue = { id: randomUUID(), companyId: org.companyId, createdByAgentId: org.ceo, createdByUserId: null };

    await expect(routing.resolveAssignmentChallenge({ issue, project: null, challengerAgentId: org.ceo }))
      .rejects.toMatchObject({ status: 409, details: { code: "assignment_challenge_no_handler" } });
  });

  it("does not read another company's history or agents", async () => {
    const org = await seedOrg();
    const other = await seedOrg();
    const routing = projectTaskRoutingService(db);
    const issueId = randomUUID();
    await logReassignment({
      companyId: other.companyId, issueId, actorType: "agent", actorId: other.organicLead,
      toAgentId: org.paidLead, createdAt: at(1),
    });

    await expect(routing.resolveAssignmentChallenge({
      issue: { id: issueId, companyId: org.companyId, createdByAgentId: null, createdByUserId: null },
      project: { companyId: org.companyId, leadAgentId: other.organicLead },
      challengerAgentId: org.paidLead,
    })).resolves.toMatchObject({ handlerAgentId: org.growthLead, handlerSource: "manager" });
  });
});
