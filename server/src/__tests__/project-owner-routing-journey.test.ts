import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companyMemberships,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
  principalPermissionGrants,
  projects,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { callProjectTool } from "../services/project-tools.js";
import { getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";
import { startRunnerApiTestServer } from "./helpers/runner-api-server.js";

/**
 * PEN-1387 end-to-end journeys over the real routes, services and database,
 * one isolated test company per journey. Covers every task entry point agents
 * use (HTTP create, native create_task / reassign_task, the MCP create_task
 * tool, PATCH on a subtask that inherits its project) and the challenge flow
 * both when the challenger can return the task and when it cannot.
 */
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("project owner routing journeys", () => {
  let server: Awaited<ReturnType<typeof startRunnerApiTestServer>>;
  const originalSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
  beforeAll(async () => {
    process.env.PAPERCLIP_AGENT_JWT_SECRET = randomUUID();
    server = await startRunnerApiTestServer();
  }, 60_000);
  afterAll(async () => {
    await server?.close();
    if (originalSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    else process.env.PAPERCLIP_AGENT_JWT_SECRET = originalSecret;
  });

  // ceo ── growthLead ─┬─ organicLead (project owner) ── analyst (fixture agent)
  //                    └─ paidLead ── buyer
  async function seedOrg(options: { protectedOwner?: boolean } = {}) {
    const f = await server.fixture({ disableWakeOnDemand: true });
    const add = async (name: string, reportsTo: string | null, permissions: Record<string, unknown> = {}) => {
      const id = randomUUID();
      await server.db.insert(agents).values({
        id, companyId: f.companyId, name, reportsTo, permissions, status: "idle", adapterType: "paperclip_runner",
        adapterConfig: { provider: "codex" }, runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
      });
      return id;
    };
    const ceo = await add("CEO", null);
    const growthLead = await add("Head of Growth", ceo);
    const organicLead = await add(
      "Head of Organic Growth",
      growthLead,
      options.protectedOwner ? { authorizationPolicy: { assignmentPolicy: { mode: "protected" } } } : {},
    );
    const paidLead = await add("Head of Paid Growth", growthLead);
    const buyer = await add("Buyer", paidLead);
    const analyst = f.agentId;
    await server.db.update(agents).set({ reportsTo: organicLead }).where(eq(agents.id, analyst));
    await server.db.update(projects).set({ leadAgentId: organicLead }).where(eq(projects.id, f.projectId));
    // New standard agents get a self-rooted subtree grant; give it to everyone
    // so the protected owner case exercises scoped assignment, not a missing grant.
    for (const agentId of [ceo, growthLead, organicLead, paidLead, buyer, analyst]) {
      await server.db.insert(companyMemberships).values({
        companyId: f.companyId, principalType: "agent", principalId: agentId, status: "active",
      });
      await server.db.insert(principalPermissionGrants).values({
        companyId: f.companyId, principalType: "agent", principalId: agentId,
        permissionKey: "tasks:assign_scope", scope: { subtreeRootAgentId: agentId },
      });
    }
    return { f, ceo, growthLead, organicLead, paidLead, buyer, analyst };
  }

  /** A running heartbeat for `agentId` on `issueId` and a token for it. */
  async function tokenFor(f: { companyId: string }, agentId: string, issueId: string) {
    const runId = randomUUID();
    await server.db.insert(heartbeatRuns).values({
      id: runId, companyId: f.companyId, agentId, status: "running", invocationSource: "assignment",
      triggerDetail: "system", contextSnapshot: { issueId },
    });
    return createLocalAgentJwt(agentId, f.companyId, "paperclip_runner", runId, null)!;
  }

  async function api(token: string, method: string, path: string, body?: unknown) {
    const response = await fetch(`${server.apiUrl}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  }

  async function addTask(f: { companyId: string; projectId: string }, input: {
    assigneeAgentId: string;
    createdByAgentId?: string | null;
    parentId?: string | null;
    projectId?: string | null;
    status?: string;
  }) {
    const [row] = await server.db.insert(issues).values({
      companyId: f.companyId,
      projectId: input.projectId === undefined ? f.projectId : input.projectId,
      parentId: input.parentId ?? null,
      title: `Task ${randomUUID().slice(0, 6)}`,
      status: input.status ?? "todo",
      assigneeAgentId: input.assigneeAgentId,
      createdByAgentId: input.createdByAgentId ?? null,
    }).returning();
    return row!;
  }

  const taskRow = async (id: string) =>
    (await server.db.select().from(issues).where(eq(issues.id, id)))[0]!;
  const activityFor = async (issueId: string, action: string) =>
    server.db.select().from(activityLog).where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, action)));

  it("HTTP create: a task without an assignee goes to the project owner; explicit choices are kept", async () => {
    const org = await seedOrg();
    const token = await tokenFor(org.f, org.analyst, org.f.issueId);

    const defaulted = await api(token, "POST", `/companies/${org.f.companyId}/issues`, {
      title: "Write the share copy", projectId: org.f.projectId,
    });
    expect(defaulted.status, JSON.stringify(defaulted.body)).toBe(201);
    expect(defaulted.body).toMatchObject({ assigneeAgentId: org.organicLead, status: "todo" });
    const [created] = await activityFor(defaulted.body.id, "issue.created");
    expect(created?.details).toMatchObject({ assigneeDefaultedFrom: "project_owner" });

    const unassigned = await api(token, "POST", `/companies/${org.f.companyId}/issues`, {
      title: "Park this idea", projectId: org.f.projectId, assigneeAgentId: null,
    });
    expect(unassigned.status).toBe(201);
    expect(unassigned.body).toMatchObject({ assigneeAgentId: null, status: "backlog" });

    const crossTeam = await api(token, "POST", `/companies/${org.f.companyId}/issues`, {
      title: "Buy ads", projectId: org.f.projectId, assigneeAgentId: org.buyer,
    });
    expect(crossTeam.status).toBe(422);
    expect(crossTeam.body.details).toMatchObject({ code: "team_delegation_requires_leader", teamLeaderAgentId: org.paidLead });
  });

  it("native create_task: omitted or null assignee goes to the owner; explicit agents follow the team rule", async () => {
    const org = await seedOrg();
    const call = (args: Record<string, unknown>) =>
      org.f.authority.execute({ tool: "create_task", callId: randomUUID(), arguments: { idempotencyKey: randomUUID(), ...args } }) as Promise<any>;

    const omitted = await call({ title: "Draft the share card" });
    expect(omitted.task).toMatchObject({ assigneeActorId: org.organicLead, status: "todo" });
    const [created] = await activityFor(omitted.task.id, "issue.created");
    expect(created?.details).toMatchObject({ assigneeDefaultedFrom: "project_owner" });

    const nulled = await call({ title: "Draft the share card v2", assigneeActorId: null });
    expect(nulled.task.assigneeActorId).toBe(org.organicLead);

    const self = await call({ title: "I'll do this one", assigneeActorId: org.analyst });
    expect(self.task.assigneeActorId).toBe(org.analyst);

    const leader = await call({ title: "Paid placement", assigneeActorId: org.paidLead });
    expect(leader.task.assigneeActorId).toBe(org.paidLead);

    await expect(call({ title: "Skip the leader", assigneeActorId: org.buyer }))
      .rejects.toMatchObject({ status: 422 });

    // Without an owner the caller keeps the task, as before.
    await server.db.update(projects).set({ leadAgentId: null }).where(eq(projects.id, org.f.projectId));
    const noOwner = await call({ title: "No owner yet" });
    expect(noOwner.task.assigneeActorId).toBe(org.analyst);
  });

  it("native reassign_task: the team rule applies to tasks in a project with an owner", async () => {
    const org = await seedOrg();
    const target = await addTask(org.f, { assigneeAgentId: org.analyst, createdByAgentId: org.organicLead });
    const reassign = (assigneeActorId: string) => org.f.authority.execute({
      tool: "reassign_task", callId: randomUUID(), arguments: {
        idempotencyKey: randomUUID(), taskId: target.id, assigneeActorId, reason: "Better fit",
        expectedAssigneeActorId: org.analyst, expectedAssigneeUserId: null, expectedStatusVersion: target.statusVersion,
      },
    });
    await expect(reassign(org.buyer)).rejects.toMatchObject({ status: 422 });
    expect((await taskRow(target.id)).assigneeAgentId).toBe(org.analyst);
    await reassign(org.paidLead);
    expect((await taskRow(target.id)).assigneeAgentId).toBe(org.paidLead);
  });

  it("MCP create_task: no assignee goes to the owner, else to the caller; it no longer forces the caller", async () => {
    const org = await seedOrg();
    const token = createLocalAgentJwt(org.analyst, org.f.companyId, "paperclip_runner", org.f.runId, null)!;
    const tool = (args: Record<string, unknown>) => callProjectTool({
      name: "create_task", arguments: { idempotencyKey: randomUUID(), ...args }, apiUrl: server.apiUrl, token,
      companyId: org.f.companyId, issueId: org.f.issueId, agentId: org.analyst, conversation: false,
    });

    expect(await tool({ title: "Owner by default", projectId: org.f.projectId }))
      .toMatchObject({ assigneeAgentId: org.organicLead, status: "todo" });
    expect(await tool({ title: "Explicit self", projectId: org.f.projectId, assigneeActorId: org.analyst }))
      .toMatchObject({ assigneeAgentId: org.analyst });
    const [otherProject] = await server.db.insert(projects).values({ companyId: org.f.companyId, name: "No owner" }).returning();
    expect(await tool({ title: "Caller fallback", projectId: otherProject!.id }))
      .toMatchObject({ assigneeAgentId: org.analyst, status: "todo" });
  });

  it("PATCH: a subtask without its own project follows its parent's project rules", async () => {
    const org = await seedOrg();
    const parent = await addTask(org.f, { assigneeAgentId: org.organicLead });
    const child = await addTask(org.f, { assigneeAgentId: org.analyst, parentId: parent.id, projectId: null });
    expect(child.projectId).toBeNull();
    const token = await tokenFor(org.f, org.analyst, child.id);

    const skip = await api(token, "PATCH", `/issues/${child.id}`, { assigneeAgentId: org.buyer });
    expect(skip.status, JSON.stringify(skip.body)).toBe(422);
    expect(skip.body.details).toMatchObject({ code: "team_delegation_requires_leader" });
    const viaLeader = await api(token, "PATCH", `/issues/${child.id}`, { assigneeAgentId: org.paidLead });
    expect(viaLeader.status, JSON.stringify(viaLeader.body)).toBe(200);
  });

  it("a receiving leader can hand the task back to the ordinary member who sent it", async () => {
    const org = await seedOrg();
    const task = await addTask(org.f, { assigneeAgentId: org.analyst, createdByAgentId: org.organicLead });
    const analystToken = await tokenFor(org.f, org.analyst, task.id);
    const sent = await api(analystToken, "PATCH", `/issues/${task.id}`, { assigneeAgentId: org.paidLead });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);

    const leaderToken = await tokenFor(org.f, org.paidLead, task.id);
    const back = await api(leaderToken, "PATCH", `/issues/${task.id}`, { assigneeAgentId: org.analyst });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect((await taskRow(task.id)).assigneeAgentId).toBe(org.analyst);
  });

  it("challenge, direct: the task goes back to the owner who delegated it, with the reason on record", async () => {
    const org = await seedOrg();
    const task = await addTask(org.f, { assigneeAgentId: org.organicLead, createdByAgentId: org.growthLead });
    const ownerToken = await tokenFor(org.f, org.organicLead, task.id);
    expect((await api(ownerToken, "PATCH", `/issues/${task.id}`, { assigneeAgentId: org.paidLead })).status).toBe(200);

    const leaderToken = await tokenFor(org.f, org.paidLead, task.id);
    const challenged = await api(leaderToken, "PATCH", `/issues/${task.id}`, {
      challengeAssignment: true, reassignReason: "Organic share copy is not a paid channel.",
    });
    expect(challenged.status, JSON.stringify(challenged.body)).toBe(200);
    expect(challenged.body).toMatchObject({ assigneeAgentId: org.organicLead, status: "todo" });
    const updates = await activityFor(task.id, "issue.updated");
    expect(updates.map((row) => row.details)).toContainEqual(expect.objectContaining({
      reassignment: expect.objectContaining({ kind: "challenge", toAgentId: org.organicLead }),
      assignmentChallenge: expect.objectContaining({ mode: "direct", handlerSource: "delegator" }),
    }));

    // The owner insists; a second challenge to the same person is refused.
    expect((await api(ownerToken, "PATCH", `/issues/${task.id}`, { assigneeAgentId: org.paidLead })).status).toBe(200);
    const again = await api(leaderToken, "PATCH", `/issues/${task.id}`, {
      challengeAssignment: true, reassignReason: "Still not ours.",
    });
    expect(again.status).toBe(409);
    expect(again.body.details).toMatchObject({ code: "assignment_challenge_repeated" });
    expect((await taskRow(task.id)).assigneeAgentId).toBe(org.paidLead);
  });

  it("challenge, request: without permission to assign the owner the task stays put and the owner decides", async () => {
    const org = await seedOrg({ protectedOwner: true });
    const task = await addTask(org.f, { assigneeAgentId: org.paidLead, createdByAgentId: org.organicLead, status: "in_progress" });
    const leaderToken = await tokenFor(org.f, org.paidLead, task.id);

    // A plain reassignment to the protected owner is a 403 for this leader...
    const plain = await api(leaderToken, "PATCH", `/issues/${task.id}`, { assigneeAgentId: org.organicLead });
    expect(plain.status).toBe(403);
    // ...so the challenge asks instead of moving the task.
    const challenged = await api(leaderToken, "PATCH", `/issues/${task.id}`, {
      challengeAssignment: true, reassignReason: "Needs organic channel data we do not have.",
    });
    expect(challenged.status, JSON.stringify(challenged.body)).toBe(200);
    expect(challenged.body).toMatchObject({ assigneeAgentId: org.paidLead, status: "blocked" });
    const [interaction] = await server.db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, task.id));
    expect(interaction).toMatchObject({
      kind: "request_confirmation", status: "pending", addresseeAgentId: org.organicLead,
      createdByAgentId: org.paidLead, continuationPolicy: "wake_assignee",
    });
    const [record] = await activityFor(task.id, "issue.assignment_challenged");
    expect(record?.details).toMatchObject({
      assignmentChallenge: {
        mode: "request", handlerAgentId: org.organicLead, interactionId: interaction!.id,
        reason: "Needs organic channel data we do not have.",
      },
    });
    // The pending request counts: the same challenge cannot be sent twice.
    const again = await api(leaderToken, "PATCH", `/issues/${task.id}`, {
      challengeAssignment: true, reassignReason: "Again.",
    });
    expect(again.status).toBe(409);

    // The owner accepts and the task moves to them under their own grant.
    const ownerToken = await tokenFor(org.f, org.organicLead, task.id);
    const accepted = await api(ownerToken, "POST", `/issues/${task.id}/interactions/${interaction!.id}/accept`, {});
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(await taskRow(task.id)).toMatchObject({ assigneeAgentId: org.organicLead, status: "todo" });
    const updates = await activityFor(task.id, "issue.updated");
    expect(updates.map((row) => row.details)).toContainEqual(expect.objectContaining({
      source: "assignment_challenge_accept",
      assignmentChallenge: expect.objectContaining({ outcome: "accepted", challengerAgentId: org.paidLead }),
    }));
  });

  it("challenge, request rejected: the challenger keeps the task and cannot challenge the same owner again", async () => {
    const org = await seedOrg({ protectedOwner: true });
    const task = await addTask(org.f, { assigneeAgentId: org.paidLead, createdByAgentId: org.organicLead, status: "in_progress" });
    const leaderToken = await tokenFor(org.f, org.paidLead, task.id);
    expect((await api(leaderToken, "PATCH", `/issues/${task.id}`, {
      challengeAssignment: true, reassignReason: "Not our channel.",
    })).status).toBe(200);
    const [interaction] = await server.db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, task.id));

    const ownerToken = await tokenFor(org.f, org.organicLead, task.id);
    const rejected = await api(ownerToken, "POST", `/issues/${task.id}/interactions/${interaction!.id}/reject`, {
      reason: "Paid owns the landing page budget; please do it.",
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect((await taskRow(task.id)).assigneeAgentId).toBe(org.paidLead);
    const again = await api(leaderToken, "PATCH", `/issues/${task.id}`, {
      challengeAssignment: true, reassignReason: "Asking once more.",
    });
    expect(again.status).toBe(409);
    expect(again.body.details).toMatchObject({ code: "assignment_challenge_repeated" });
  });

  it("challenge during an active review stage keeps the stage, status and assignee", async () => {
    const org = await seedOrg();
    const stageId = randomUUID();
    const task = await addTask(org.f, { assigneeAgentId: org.paidLead, createdByAgentId: org.organicLead, status: "in_review" });
    const executionState = {
      status: "pending", currentStageId: stageId, currentStageIndex: 0, currentStageType: "review",
      currentParticipant: { type: "agent", agentId: org.paidLead, userId: null },
      returnAssignee: { type: "agent", agentId: org.analyst, userId: null },
      reviewRequest: null, completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null, changesRequestedCount: 0,
    };
    await server.db.update(issues).set({
      executionPolicy: {
        mode: "normal", commentRequired: true,
        stages: [{ id: stageId, type: "review", approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "agent", agentId: org.paidLead }] }],
      },
      executionState,
    }).where(eq(issues.id, task.id));
    const leaderToken = await tokenFor(org.f, org.paidLead, task.id);

    const challenged = await api(leaderToken, "PATCH", `/issues/${task.id}`, {
      challengeAssignment: true, reassignReason: "I am not the right reviewer for organic copy.",
    });
    expect(challenged.status, JSON.stringify(challenged.body)).toBe(200);
    const after = await taskRow(task.id);
    expect(after).toMatchObject({ assigneeAgentId: org.paidLead, status: "in_review" });
    expect(after.executionState).toMatchObject({ status: "pending", currentStageId: stageId });
    const [record] = await activityFor(task.id, "issue.assignment_challenged");
    expect(record?.details).toMatchObject({ assignmentChallenge: { mode: "request", reviewStageActive: true } });

    // Accepting records the owner's answer but does not move a task out of review.
    const [interaction] = await server.db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.issueId, task.id));
    const ownerToken = await tokenFor(org.f, org.organicLead, task.id);
    const accepted = await api(ownerToken, "POST", `/issues/${task.id}/interactions/${interaction!.id}/accept`, {});
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(await taskRow(task.id)).toMatchObject({ assigneeAgentId: org.paidLead, status: "in_review" });
  });
  it("native create_task does not hand a subtask back to an owner who delegated the parent", async () => {
    const org = await seedOrg();
    // The owner created the task the analyst is working on.
    await server.db.update(issues).set({ createdByAgentId: org.organicLead }).where(eq(issues.id, org.f.issueId));
    const native = await org.f.authority.execute({
      tool: "create_task", callId: randomUUID(), arguments: { idempotencyKey: randomUUID(), title: "Split my own work" },
    }) as any;
    expect(native.task.assigneeActorId).toBe(org.analyst);

    const token = createLocalAgentJwt(org.analyst, org.f.companyId, "paperclip_runner", org.f.runId, null)!;
    const mcp = await callProjectTool({
      name: "create_task", arguments: { idempotencyKey: randomUUID(), title: "Split my own work via MCP" },
      apiUrl: server.apiUrl, token, companyId: org.f.companyId, issueId: org.f.issueId, agentId: org.analyst, conversation: false,
    });
    expect(mcp.assigneeAgentId).toBe(org.analyst);
  });

  it("a request with a forged challenge key does not move the task when accepted", async () => {
    const org = await seedOrg();
    const task = await addTask(org.f, { assigneeAgentId: org.paidLead, createdByAgentId: org.organicLead, status: "in_progress" });
    const leaderToken = await tokenFor(org.f, org.paidLead, task.id);
    const forged = await api(leaderToken, "POST", `/issues/${task.id}/interactions`, {
      kind: "request_confirmation",
      idempotencyKey: `assignment-challenge:${task.id}:${org.paidLead}:agent:${org.organicLead}`,
      addresseeAgentId: org.organicLead,
      continuationPolicy: "wake_assignee",
      payload: { version: 1, prompt: "Take it back?" },
    });
    expect(forged.status, JSON.stringify(forged.body)).toBe(201);

    const ownerToken = await tokenFor(org.f, org.organicLead, task.id);
    const accepted = await api(ownerToken, "POST", `/issues/${task.id}/interactions/${forged.body.id}/accept`, {});
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect((await taskRow(task.id)).assigneeAgentId).toBe(org.paidLead);
  });
});

// A person may answer a request addressed to an agent. The task must still go
// to the handler the request named, not to the person who clicked accept.
(support.supported ? describe : describe.skip)("challenge request accepted by a board user", () => {
  let server: Awaited<ReturnType<typeof startRunnerApiTestServer>>;
  const originalSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
  beforeAll(async () => {
    process.env.PAPERCLIP_AGENT_JWT_SECRET = randomUUID();
    server = await startRunnerApiTestServer({ deploymentMode: "local_trusted" });
  }, 60_000);
  afterAll(async () => {
    await server?.close();
    if (originalSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    else process.env.PAPERCLIP_AGENT_JWT_SECRET = originalSecret;
  });

  it("hands the task to the addressed handler", async () => {
    const f = await server.fixture({ disableWakeOnDemand: true });
    const add = async (name: string, reportsTo: string | null, permissions: Record<string, unknown> = {}) => {
      const id = randomUUID();
      await server.db.insert(agents).values({
        id, companyId: f.companyId, name, reportsTo, permissions, status: "idle", adapterType: "paperclip_runner",
        adapterConfig: { provider: "codex" }, runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
      });
      await server.db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "agent", principalId: id, status: "active" });
      await server.db.insert(principalPermissionGrants).values({
        companyId: f.companyId, principalType: "agent", principalId: id,
        permissionKey: "tasks:assign_scope", scope: { subtreeRootAgentId: id },
      });
      return id;
    };
    const ceo = await add("CEO", null);
    const owner = await add("Head of Organic Growth", ceo, { authorizationPolicy: { assignmentPolicy: { mode: "protected" } } });
    const leader = await add("Head of Paid Growth", ceo);
    await server.db.update(projects).set({ leadAgentId: owner }).where(eq(projects.id, f.projectId));
    const [task] = await server.db.insert(issues).values({
      companyId: f.companyId, projectId: f.projectId, title: "Landing page copy", status: "in_progress",
      assigneeAgentId: leader, createdByAgentId: owner,
    }).returning();
    const runId = randomUUID();
    await server.db.insert(heartbeatRuns).values({
      id: runId, companyId: f.companyId, agentId: leader, status: "running", invocationSource: "assignment",
      triggerDetail: "system", contextSnapshot: { issueId: task!.id },
    });
    const token = createLocalAgentJwt(leader, f.companyId, "paperclip_runner", runId, null)!;
    const challenged = await fetch(`${server.apiUrl}/api/issues/${task!.id}`, {
      method: "PATCH", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ challengeAssignment: true, reassignReason: "Organic owns this copy." }),
    });
    expect(challenged.status, await challenged.clone().text()).toBe(200);
    const [interaction] = await server.db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, task!.id));
    expect(interaction).toMatchObject({ addresseeAgentId: owner, status: "pending" });

    // No Authorization header: the local board user answers for the owner.
    const accepted = await fetch(`${server.apiUrl}/api/issues/${task!.id}/interactions/${interaction!.id}/accept`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    const [after] = await server.db.select().from(issues).where(eq(issues.id, task!.id));
    expect(after).toMatchObject({ assigneeAgentId: owner, assigneeUserId: null, status: "todo" });
  });
});
