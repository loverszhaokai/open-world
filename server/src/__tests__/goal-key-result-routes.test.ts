import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, goals } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { goalRoutes } from "../routes/goals.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping goal key-result route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type Db = ReturnType<typeof createDb>;

function createApp(db: Db, actor: Express.Request["actor"]) {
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

describeEmbeddedPostgres("goal key-result fields over the API", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let prefixCounter = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-goal-key-result-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(goals);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    prefixCounter += 1;
    const [company] = await db
      .insert(companies)
      .values({ name: "KR Co", issuePrefix: `KR${prefixCounter}` })
      .returning();
    const [agent] = await db
      .insert(agents)
      .values({ companyId: company.id, name: "Owner", role: "engineer" })
      .returning();
    const [goal] = await db
      .insert(goals)
      .values({ companyId: company.id, title: "KR1", level: "task", status: "active" })
      .returning();
    const actor: Express.Request["actor"] = {
      type: "agent",
      agentId: agent.id,
      companyId: company.id,
      source: "agent_key",
    };
    return { companyId: company.id, goalId: goal.id, app: createApp(db, actor) };
  }

  it("returns unset fields as null and blocked as false", async () => {
    const { goalId, companyId, app } = await seed();

    const detail = await request(app).get(`/api/goals/${goalId}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      progressPct: null,
      statusNote: null,
      confidence: null,
      blockers: null,
      blocked: false,
    });

    const list = await request(app).get(`/api/companies/${companyId}/goals`);
    expect(list.status).toBe(200);
    expect(list.body[0]).toMatchObject({ progressPct: null, blocked: false });
  });

  it("round-trips a PATCH from an agent key and clears with empty values", async () => {
    const { goalId, companyId, app } = await seed();

    const patched = await request(app).patch(`/api/goals/${goalId}`).send({
      progressPct: 60,
      statusNote: "3 of 5 teams rolled out",
      confidence: 7,
      blockers: "Waiting on data export",
      blocked: true,
    });
    expect(patched.status).toBe(200);

    const detail = await request(app).get(`/api/goals/${goalId}`);
    expect(detail.body).toMatchObject({
      progressPct: 60,
      statusNote: "3 of 5 teams rolled out",
      confidence: 7,
      blockers: "Waiting on data export",
      blocked: true,
    });

    const list = await request(app).get(`/api/companies/${companyId}/goals`);
    expect(list.body[0]).toMatchObject({ progressPct: 60, confidence: 7, blocked: true });

    // A partial patch must leave the other fields alone.
    await request(app).patch(`/api/goals/${goalId}`).send({ confidence: 4 }).expect(200);
    const partial = await request(app).get(`/api/goals/${goalId}`);
    expect(partial.body).toMatchObject({ progressPct: 60, confidence: 4, blocked: true });

    const cleared = await request(app).patch(`/api/goals/${goalId}`).send({
      progressPct: null,
      statusNote: "",
      confidence: null,
      blockers: "",
      blocked: false,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({
      progressPct: null,
      statusNote: null,
      confidence: null,
      blockers: null,
      blocked: false,
    });
  });

  it("rejects out-of-range values without touching the row", async () => {
    const { goalId, app } = await seed();
    await request(app).patch(`/api/goals/${goalId}`).send({ progressPct: 40 }).expect(200);

    for (const body of [{ progressPct: 101 }, { confidence: 0 }, { statusNote: "x".repeat(41) }]) {
      const res = await request(app).patch(`/api/goals/${goalId}`).send(body);
      expect(res.status).toBe(400);
    }

    const detail = await request(app).get(`/api/goals/${goalId}`);
    expect(detail.body.progressPct).toBe(40);
  });
});
