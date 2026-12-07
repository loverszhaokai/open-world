import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, goals, plugins } from "@paperclipai/db";
import { buildHostServices } from "../services/plugin-host-services.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

function createEventBusStub() {
  return {
    forPlugin() {
      return { emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() };
    },
  } as any;
}

// PEN-1102: plugin goal writes skip the route gate (trusted, board-installed)
// but the goal service still enforces same-company links, and each write is
// audited as a plugin activity with the fields it wrote.
describePostgres("plugin host goal writes", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let services: ReturnType<typeof buildHostServices>;
  const pluginId = randomUUID();
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const ownerId = randomUUID();
  const peerId = randomUUID();
  const foreignAgentId = randomUUID();
  const foreignGoalId = randomUUID();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-plugin-goal-writes-");
    db = createDb(database.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "Home", issuePrefix: "HOM" },
      { id: otherCompanyId, name: "Other", issuePrefix: "OTH" },
    ]);
    await db.insert(agents).values([
      { id: ownerId, companyId, name: "Owner", role: "engineer" },
      { id: peerId, companyId, name: "Peer", role: "engineer" },
      { id: foreignAgentId, companyId: otherCompanyId, name: "Foreign", role: "engineer" },
    ]);
    await db.insert(goals).values({ id: foreignGoalId, companyId: otherCompanyId, title: "Foreign goal", level: "company" });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: "paperclip.goal-writes-test",
      packageName: "@paperclipai/plugin-goal-writes-test",
      version: "0.0.1",
      apiVersion: 1,
      categories: ["automation"],
      manifestJson: {
        id: "paperclip.goal-writes-test",
        apiVersion: 1,
        version: "0.0.1",
        displayName: "Goal Writes Test",
        description: "Test plugin",
        author: "Paperclip",
        categories: ["automation"],
        capabilities: ["goals.create", "goals.update"],
        entrypoints: { worker: "./dist/worker.js" },
      },
      status: "ready",
      installOrder: 1,
    } as any);
    services = buildHostServices(db, pluginId, "paperclip.goal-writes-test", createEventBusStub());
  }, 60_000);
  afterAll(async () => {
    services?.dispose?.();
    await database?.cleanup();
  });

  async function pluginActivity(goalId: string, action: string) {
    return db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, goalId), eq(activityLog.action, action)));
  }

  it("rejects another company's parent or owner on create", async () => {
    for (const links of [{ parentId: foreignGoalId }, { ownerAgentId: foreignAgentId }]) {
      await expect(services.goals.create({ companyId, title: "Smuggled", ...links }))
        .rejects.toMatchObject({ status: 422 });
    }
    expect(await db.select().from(goals).where(eq(goals.title, "Smuggled"))).toHaveLength(0);
  });

  it("rejects another company's parent or owner on update", async () => {
    const [goal] = await db.insert(goals).values({ companyId, title: "Ship it", level: "team", ownerAgentId: ownerId }).returning();
    for (const patch of [{ parentId: foreignGoalId }, { ownerAgentId: foreignAgentId }]) {
      await expect(services.goals.update({ companyId, goalId: goal!.id, patch }))
        .rejects.toMatchObject({ status: 422 });
    }
    const [row] = await db.select().from(goals).where(eq(goals.id, goal!.id));
    expect(row).toMatchObject({ parentId: null, ownerAgentId: ownerId });
  });

  it("cannot move a goal to another company through the patch", async () => {
    const [goal] = await db.insert(goals).values({ companyId, title: "Stay home", level: "team" }).returning();
    await services.goals.update({ companyId, goalId: goal!.id, patch: { companyId: otherCompanyId, title: "Still home" } });
    const [row] = await db.select().from(goals).where(eq(goals.id, goal!.id));
    expect(row).toMatchObject({ companyId, title: "Still home" });
  });

  it("audits a plugin create with the fields it wrote", async () => {
    const goal = await services.goals.create({ companyId, title: "Plugin goal", status: "active", ownerAgentId: ownerId });
    const created = await pluginActivity(goal.id, "goal.created");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      companyId,
      actorType: "plugin",
      actorId: pluginId,
      details: { status: "active", ownerAgentId: ownerId, pluginId },
    });
    expect((created[0]!.details as any).writtenFields).toEqual(
      expect.arrayContaining(["title", "status", "ownerAgentId"]),
    );
  });

  it("audits a plugin update with owner and status from/to", async () => {
    const [goal] = await db.insert(goals)
      .values({ companyId, title: "Ship it", level: "team", status: "active", ownerAgentId: ownerId })
      .returning();
    await services.goals.update({ companyId, goalId: goal!.id, patch: { ownerAgentId: peerId, status: "achieved" } });
    const updated = await pluginActivity(goal!.id, "goal.updated");
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({
      actorType: "plugin",
      actorId: pluginId,
      details: {
        writtenFields: ["ownerAgentId", "status"],
        status: { from: "active", to: "achieved" },
        ownerAgentId: { from: ownerId, to: peerId },
      },
    });
  });
});
