import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySkills,
  costEvents,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueUserStates,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { heartbeatService } from "../services/heartbeat.js";

vi.hoisted(() => {
  process.env.PAPERCLIP_HOME = "/tmp/paperclip-test-home";
  process.env.PAPERCLIP_INSTANCE_ID = "vitest";
  process.env.PAPERCLIP_LOG_DIR = "/tmp/paperclip-test-home/logs";
  process.env.PAPERCLIP_IN_WORKTREE = "false";
});

vi.mock("../services/issue-assignment-wakeup.js", () => ({
  queueIssueAssignmentWakeup: vi.fn(),
}));

// A board comment that reopens a done issue wakes the assignee fire-and-forget,
// and the wake dispatches a heartbeat run. Stub the adapter so that run finishes
// at once instead of starting a real agent session, and the afterEach drain
// reaches quiescence quickly (PEN-717).
vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Acceptance route test run.",
        provider: "test",
        model: "test-model",
      })),
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

async function createApp(db: Db, actor: Express.Request["actor"]) {
  const [{ issueRoutes }, { errorHandler }] = await Promise.all([
    import("../routes/issues.js"),
    import("../middleware/index.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", issueRoutes(db, {} as never));
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("issue acceptance and seen routes (PEN-247)", { timeout: 60_000 }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-acceptance-seen-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  // Runs inserted by seed() stand in for the agent's current run. Nothing executes
  // them, so they stay "running" until afterEach settles them.
  const seededRunIds: string[] = [];

  afterEach(async () => {
    // Wait for the background runs the reopen wake dispatched before deleting
    // rows. Otherwise a queued run is claimed mid-teardown, cancels itself with
    // issue_not_found, and writes a heartbeat_run_events row after the events
    // delete, so the heartbeat_runs delete fails on the FK (PEN-717). Settle the
    // seeded runs first so the drain only waits on the runs the routes started.
    // A seeded run that was still "running" held the agent's slot, so the wake
    // may have left its run queued; settling it in the DB skips finalize, so
    // start the queue explicitly before draining.
    if (seededRunIds.length > 0) {
      await db
        .update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(inArray(heartbeatRuns.id, seededRunIds.splice(0)));
    }
    const heartbeat = heartbeatService(db);
    await heartbeat.resumeQueuedRuns();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await db.delete(issueComments);
    await db.delete(issueUserStates);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed(status = "done") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    const userId = `user-${randomUUID()}`;
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: `Accept ${companyId}`,
      issuePrefix: `AC${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "Kai",
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Dev",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      responsibleUserId: userId,
      contextSnapshot: { issueId },
    });
    seededRunIds.push(runId);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Deliver the report",
      status,
      priority: "high",
      assigneeAgentId: agentId,
      createdByUserId: userId,
      completedAt: status === "done" ? now : null,
    });
    return { companyId, agentId, runId, issueId, userId };
  }

  type Seed = Awaited<ReturnType<typeof seed>>;

  function boardActor(s: Seed): Express.Request["actor"] {
    return {
      type: "board",
      source: "session",
      userId: s.userId,
      companyIds: [s.companyId],
      memberships: [{ companyId: s.companyId, membershipRole: "owner", status: "active" }],
      isInstanceAdmin: false,
    };
  }

  function agentActor(s: Seed): Express.Request["actor"] {
    return {
      type: "agent",
      source: "agent_jwt",
      agentId: s.agentId,
      companyId: s.companyId,
      runId: s.runId,
      onBehalfOfUserId: s.userId,
      onBehalfOfMemberships: [{ companyId: s.companyId, membershipRole: "owner", status: "active" }],
    };
  }

  async function issueRow(id: string) {
    const [row] = await db.select().from(issues).where(eq(issues.id, id));
    return row!;
  }

  it("returns 403 when an agent key tries to write acceptance", async () => {
    const s = await seed();
    const agentApp = await createApp(db, agentActor(s));

    const accept = await request(agentApp).post(`/api/issues/${s.issueId}/accept`).send({});
    expect(accept.status, JSON.stringify(accept.body)).toBe(403);
    expect(accept.body.code ?? accept.body.details?.code).toBe("issue_user_signal_board_only");

    const patch = await request(agentApp)
      .patch(`/api/issues/${s.issueId}`)
      .send({ acceptedAt: new Date().toISOString(), acceptedByUserId: s.userId });
    expect(patch.status, JSON.stringify(patch.body)).toBe(403);

    const revoke = await request(agentApp).delete(`/api/issues/${s.issueId}/accept`).send({});
    expect(revoke.status).toBe(403);

    const row = await issueRow(s.issueId);
    expect(row.acceptedAt).toBeNull();
    expect(row.acceptedByUserId).toBeNull();
    const audits = await db.select().from(activityLog).where(eq(activityLog.action, "issue.accepted"));
    expect(audits).toHaveLength(0);
  });

  it("rejects acceptance fields on PATCH for board users too", async () => {
    const s = await seed();
    const res = await request(await createApp(db, boardActor(s)))
      .patch(`/api/issues/${s.issueId}`)
      .send({ acceptedAt: new Date().toISOString() });
    expect(res.status).toBe(422);
    expect((await issueRow(s.issueId)).acceptedAt).toBeNull();
  });

  it("lets a board user accept a done issue, logs it, and marks it seen", async () => {
    const s = await seed();
    const app = await createApp(db, boardActor(s));

    const res = await request(app).post(`/api/issues/${s.issueId}/accept`).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.acceptedByUserId).toBe(s.userId);

    const row = await issueRow(s.issueId);
    expect(row.status).toBe("done");
    expect(row.acceptedAt).not.toBeNull();
    expect(row.acceptedByUserId).toBe(s.userId);

    const [audit] = await db.select().from(activityLog).where(eq(activityLog.action, "issue.accepted"));
    expect(audit).toMatchObject({ actorType: "user", actorId: s.userId, entityId: s.issueId });

    const [state] = await db.select().from(issueUserStates).where(eq(issueUserStates.issueId, s.issueId));
    expect(state?.seenAt).not.toBeNull();

    const detail = await request(app).get(`/api/issues/${s.issueId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.acceptedByUserId).toBe(s.userId);
    expect(detail.body.mySeenAt).not.toBeNull();

    const revoke = await request(app).delete(`/api/issues/${s.issueId}/accept`).send({});
    expect(revoke.status).toBe(200);
    expect((await issueRow(s.issueId)).acceptedAt).toBeNull();
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "issue.acceptance_revoked"))).toHaveLength(1);
  });

  it("refuses to accept work that is not delivered", async () => {
    const s = await seed("todo");
    const res = await request(await createApp(db, boardActor(s))).post(`/api/issues/${s.issueId}/accept`).send({});
    expect(res.status).toBe(409);
    expect((await issueRow(s.issueId)).acceptedAt).toBeNull();
  });

  it("clears acceptance when the issue leaves done", async () => {
    const s = await seed();
    const { issueService } = await import("../services/issues.js");
    const svc = issueService(db);
    await svc.setAcceptance(s.issueId, { acceptedAt: new Date(), acceptedByUserId: s.userId });
    await svc.update(s.issueId, { status: "todo" });
    const row = await issueRow(s.issueId);
    expect(row.acceptedAt).toBeNull();
    expect(row.acceptedByUserId).toBeNull();
  });

  it("voids a stale acceptance when a status write bypassed update and the issue is re-delivered", async () => {
    const s = await seed("in_review");
    const { issueService } = await import("../services/issues.js");
    const svc = issueService(db);
    await svc.setAcceptance(s.issueId, { acceptedAt: new Date(), acceptedByUserId: s.userId });
    // Direct status write, like resumeExternalConversation (in_review -> todo).
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, s.issueId));
    expect((await issueRow(s.issueId)).acceptedAt).not.toBeNull();

    await svc.update(s.issueId, { status: "done" });
    const row = await issueRow(s.issueId);
    expect(row.status).toBe("done");
    expect(row.acceptedAt).toBeNull();
    expect(row.acceptedByUserId).toBeNull();
  });

  it("keeps acceptance across in_review -> done", async () => {
    const s = await seed("in_review");
    const { issueService } = await import("../services/issues.js");
    const svc = issueService(db);
    await svc.setAcceptance(s.issueId, { acceptedAt: new Date(), acceptedByUserId: s.userId });
    await svc.update(s.issueId, { status: "done" });
    expect((await issueRow(s.issueId)).acceptedByUserId).toBe(s.userId);
  });

  it("hides seen issues with hideSeen=1 until someone else comments", async () => {
    const s = await seed("in_review");
    const app = await createApp(db, boardActor(s));
    const other = randomUUID();
    await db.insert(issues).values({
      id: other,
      companyId: s.companyId,
      title: "Other",
      status: "todo",
      priority: "medium",
    });

    const listIds = async () => {
      const res = await request(app).get(`/api/companies/${s.companyId}/issues`).query({ hideSeen: "1" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return (res.body as Array<{ id: string }>).map((issue) => issue.id).sort();
    };

    expect(await listIds()).toEqual([s.issueId, other].sort());
    const seen = await request(app).post(`/api/issues/${s.issueId}/seen`).send({});
    expect(seen.status).toBe(200);
    expect(await listIds()).toEqual([other]);
    expect((await issueRow(s.issueId)).status).toBe("in_review");

    await db.insert(issueComments).values({
      companyId: s.companyId,
      issueId: s.issueId,
      authorAgentId: s.agentId,
      body: "New evidence",
      createdAt: new Date(Date.now() + 1000),
    });
    expect(await listIds()).toEqual([s.issueId, other].sort());

    await request(app).post(`/api/issues/${s.issueId}/seen`).send({}).expect(200);
    await request(app).delete(`/api/issues/${s.issueId}/seen`).send({}).expect(200);
    expect(await listIds()).toEqual([s.issueId, other].sort());
  });

  it("does not let agents mark seen or filter by seen", async () => {
    const s = await seed();
    const agentApp = await createApp(db, agentActor(s));
    expect((await request(agentApp).post(`/api/issues/${s.issueId}/seen`).send({})).status).toBe(403);
    expect(
      (await request(agentApp).get(`/api/companies/${s.companyId}/issues`).query({ hideSeen: "1" })).status,
    ).toBe(403);
    expect(await db.select().from(issueUserStates)).toHaveLength(0);
  });

  it("opens a child issue instead of reopening when the board comments on an accepted issue", async () => {
    const s = await seed();
    const app = await createApp(db, boardActor(s));
    await request(app).post(`/api/issues/${s.issueId}/accept`).send({}).expect(200);

    const res = await request(app)
      .post(`/api/issues/${s.issueId}/comments`)
      .send({ body: "Also add D7 retention" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.acceptedFollowUpIssue?.id).toBeTruthy();

    const parent = await issueRow(s.issueId);
    expect(parent.status).toBe("done");
    expect(parent.acceptedAt).not.toBeNull();

    const child = await issueRow(res.body.acceptedFollowUpIssue.id);
    expect(child).toMatchObject({
      parentId: s.issueId,
      status: "todo",
      assigneeAgentId: s.agentId,
      createdByUserId: s.userId,
    });
    expect(child.description).toContain("Also add D7 retention");

    const reopens = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, s.issueId), eq(activityLog.action, "issue.updated")));
    expect(reopens.filter((row) => (row.details as Record<string, unknown> | null)?.reopened === true)).toHaveLength(0);
    expect(
      await db.select().from(activityLog).where(eq(activityLog.action, "issue.accepted_follow_up_created")),
    ).toHaveLength(1);
  });

  it("falls back to reopening when the follow-up child cannot be created", async () => {
    const s = await seed();
    const app = await createApp(db, boardActor(s));
    await request(app).post(`/api/issues/${s.issueId}/accept`).send({}).expect(200);

    // Make the child insert fail at the database.
    await db.execute(sql`
      create or replace function pen247_reject_child() returns trigger as $$
      begin raise exception 'child insert rejected'; end; $$ language plpgsql`);
    await db.execute(sql`
      create trigger pen247_reject_child before insert on issues
      for each row when (new.parent_id is not null) execute function pen247_reject_child()`);
    try {
      const res = await request(app)
        .post(`/api/issues/${s.issueId}/comments`)
        .send({ body: "Also add D7 retention" });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.acceptedFollowUpIssue).toBeUndefined();

      const parent = await issueRow(s.issueId);
      expect(parent.status).toBe("todo");
      expect(parent.acceptedAt).toBeNull();
      const reopens = await db
        .select()
        .from(activityLog)
        .where(and(eq(activityLog.entityId, s.issueId), eq(activityLog.action, "issue.updated")));
      expect(
        reopens.filter((row) => (row.details as Record<string, unknown> | null)?.acceptedFollowUpFailed === true),
      ).toHaveLength(1);
      await expect
        .poll(async () => (await db.select().from(agentWakeupRequests)).length, { timeout: 10_000 })
        .toBeGreaterThan(0);
    } finally {
      await db.execute(sql`drop trigger if exists pen247_reject_child on issues`);
      await db.execute(sql`drop function if exists pen247_reject_child()`);
    }
  });

  it("still reopens a done issue that was not accepted", async () => {
    const s = await seed();
    const res = await request(await createApp(db, boardActor(s)))
      .post(`/api/issues/${s.issueId}/comments`)
      .send({ body: "Please redo" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.acceptedFollowUpIssue).toBeUndefined();
    expect((await issueRow(s.issueId)).status).toBe("todo");
    // The reopen wakes the assignee asynchronously; let it land before cleanup.
    await expect
      .poll(async () => (await db.select().from(agentWakeupRequests)).length, { timeout: 10_000 })
      .toBeGreaterThan(0);
  });
});
