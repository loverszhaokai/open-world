import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  chatConversations,
  chatEndpoints,
  companies,
  companyMemberships,
  createDb,
  issues,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("Tasks attention sort routes (PEN-708)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-attention-sort-routes-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function boardActor(companyId: string) {
    return {
      type: "board",
      userId: "board-user",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active", principalId: "board-user" }],
      source: "cloud_tenant",
      isInstanceAdmin: false,
    };
  }

  function createApp(actor: unknown) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    return app;
  }

  async function seedCompany() {
    const id = randomUUID();
    await db.insert(companies).values({
      id, name: "Attention", issuePrefix: `T${id.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId: id, principalType: "user", principalId: "board-user", status: "active", membershipRole: "owner", updatedAt: new Date(),
    });
    await ensureHumanRoleDefaultGrants(db, { companyId: id, principalId: "board-user", membershipRole: "owner", grantedByUserId: null });
    return id;
  }

  async function seedIssue(companyId: string, parentId: string | null, extra: Partial<typeof issues.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId, parentId, title: id, status: "todo", priority: "medium", ...extra });
    return id;
  }

  /** An in_review task parked on an idle Slack thread: hidden from ordinary lists. */
  async function seedIdleSlackIssue(companyId: string) {
    const [agent] = await db.insert(agents).values({ companyId, name: "Chat", role: "general", adapterType: "process" }).returning();
    const issueId = await seedIssue(companyId, null, {
      status: "in_review", assigneeAgentId: agent!.id, createdByUserId: "board-user",
    });
    const [application] = await db.insert(toolApplications).values({ companyId, name: "Slack", type: "native" }).returning();
    const connectionId = randomUUID();
    await db.insert(toolConnections).values({
      id: connectionId, companyId, applicationId: application!.id, uid: connectionId, name: "Slack",
      transport: "chat_sdk", connectionPurpose: "channel",
    });
    const endpointId = randomUUID();
    await db.insert(chatEndpoints).values({
      id: endpointId, companyId, connectionId, provider: "slack", publicId: endpointId, assignedAgentId: agent!.id, status: "active",
    });
    await db.insert(chatConversations).values({
      companyId, endpointId, issueId, externalConversationId: "channel", externalThreadId: issueId,
      externalLabel: "#attention", state: "waiting",
    });
    return issueId;
  }

  const listUrl = (companyId: string) => `/api/companies/${companyId}/issues`;

  it("accepts contextUserId only as 'me' from a board user (④)", async () => {
    const companyId = await seedCompany();
    await seedIssue(companyId, null);
    const board = createApp(boardActor(companyId));

    await request(board).get(listUrl(companyId)).query({ contextUserId: "board-user" }).expect(400);
    await request(board).get(listUrl(companyId)).query({ contextUserId: "someone-else" }).expect(400);
    await request(board).get(listUrl(companyId)).query({ includeSubtreeAttention: "true" }).expect(400);
    await request(board).get(`/api/companies/${companyId}/issues/count`)
      .query({ subtreeOpen: "false", contextUserId: "other" }).expect(400);

    const [agent] = await db.insert(agents).values({ companyId, name: "Reader", role: "engineer", adapterType: "process" }).returning();
    const agentApp = createApp({ type: "agent", agentId: agent!.id, companyId, source: "agent_key" });
    await request(agentApp).get(listUrl(companyId)).query({ contextUserId: "me" }).expect(403);
    await request(agentApp).get(`/api/companies/${companyId}/issues/count`)
      .query({ subtreeOpen: "false", contextUserId: "me" }).expect(403);

    const res = await request(board).get(listUrl(companyId)).query({ contextUserId: "me", view: "compact" }).expect(200);
    expect(res.body).toHaveLength(1);
    expect(typeof res.body[0].isUnreadForMe).toBe("boolean");
  });

  it("does not lift the idle Slack filter the user filters lift", async () => {
    const companyId = await seedCompany();
    const plain = await seedIssue(companyId, null);
    const idle = await seedIdleSlackIssue(companyId);
    const board = createApp(boardActor(companyId));

    const withContext = await request(board).get(listUrl(companyId))
      .query({ contextUserId: "me", rootsOnly: "true", subtreeOpen: "true", includeSubtreeAttention: "true", view: "compact" })
      .expect(200);
    expect(withContext.body.map((row: { id: string }) => row.id)).toEqual([plain]);
    expect(withContext.body[0].subtreeAttention).toMatchObject({ segment: "todo", todo: 1 });
    // The Mine filter does lift it, which is what contextUserId must not do.
    const touched = await request(board).get(listUrl(companyId))
      .query({ touchedByUserId: "me", view: "compact" }).expect(200);
    expect(touched.body.map((row: { id: string }) => row.id)).toContain(idle);
  });

  it("counts and pages the closed roots", async () => {
    const companyId = await seedCompany();
    const closed: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const root = await seedIssue(companyId, null, { status: "done", updatedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, index)) });
      await seedIssue(companyId, root, { status: "cancelled" });
      closed.push(root);
    }
    const openRoot = await seedIssue(companyId, null, { status: "done" });
    await seedIssue(companyId, openRoot, { status: "in_progress" });
    const board = createApp(boardActor(companyId));
    const doneQuery = { contextUserId: "me", rootsOnly: "true", subtreeOpen: "false" };

    const count = await request(board).get(`/api/companies/${companyId}/issues/count`).query(doneQuery).expect(200);
    expect(count.body).toEqual({ count: 5 });

    const first = await request(board).get(listUrl(companyId))
      .query({ ...doneQuery, view: "compact", sortField: "updatedAt", sortDir: "desc", limit: "3" }).expect(200);
    const last = first.body[first.body.length - 1];
    const second = await request(board).get(listUrl(companyId))
      .query({
        ...doneQuery, view: "compact", sortField: "updatedAt", sortDir: "desc", limit: "3",
        afterUpdatedAt: last.updatedAt, afterId: last.id,
      }).expect(200);
    const paged = [...first.body, ...second.body].map((row: { id: string }) => row.id);
    expect(paged).toEqual([...closed].reverse());
  });
});
