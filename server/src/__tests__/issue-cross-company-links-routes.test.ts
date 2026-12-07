import { randomUUID } from "node:crypto";
import express from "express";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, goals, issues, projects } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

// PEN-1059: a task may only link to a goal, project or parent in its own
// company. Foreign keys prove the row exists, not that it is ours.
describePostgres("issue links stay inside the company", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const goalId = randomUUID();
  const foreignGoalId = randomUUID();
  const foreignProjectId = randomUUID();
  const issueId = randomUUID();
  const foreignIssueId = randomUUID();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-issue-cross-company-");
    db = createDb(database.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "Home", issuePrefix: "HOM", defaultResponsibleUserId: "board-user" },
      { id: otherCompanyId, name: "Other", issuePrefix: "OTH", defaultResponsibleUserId: "board-user" },
    ]);
    await db.insert(goals).values([
      { id: goalId, companyId, title: "Home goal", level: "company", status: "active" },
      { id: foreignGoalId, companyId: otherCompanyId, title: "Foreign goal", level: "company", status: "active" },
    ]);
    await db.insert(projects).values({ id: foreignProjectId, companyId: otherCompanyId, name: "Foreign project" });
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Home task", identifier: "HOM-1", issueNumber: 1, goalId },
      { id: foreignIssueId, companyId: otherCompanyId, title: "Foreign task", identifier: "OTH-1", issueNumber: 1 },
    ]);
  }, 60_000);
  afterAll(async () => { await database?.cleanup(); });

  function app() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: "board-user", source: "local_implicit", isInstanceAdmin: true };
      next();
    });
    app.use("/api", issueRoutes(db, {} as never));
    app.use(errorHandler);
    return app;
  }

  async function homeIssueCount() {
    return (await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, companyId))).length;
  }

  it("rejects creating a task under another company's goal with 422", async () => {
    const before = await homeIssueCount();
    const res = await request(app()).post(`/api/companies/${companyId}/issues`).send({ title: "Smuggled", goalId: foreignGoalId });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(await homeIssueCount()).toBe(before);
  });

  it("still creates a task under an own-company goal", async () => {
    const res = await request(app()).post(`/api/companies/${companyId}/issues`).send({ title: "Fine", goalId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.goalId).toBe(goalId);
  });

  it("rejects moving a task onto another company's goal with 422 and keeps the old goal", async () => {
    const res = await request(app()).patch(`/api/issues/${issueId}`).send({ goalId: foreignGoalId });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    const [row] = await db.select({ goalId: issues.goalId }).from(issues).where(eq(issues.id, issueId));
    expect(row?.goalId).toBe(goalId);
  });

  it("rejects another company's project on create and update", async () => {
    const created = await request(app()).post(`/api/companies/${companyId}/issues`).send({ title: "Foreign project", projectId: foreignProjectId });
    expect(created.status).toBe(404);
    const updated = await request(app()).patch(`/api/issues/${issueId}`).send({ projectId: foreignProjectId });
    expect(updated.status).toBe(404);
    const [row] = await db.select({ projectId: issues.projectId }).from(issues).where(eq(issues.id, issueId));
    expect(row?.projectId).toBeNull();
  });

  it("rejects another company's parent on create and update", async () => {
    const created = await request(app()).post(`/api/companies/${companyId}/issues`).send({ title: "Foreign parent", parentId: foreignIssueId });
    expect(created.status).toBe(404);
    const updated = await request(app()).patch(`/api/issues/${issueId}`).send({ parentId: foreignIssueId });
    expect(updated.status).toBe(404);
    const [row] = await db.select({ parentId: issues.parentId }).from(issues).where(eq(issues.id, issueId));
    expect(row?.parentId).toBeNull();
  });
});
