import { randomUUID } from "node:crypto";
import express from "express";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, goals } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { goalRoutes } from "../routes/goals.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

type Actor = Express.Request["actor"];

// PEN-1059: goal status is written only by the owner, the owner's chain of
// command, or the board; ownerless goals are board-only. Goal parent/owner
// links must stay inside the goal's company.
describePostgres("goal status write permission and goal links", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  // ceo <- manager <- owner <- report; peer also reports to manager.
  const ceoId = randomUUID();
  const managerId = randomUUID();
  const ownerId = randomUUID();
  const peerId = randomUUID();
  const reportId = randomUUID();
  const foreignAgentId = randomUUID();
  const foreignGoalId = randomUUID();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-goal-status-authz-");
    db = createDb(database.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "Home", issuePrefix: "HOM" },
      { id: otherCompanyId, name: "Other", issuePrefix: "OTH" },
    ]);
    await db.insert(agents).values([
      { id: ceoId, companyId, name: "CEO", role: "ceo" },
      { id: managerId, companyId, name: "Manager", role: "engineer", reportsTo: ceoId },
      { id: ownerId, companyId, name: "Owner", role: "engineer", reportsTo: managerId },
      { id: peerId, companyId, name: "Peer", role: "engineer", reportsTo: managerId },
      { id: reportId, companyId, name: "Report", role: "engineer", reportsTo: ownerId },
      { id: foreignAgentId, companyId: otherCompanyId, name: "Foreign", role: "engineer" },
    ]);
    await db.insert(goals).values({ id: foreignGoalId, companyId: otherCompanyId, title: "Foreign goal", level: "company" });
  }, 60_000);
  afterAll(async () => { await database?.cleanup(); });

  const board: Actor = { type: "board", userId: "board-user", source: "local_implicit", isInstanceAdmin: true };
  const agent = (agentId: string, company = companyId): Actor => ({
    type: "agent", agentId, companyId: company, source: "agent_key",
  });

  function app(actor: Actor) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", goalRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function seedGoal(ownerAgentId: string | null) {
    const [goal] = await db.insert(goals)
      .values({ companyId, title: "Ship it", level: "team", status: "active", ownerAgentId })
      .returning();
    return goal!;
  }

  async function readStatus(goalId: string) {
    const [row] = await db.select({ status: goals.status }).from(goals).where(eq(goals.id, goalId));
    return row?.status;
  }

  async function deniedActivity(goalId: string) {
    return db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, goalId), eq(activityLog.action, "goal.status_update_denied")));
  }

  it.each([
    ["owner", () => agent(ownerId)],
    ["direct manager", () => agent(managerId)],
    ["skip-level manager", () => agent(ceoId)],
    ["board", () => board],
  ])("lets the %s change status", async (_label, actor) => {
    const goal = await seedGoal(ownerId);
    const res = await request(app(actor())).patch(`/api/goals/${goal.id}`).send({ status: "achieved" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await readStatus(goal.id)).toBe("achieved");
    expect(await deniedActivity(goal.id)).toHaveLength(0);
  });

  it.each([
    ["peer", peerId],
    ["direct report", reportId],
  ])("rejects a %s with 403, writes activity, and leaves the goal unchanged", async (_label, actorId) => {
    const goal = await seedGoal(ownerId);
    const res = await request(app(agent(actorId))).patch(`/api/goals/${goal.id}`).send({ status: "achieved", title: "Renamed" });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    const [row] = await db.select().from(goals).where(eq(goals.id, goal.id));
    expect(row).toMatchObject({ status: "active", title: "Ship it" });
    const denied = await deniedActivity(goal.id);
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({
      companyId,
      actorType: "agent",
      actorId,
      details: { requestedStatus: "achieved", currentStatus: "active", ownerAgentId: ownerId },
    });
  });

  it("hides the goal from another company's agent", async () => {
    const goal = await seedGoal(ownerId);
    const res = await request(app(agent(foreignAgentId, otherCompanyId))).patch(`/api/goals/${goal.id}`).send({ status: "achieved" });
    expect(res.status).toBe(404);
    expect(await readStatus(goal.id)).toBe("active");
  });

  it("makes an ownerless goal's status board-only", async () => {
    const goal = await seedGoal(null);
    for (const actorId of [ownerId, ceoId]) {
      const res = await request(app(agent(actorId))).patch(`/api/goals/${goal.id}`).send({ status: "cancelled" });
      expect(res.status).toBe(403);
    }
    expect(await deniedActivity(goal.id)).toHaveLength(2);
    const res = await request(app(board)).patch(`/api/goals/${goal.id}`).send({ status: "cancelled" });
    expect(res.status).toBe(200);
    expect(await readStatus(goal.id)).toBe("cancelled");
  });

  it("leaves non-status fields writable by any same-company agent", async () => {
    const goal = await seedGoal(ownerId);
    const res = await request(app(agent(peerId))).patch(`/api/goals/${goal.id}`).send({ progressPct: 40, statusNote: "on track" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ progressPct: 40, statusNote: "on track", status: "active" });
  });

  it("judges status permission by the current owner, not one set in the same request", async () => {
    const goal = await seedGoal(ownerId);
    const res = await request(app(agent(peerId))).patch(`/api/goals/${goal.id}`).send({ ownerAgentId: peerId, status: "achieved" });
    expect(res.status).toBe(403);
    const [row] = await db.select().from(goals).where(eq(goals.id, goal.id));
    expect(row).toMatchObject({ status: "active", ownerAgentId: ownerId });
  });

  it("rejects another company's parent or owner on create with 422", async () => {
    for (const body of [{ parentId: foreignGoalId }, { ownerAgentId: foreignAgentId }]) {
      const res = await request(app(board)).post(`/api/companies/${companyId}/goals`).send({ title: "Smuggled", ...body });
      expect(res.status, JSON.stringify(res.body)).toBe(422);
    }
    const rows = await db.select().from(goals).where(eq(goals.title, "Smuggled"));
    expect(rows).toHaveLength(0);
  });

  it("rejects another company's parent or owner on update with 422", async () => {
    const goal = await seedGoal(ownerId);
    for (const body of [{ parentId: foreignGoalId }, { ownerAgentId: foreignAgentId }]) {
      const res = await request(app(board)).patch(`/api/goals/${goal.id}`).send(body);
      expect(res.status, JSON.stringify(res.body)).toBe(422);
    }
    const [row] = await db.select().from(goals).where(eq(goals.id, goal.id));
    expect(row).toMatchObject({ parentId: null, ownerAgentId: ownerId });
  });

  it("accepts own-company parent and owner links", async () => {
    const parent = await seedGoal(null);
    const res = await request(app(board)).post(`/api/companies/${companyId}/goals`)
      .send({ title: "Child", parentId: parent.id, ownerAgentId: peerId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ parentId: parent.id, ownerAgentId: peerId });
  });
});
