import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { activityLog, companies, companyMemberships, createDb, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const TOKEN = "sk-ant-oat01-INTEGRATION-SECRET";
const usage = vi.hoisted(() => ({ utilization: 0, resetsAt: "2026-12-12T03:00:00.5+00:00" }));

vi.mock("@paperclipai/adapter-claude-local/server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readClaudeToken: async () => TOKEN,
  fetchClaudeUsage: async () => ({ seven_day: { utilization: usage.utilization, resets_at: usage.resetsAt } }),
}));

const { CLAUDE_WEEK_QUOTA_ALERT_ORIGIN_KIND, claudeWeekQuotaAlertService } = await import(
  "../services/claude-week-quota-alert.js"
);

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("claude week quota alert opens tasks (PEN-1259)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const userId = "kai-user-id";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-claude-week-quota-alert-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Quota Co", issuePrefix: "QTA", requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active" });
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("opens one task per tier per week for the configured user, then dedupes from the DB", async () => {
    const svc = claudeWeekQuotaAlertService(db, { companyId, userId, projectId: null });

    usage.utilization = 50;
    expect((await svc.tick()).status).toBe("below_threshold");

    usage.utilization = 81.2;
    expect(await svc.tick()).toMatchObject({ status: "alerted", tier: 80 });
    expect(await svc.tick()).toMatchObject({ status: "already_alerted", tier: 80 });

    // A fresh service (e.g. after a server restart) still sees the earlier alert.
    const restarted = claudeWeekQuotaAlertService(db, { companyId, userId, projectId: null });
    usage.utilization = 96;
    expect(await restarted.tick()).toMatchObject({ status: "alerted", tier: 95 });
    expect(await restarted.tick()).toMatchObject({ status: "already_alerted", tier: 95 });

    const rows = await db.select().from(issues).where(eq(issues.originKind, CLAUDE_WEEK_QUOTA_ALERT_ORIGIN_KIND))
      .orderBy(issues.originId);
    expect(rows.map((r) => [r.originId, r.assigneeUserId, r.status, r.priority])).toEqual([
      ["2026-12-12T03:00:00.000Z:80", userId, "todo", "high"],
      ["2026-12-12T03:00:00.000Z:95", userId, "todo", "critical"],
    ]);
    expect(rows.map((r) => r.title)).toEqual([
      "Claude 周额度已用 81%（过 80% 线），考虑换号",
      "Claude 周额度已用 96%（过 95% 线），考虑换号",
    ]);

    // r2 gate 1: nothing persisted carries the token.
    const activity = await db.select().from(activityLog);
    expect(JSON.stringify({ rows, activity })).not.toContain(TOKEN);
  }, 60_000);
});
