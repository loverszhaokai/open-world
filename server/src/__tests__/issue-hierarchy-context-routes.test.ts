import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { activityLog, companies, companyMemberships, createDb, issues, principalPermissionGrants } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("POST /companies/:companyId/issues/hierarchy-context", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-hierarchy-context-routes-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp(companyId: string, actorType: "board" | "agent" = "board") {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actorType === "agent" ? {
        type: "agent",
        agentId: randomUUID(),
        companyId,
        source: "agent_key",
      } : {
        type: "board",
        userId: "board-user",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active", principalId: "board-user" }],
        source: "cloud_tenant",
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    return app;
  }

  async function seedCompany() {
    const id = randomUUID();
    await db.insert(companies).values({
      id, name: "Hierarchy", issuePrefix: `R${id.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId: id, principalType: "user", principalId: "board-user", status: "active", membershipRole: "owner", updatedAt: new Date(),
    });
    await ensureHumanRoleDefaultGrants(db, { companyId: id, principalId: "board-user", membershipRole: "owner", grantedByUserId: null });
    return id;
  }

  async function seedIssue(companyId: string, parentId: string | null, title: string) {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId, parentId, title, status: "todo", priority: "medium" });
    return id;
  }

  it("returns compact ancestors and descendants with their roles", async () => {
    const companyId = await seedCompany();
    const parent = await seedIssue(companyId, null, "Parent");
    const root = await seedIssue(companyId, parent, "Root");
    const child = await seedIssue(companyId, root, "Child");

    const res = await request(createApp(companyId))
      .post(`/api/companies/${companyId}/issues/hierarchy-context`)
      .send({ rootIds: [root], collapsedParentIds: [], includeDescendants: true });

    expect(res.status).toBe(200);
    expect(res.body.truncated).toBe(false);
    expect(res.body.childCountByParentId).toEqual({});
    const byId = new Map(res.body.issues.map((issue: { id: string }) => [issue.id, issue]));
    expect(byId.get(parent)).toMatchObject({ title: "Parent", role: "ancestor", companyId });
    expect(byId.get(child)).toMatchObject({ title: "Child", role: "descendant", parentId: root });
    expect(byId.has(root)).toBe(false);
  });

  it("does not leak another company's tree through foreign ids", async () => {
    const companyId = await seedCompany();
    const otherCompanyId = await seedCompany();
    const foreignParent = await seedIssue(otherCompanyId, null, "Foreign parent");
    const foreignRoot = await seedIssue(otherCompanyId, foreignParent, "Foreign root");
    await seedIssue(otherCompanyId, foreignRoot, "Foreign child");

    const res = await request(createApp(companyId))
      .post(`/api/companies/${companyId}/issues/hierarchy-context`)
      .send({ rootIds: [foreignRoot, randomUUID()], collapsedParentIds: [foreignRoot], includeDescendants: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ issues: [], childCountByParentId: {}, truncated: false });

    const crossCompany = await request(createApp(companyId))
      .post(`/api/companies/${otherCompanyId}/issues/hierarchy-context`)
      .send({ rootIds: [foreignRoot], collapsedParentIds: [], includeDescendants: true });
    expect(crossCompany.status).toBe(403);
  });

  it("rejects more than 1000 root ids", async () => {
    const companyId = await seedCompany();
    const res = await request(createApp(companyId))
      .post(`/api/companies/${companyId}/issues/hierarchy-context`)
      .send({ rootIds: Array.from({ length: 1001 }, () => randomUUID()), collapsedParentIds: [], includeDescendants: true });
    expect(res.status).toBe(400);
  });

  it("records each hide-seen toggle by a board user for usage counts", async () => {
    const companyId = await seedCompany();
    const app = createApp(companyId);
    expect((await request(app).post(`/api/companies/${companyId}/issues/hide-seen-toggles`).send({ enabled: true })).status).toBe(204);
    expect((await request(app).post(`/api/companies/${companyId}/issues/hide-seen-toggles`).send({ enabled: false })).status).toBe(204);
    expect((await request(app).post(`/api/companies/${companyId}/issues/hide-seen-toggles`).send({ enabled: "yes" })).status).toBe(400);

    const rows = await db.select().from(activityLog).where(eq(activityLog.action, "issues.hide_seen_toggled"));
    expect(rows.map((row) => [row.actorId, row.entityId, (row.details as { enabled: boolean }).enabled])).toEqual(
      expect.arrayContaining([["board-user", companyId, true], ["board-user", companyId, false]]),
    );
    expect(rows).toHaveLength(2);
  });

  it("does not let an agent record a hide-seen toggle", async () => {
    const companyId = await seedCompany();
    const res = await request(createApp(companyId, "agent"))
      .post(`/api/companies/${companyId}/issues/hide-seen-toggles`)
      .send({ enabled: true });
    expect(res.status).toBe(403);
    expect(await db.select().from(activityLog)).toEqual([]);
  });
});
