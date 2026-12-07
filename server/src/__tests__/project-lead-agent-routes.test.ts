import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, companyMemberships, createDb, projects } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { projectRoutes } from "../routes/projects.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function boardActor(companyId: string): Express.Request["actor"] {
  return {
    type: "board",
    userId: "user-1",
    source: "session",
    isInstanceAdmin: true,
    companyIds: [companyId],
    memberships: [{ companyId, membershipRole: "admin", status: "active" }],
  };
}

function createApp(db: ReturnType<typeof createDb>, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", projectRoutes(db));
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("project owner (leadAgentId) validation", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-project-lead-agent-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "user-1",
      status: "active",
      membershipRole: "admin",
    });
    const addAgent = (name: string, status = "idle") =>
      db.insert(agents).values({ companyId, name, role: "general", status, adapterType: "process", adapterConfig: {} })
        .returning().then((rows) => rows[0]!.id);
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: "growth-organic-share", status: "in_progress" });
    return { companyId, projectId, addAgent };
  }

  it("accepts an active agent of the same company as owner", async () => {
    const { companyId, projectId, addAgent } = await seedCompany();
    const owner = await addAgent("Head of Organic Growth");

    const res = await request(createApp(db, boardActor(companyId)))
      .patch(`/api/projects/${projectId}`)
      .send({ leadAgentId: owner });

    expect(res.status).toBe(200);
    expect(res.body.leadAgentId).toBe(owner);
  });

  it("rejects an owner from another company", async () => {
    const { companyId, projectId } = await seedCompany();
    const other = await seedCompany();
    const foreign = await other.addAgent("Foreign lead");

    const res = await request(createApp(db, boardActor(companyId)))
      .patch(`/api/projects/${projectId}`)
      .send({ leadAgentId: foreign });

    expect(res.status).toBe(422);
    expect(res.body.details).toMatchObject({ code: "project_lead_agent_invalid" });
  });

  it("rejects a terminated owner when creating a project", async () => {
    const { companyId, addAgent } = await seedCompany();
    const gone = await addAgent("Former lead", "terminated");

    const res = await request(createApp(db, boardActor(companyId)))
      .post(`/api/companies/${companyId}/projects`)
      .send({ name: "new-project", leadAgentId: gone });

    expect(res.status).toBe(422);
    expect(res.body.details).toMatchObject({ code: "project_lead_agent_invalid" });
  });

  it("still allows clearing the owner", async () => {
    const { companyId, projectId, addAgent } = await seedCompany();
    const owner = await addAgent("Owner");
    await db.update(projects).set({ leadAgentId: owner }).where(eq(projects.id, projectId));

    const res = await request(createApp(db, boardActor(companyId)))
      .patch(`/api/projects/${projectId}`)
      .send({ leadAgentId: null });

    expect(res.status).toBe(200);
    expect(res.body.leadAgentId).toBeNull();
  });
});
