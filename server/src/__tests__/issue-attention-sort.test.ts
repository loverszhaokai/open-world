import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, issues, issueUserStates } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { issueAttentionSegment, issueService } from "../services/issues.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describe("issueAttentionSegment", () => {
  const none = { needsMe: 0, unread: 0, active: 0, blocked: 0, todo: 0 };

  it("takes the most urgent thing in the subtree", () => {
    expect(issueAttentionSegment({ ...none, needsMe: 1, unread: 3, active: 2 }).segment).toBe("needs_me");
    expect(issueAttentionSegment({ ...none, unread: 1, active: 2 }).segment).toBe("unread");
    expect(issueAttentionSegment({ ...none, active: 1, todo: 4 }).segment).toBe("active");
    expect(issueAttentionSegment({ ...none, todo: 1 }).segment).toBe("todo");
    expect(issueAttentionSegment(none).segment).toBe("done");
  });

  it("puts blocked-on-others work in flight, flagged to sort last", () => {
    expect(issueAttentionSegment({ ...none, blocked: 1, todo: 2 })).toEqual({ segment: "active", waitingOnOthers: true });
    expect(issueAttentionSegment({ ...none, blocked: 1, active: 1 })).toEqual({ segment: "active", waitingOnOthers: false });
  });
});

describeEmbeddedPostgres("Tasks attention sort (PEN-708)", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const userId = "board-user";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-attention-sort-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Attention",
      issuePrefix: `A${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seedIssue(companyId: string, parentId: string | null, extra: Partial<typeof issues.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId, parentId, title: id, status: "todo", priority: "medium", ...extra });
    return id;
  }

  async function roots(companyId: string, subtreeOpen: boolean, extra: Parameters<typeof svc.list>[1] = {}) {
    return svc.list(companyId, {
      rootsOnly: true,
      subtreeOpen,
      statsUserId: userId,
      includeSubtreeAttention: true,
      ...extra,
    });
  }

  const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();

  it("keeps a closed root with an open sub-task among the active roots (①)", async () => {
    const companyId = await seedCompany();
    const root = await seedIssue(companyId, null, { status: "done" });
    const child = await seedIssue(companyId, root, { status: "in_progress" });
    await seedIssue(companyId, child, { status: "done" });
    const closedRoot = await seedIssue(companyId, null, { status: "done" });
    await seedIssue(companyId, closedRoot, { status: "cancelled" });

    const active = await roots(companyId, true);
    expect(ids(active)).toEqual([root]);
    expect(active[0]!.subtreeAttention).toMatchObject({
      segment: "active",
      active: 1,
      descendantTotal: 2,
      descendantClosed: 1,
    });
    // The sub-task is drawn under its root, never as a root of its own.
    expect(ids(await roots(companyId, false))).toEqual([closedRoot]);
    expect(await svc.count(companyId, { rootsOnly: true, subtreeOpen: false, statsUserId: userId })).toBe(1);
    expect(await svc.count(companyId, { rootsOnly: true, subtreeOpen: true, statsUserId: userId })).toBe(1);
  });

  it("keeps a done but unread task in Unread until it is read (②)", async () => {
    const companyId = await seedCompany();
    const issueId = await seedIssue(companyId, null, { status: "done", createdByUserId: userId });
    await svc.markRead(companyId, issueId, userId, new Date(Date.now() - 60_000));
    await db.insert(activityLog).values({
      companyId, actorType: "user", actorId: userId, action: "issue.read_unmarked",
      entityType: "issue", entityId: issueId, details: { userId },
    });

    const active = await roots(companyId, true);
    expect(ids(active)).toEqual([issueId]);
    expect(active[0]!.subtreeAttention?.segment).toBe("unread");
    expect(active[0]!.isUnreadForMe).toBe(true);

    await svc.markRead(companyId, issueId, userId, new Date(Date.now() + 1000));
    expect(ids(await roots(companyId, true))).toEqual([]);
    expect(ids(await roots(companyId, false))).toEqual([issueId]);
  });

  it("does not let an unreadable sub-task lift its parent (⑥)", async () => {
    const companyId = await seedCompany();
    const parent = await seedIssue(companyId, null, { status: "done" });
    const secret = await seedIssue(companyId, parent, { status: "in_progress" });
    const readCondition = sql<boolean>`${issues.id} <> ${secret}`;

    expect(ids(await roots(companyId, true, { readCondition }))).toEqual([]);
    const done = await roots(companyId, false, { readCondition });
    expect(ids(done)).toEqual([parent]);
    expect(done[0]!.subtreeAttention).toMatchObject({ segment: "done", descendantTotal: 0 });
    // Without the read limit the same parent is active.
    expect(ids(await roots(companyId, true))).toEqual([parent]);
  });

  it("treats a sub-task under an unreadable parent as a root", async () => {
    const companyId = await seedCompany();
    const secret = await seedIssue(companyId, null, { status: "in_progress" });
    const orphan = await seedIssue(companyId, secret, { status: "todo" });
    const readCondition = sql<boolean>`${issues.id} <> ${secret}`;

    expect(ids(await roots(companyId, true, { readCondition }))).toEqual([orphan]);
  });

  async function seedAgent(companyId: string) {
    const [agent] = await db.insert(agents).values({ companyId, name: "Worker", role: "engineer", adapterType: "process" }).returning();
    return agent!.id;
  }

  it("keeps a sub-task as a root when the list hides its agent-created parent (r1)", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const agentParent = await seedIssue(companyId, null, { status: "todo", createdByAgentId: agentId, createdByUserId: null });
    const humanChild = await seedIssue(companyId, agentParent, { status: "in_progress", createdByUserId: userId });

    const plain = await svc.list(companyId, { includeAgentCreatedTasks: false });
    expect(ids(plain)).toEqual([humanChild]);
    const open = await roots(companyId, true, { includeAgentCreatedTasks: false });
    expect(ids(open)).toEqual([humanChild]);
    expect(await svc.count(companyId, { rootsOnly: true, subtreeOpen: true, includeAgentCreatedTasks: false })).toBe(1);
    // With agent-created tasks shown, the parent is the root again.
    expect(ids(await roots(companyId, true))).toEqual([agentParent]);
  });

  it("keeps a sub-task as a root when a participant filter drops its parent (r1)", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const parent = await seedIssue(companyId, null, { status: "todo" });
    const child = await seedIssue(companyId, parent, { status: "done", assigneeAgentId: agentId });

    expect(ids(await svc.list(companyId, { participantAgentId: agentId }))).toEqual([child]);
    expect(ids(await roots(companyId, false, { participantAgentId: agentId }))).toEqual([child]);
    expect(ids(await roots(companyId, true, { participantAgentId: agentId }))).toEqual([]);
  });

  it("hides a seen parent together with its sub-tasks", async () => {
    const companyId = await seedCompany();
    const parent = await seedIssue(companyId, null, { status: "done" });
    await seedIssue(companyId, parent, { status: "done" });
    await db.insert(issueUserStates).values({ companyId, issueId: parent, userId, seenAt: new Date(Date.now() + 1000) });

    // The sub-task must not pop up as a root of its own once its parent is hidden.
    expect(ids(await roots(companyId, false, { hideSeenForUserId: userId }))).toEqual([]);
    expect(ids(await roots(companyId, false))).toEqual([parent]);
  });

  it("pages the closed roots by (updatedAt, id) without gaps or repeats (⑤)", async () => {
    const companyId = await seedCompany();
    const base = Date.parse("2026-11-01T00:00:00.000Z");
    const expected: string[] = [];
    for (let index = 0; index < 9; index += 1) {
      // Three rows per timestamp, one with sub-millisecond noise, to exercise the tie-break.
      const updatedAt = new Date(base + Math.floor(index / 3) * 1000);
      const id = await seedIssue(companyId, null, { status: "done", updatedAt });
      if (index % 3 === 0) {
        await db.execute(sql`UPDATE ${issues} SET updated_at = updated_at + interval '400 microseconds' WHERE id = ${id}`);
      }
      expected.push(id);
    }

    const seen: string[] = [];
    let cursor: { afterUpdatedAt: string; afterId: string } | undefined;
    for (let page = 0; page < 10; page += 1) {
      const rows = await roots(companyId, false, {
        sortField: "updatedAt",
        sortDir: "desc",
        limit: 4,
        ...(cursor ?? {}),
      });
      seen.push(...rows.map((row) => row.id));
      if (rows.length < 4) break;
      const last = rows[rows.length - 1]!;
      cursor = { afterUpdatedAt: new Date(last.updatedAt).toISOString(), afterId: last.id };
    }

    expect(seen).toHaveLength(expected.length);
    expect(new Set(seen).size).toBe(expected.length);
    expect([...seen].sort()).toEqual([...expected].sort());
    // Newest first.
    const times = seen.map((id) => Math.floor(expected.indexOf(id) / 3));
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it("rejects a half-formed cursor", async () => {
    const companyId = await seedCompany();
    await expect(svc.list(companyId, {
      sortField: "updatedAt", sortDir: "desc", afterId: randomUUID(),
    })).rejects.toThrow(/afterId/);
    await expect(svc.list(companyId, {
      sortField: "updatedAt", sortDir: "asc", afterId: randomUUID(), afterUpdatedAt: new Date().toISOString(),
    })).rejects.toThrow(/afterUpdatedAt/);
  });

  it("fills the user fields without filtering by them", async () => {
    const companyId = await seedCompany();
    const mine = await seedIssue(companyId, null, { createdByUserId: userId });
    const other = await seedIssue(companyId, null);

    const rows = await svc.list(companyId, { statsUserId: userId });
    expect(ids(rows)).toEqual([mine, other].sort());
    expect(rows.every((row) => typeof row.isUnreadForMe === "boolean")).toBe(true);
    expect(rows.every((row) => typeof row.hasPendingRequestForMe === "boolean")).toBe(true);
  });
});
