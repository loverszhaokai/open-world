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

// PEN-1102: changing a goal's owner and deleting a goal pass the same gate as
// status (board, current owner, owner's chain of command; ownerless goals are
// board-only). Terminated agents are skipped in the chain without cutting it.
describePostgres("goal owner and delete permission", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID();
  // ceo <- manager <- owner <- report; peer also reports to manager.
  // ceo <- goneManager(terminated) <- orphanOwner; goneOwner(terminated) reports to manager.
  const ceoId = randomUUID();
  const managerId = randomUUID();
  const ownerId = randomUUID();
  const peerId = randomUUID();
  const reportId = randomUUID();
  const goneManagerId = randomUUID();
  const orphanOwnerId = randomUUID();
  const goneOwnerId = randomUUID();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-goal-owner-authz-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Home", issuePrefix: "HOM" });
    await db.insert(agents).values([
      { id: ceoId, companyId, name: "CEO", role: "ceo" },
      { id: managerId, companyId, name: "Manager", role: "engineer", reportsTo: ceoId },
      { id: ownerId, companyId, name: "Owner", role: "engineer", reportsTo: managerId },
      { id: peerId, companyId, name: "Peer", role: "engineer", reportsTo: managerId },
      { id: reportId, companyId, name: "Report", role: "engineer", reportsTo: ownerId },
      { id: goneManagerId, companyId, name: "Gone manager", role: "engineer", reportsTo: ceoId, status: "terminated" },
      { id: orphanOwnerId, companyId, name: "Orphan owner", role: "engineer", reportsTo: goneManagerId },
      { id: goneOwnerId, companyId, name: "Gone owner", role: "engineer", reportsTo: managerId, status: "terminated" },
    ]);
  }, 60_000);
  afterAll(async () => { await database?.cleanup(); });

  const board: Actor = { type: "board", userId: "board-user", source: "local_implicit", isInstanceAdmin: true };
  const agent = (agentId: string): Actor => ({ type: "agent", agentId, companyId, source: "agent_key" });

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

  async function readGoal(goalId: string) {
    const [row] = await db.select().from(goals).where(eq(goals.id, goalId));
    return row ?? null;
  }

  async function activity(goalId: string, action: string) {
    return db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, goalId), eq(activityLog.action, action)));
  }

  describe("owner changes", () => {
    it.each([
      ["owner", () => agent(ownerId)],
      ["direct manager", () => agent(managerId)],
      ["skip-level manager", () => agent(ceoId)],
      ["board", () => board],
    ])("lets the %s reassign the owner", async (_label, actor) => {
      const goal = await seedGoal(ownerId);
      const res = await request(app(actor())).patch(`/api/goals/${goal.id}`).send({ ownerAgentId: peerId });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await readGoal(goal.id))?.ownerAgentId).toBe(peerId);
      expect(await activity(goal.id, "goal.owner_update_denied")).toHaveLength(0);
    });

    it.each([
      ["claims it for themselves", { ownerAgentId: peerId }],
      ["hands it to someone else", { ownerAgentId: reportId }],
      ["clears it", { ownerAgentId: null }],
    ])("rejects a peer who %s with 403, writes activity, and leaves the goal unchanged", async (_label, body) => {
      const goal = await seedGoal(ownerId);
      const res = await request(app(agent(peerId))).patch(`/api/goals/${goal.id}`).send({ ...body, title: "Renamed" });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(await readGoal(goal.id)).toMatchObject({ ownerAgentId: ownerId, title: "Ship it" });
      const denied = await activity(goal.id, "goal.owner_update_denied");
      expect(denied).toHaveLength(1);
      expect(denied[0]).toMatchObject({
        companyId,
        actorType: "agent",
        actorId: peerId,
        details: { requestedOwnerAgentId: body.ownerAgentId, currentOwnerAgentId: ownerId },
      });
    });

    it("rejects a direct report reassigning their manager's goal", async () => {
      const goal = await seedGoal(ownerId);
      const res = await request(app(agent(reportId))).patch(`/api/goals/${goal.id}`).send({ ownerAgentId: reportId });
      expect(res.status).toBe(403);
      expect((await readGoal(goal.id))?.ownerAgentId).toBe(ownerId);
    });

    it("lets only the board assign an owner to an ownerless goal", async () => {
      const goal = await seedGoal(null);
      for (const actorId of [peerId, ceoId]) {
        const res = await request(app(agent(actorId))).patch(`/api/goals/${goal.id}`).send({ ownerAgentId: actorId });
        expect(res.status).toBe(403);
      }
      expect(await activity(goal.id, "goal.owner_update_denied")).toHaveLength(2);
      expect((await readGoal(goal.id))?.ownerAgentId).toBeNull();
      const res = await request(app(board)).patch(`/api/goals/${goal.id}`).send({ ownerAgentId: peerId });
      expect(res.status).toBe(200);
      expect((await readGoal(goal.id))?.ownerAgentId).toBe(peerId);
    });

    it("rejects claiming the owner and changing status in one request, writing neither", async () => {
      const goal = await seedGoal(ownerId);
      const res = await request(app(agent(peerId))).patch(`/api/goals/${goal.id}`)
        .send({ ownerAgentId: peerId, status: "achieved" });
      expect(res.status).toBe(403);
      expect(await readGoal(goal.id)).toMatchObject({ ownerAgentId: ownerId, status: "active" });
      expect(await activity(goal.id, "goal.owner_update_denied")).toHaveLength(1);
      expect(await activity(goal.id, "goal.status_update_denied")).toHaveLength(1);
    });

    it("treats re-sending the current owner as no owner change", async () => {
      const goal = await seedGoal(ownerId);
      const res = await request(app(agent(peerId))).patch(`/api/goals/${goal.id}`)
        .send({ ownerAgentId: ownerId, progressPct: 30 });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ ownerAgentId: ownerId, progressPct: 30 });
      expect(await activity(goal.id, "goal.owner_update_denied")).toHaveLength(0);
    });

    it("treats null to null on an ownerless goal as no owner change", async () => {
      const goal = await seedGoal(null);
      const res = await request(app(agent(peerId))).patch(`/api/goals/${goal.id}`)
        .send({ ownerAgentId: null, progressPct: 30 });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await activity(goal.id, "goal.owner_update_denied")).toHaveLength(0);
    });

    it("still gates status when the owner is re-sent unchanged", async () => {
      const goal = await seedGoal(ownerId);
      const res = await request(app(agent(peerId))).patch(`/api/goals/${goal.id}`)
        .send({ ownerAgentId: ownerId, status: "achieved" });
      expect(res.status).toBe(403);
      expect((await readGoal(goal.id))?.status).toBe("active");
      expect(await activity(goal.id, "goal.status_update_denied")).toHaveLength(1);
      expect(await activity(goal.id, "goal.owner_update_denied")).toHaveLength(0);
    });

    it("leaves other fields writable by any same-company agent", async () => {
      const goal = await seedGoal(ownerId);
      const res = await request(app(agent(peerId))).patch(`/api/goals/${goal.id}`).send({ title: "Renamed" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ title: "Renamed", ownerAgentId: ownerId });
    });
  });

  describe("terminated agents in the chain", () => {
    it("skips a terminated middle manager but keeps the active manager above", async () => {
      const goal = await seedGoal(orphanOwnerId);
      const ceo = await request(app(agent(ceoId))).patch(`/api/goals/${goal.id}`).send({ status: "achieved" });
      expect(ceo.status, JSON.stringify(ceo.body)).toBe(200);
      const gone = await request(app(agent(goneManagerId))).patch(`/api/goals/${goal.id}`).send({ ownerAgentId: goneManagerId });
      expect(gone.status).toBe(403);
      expect((await readGoal(goal.id))?.ownerAgentId).toBe(orphanOwnerId);
    });

    it("gives a terminated owner no authority but keeps their managers'", async () => {
      const goal = await seedGoal(goneOwnerId);
      const gone = await request(app(agent(goneOwnerId))).patch(`/api/goals/${goal.id}`).send({ status: "cancelled" });
      expect(gone.status).toBe(403);
      const manager = await request(app(agent(managerId))).patch(`/api/goals/${goal.id}`).send({ ownerAgentId: ownerId });
      expect(manager.status, JSON.stringify(manager.body)).toBe(200);
      expect((await readGoal(goal.id))?.ownerAgentId).toBe(ownerId);
    });
  });

  describe("delete", () => {
    it.each([
      ["owner", () => agent(ownerId)],
      ["direct manager", () => agent(managerId)],
      ["skip-level manager", () => agent(ceoId)],
      ["board", () => board],
    ])("lets the %s delete the goal", async (_label, actor) => {
      const goal = await seedGoal(ownerId);
      const res = await request(app(actor())).delete(`/api/goals/${goal.id}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await readGoal(goal.id)).toBeNull();
      expect(await activity(goal.id, "goal.deleted")).toHaveLength(1);
    });

    it.each([
      ["peer", peerId],
      ["direct report", reportId],
    ])("rejects a %s with 403, writes activity, and keeps the goal", async (_label, actorId) => {
      const goal = await seedGoal(ownerId);
      const res = await request(app(agent(actorId))).delete(`/api/goals/${goal.id}`);
      expect(res.status).toBe(403);
      expect(await readGoal(goal.id)).not.toBeNull();
      const denied = await activity(goal.id, "goal.delete_denied");
      expect(denied).toHaveLength(1);
      expect(denied[0]).toMatchObject({ actorType: "agent", actorId, details: { ownerAgentId: ownerId } });
    });

    it("makes an ownerless goal board-only to delete", async () => {
      const goal = await seedGoal(null);
      const res = await request(app(agent(ceoId))).delete(`/api/goals/${goal.id}`);
      expect(res.status).toBe(403);
      expect(await readGoal(goal.id)).not.toBeNull();
      const ok = await request(app(board)).delete(`/api/goals/${goal.id}`);
      expect(ok.status).toBe(200);
      expect(await readGoal(goal.id)).toBeNull();
    });
  });
});
