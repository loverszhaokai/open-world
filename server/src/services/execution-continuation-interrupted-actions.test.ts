import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { buildExecutionContinuation } from "./execution-continuation.js";

// PEN-1075 (PEN-263 F5): a run resumed after a quota stop must learn which
// comments and issues its stopped attempts already published.
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("interrupted run actions", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-continuation-interrupted-");
    db = createDb(database.connectionString);
  }, 30_000);
  afterAll(async () => { await database?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), childIssueId = randomUUID();
    const succeededRunId = randomUUID(), firstStopRunId = randomUUID(), secondStopRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Interrupted fixture", issuePrefix: `INT${companyId.slice(0, 8)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Executor", role: "engineer", adapterType: "paperclip_runner" });
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Target task", status: "in_progress", assigneeAgentId: agentId },
      { id: childIssueId, companyId, title: "Follow-up", status: "todo" },
    ]);
    const context = { issueId };
    await db.insert(heartbeatRuns).values([
      { id: succeededRunId, companyId, agentId, status: "succeeded", contextSnapshot: context, createdAt: new Date("2026-12-11T00:00:00Z") },
      { id: firstStopRunId, companyId, agentId, status: "failed", errorCode: "provider_quota", contextSnapshot: context,
        createdAt: new Date("2026-12-11T01:00:00Z") },
      { id: secondStopRunId, companyId, agentId, status: "failed", errorCode: "provider_quota", retryOfRunId: firstStopRunId,
        contextSnapshot: { ...context, retryOfRunId: firstStopRunId }, createdAt: new Date("2026-12-11T02:00:00Z") },
    ]);
    await db.insert(issueComments).values([
      { companyId, issueId, authorType: "user", authorUserId: "local-board", body: "Please do the task.",
        createdAt: new Date("2026-12-11T00:30:00Z") },
      { companyId, issueId, authorType: "agent", authorAgentId: agentId, createdByRunId: succeededRunId, body: "earlier finished work",
        createdAt: new Date("2026-12-11T00:10:00Z") },
      { id: randomUUID(), companyId, issueId, authorType: "agent", authorAgentId: agentId, createdByRunId: firstStopRunId, body: "step-1",
        createdAt: new Date("2026-12-11T01:00:05Z") },
      { companyId, issueId, authorType: "agent", authorAgentId: agentId, createdByRunId: secondStopRunId, body: "step-2",
        createdAt: new Date("2026-12-11T02:00:05Z") },
    ]);
    await db.insert(activityLog).values({ companyId, actorType: "agent", actorId: agentId, agentId, runId: firstStopRunId,
      action: "issue.created", entityType: "issue", entityId: childIssueId, details: { title: "Follow-up", identifier: "INT-9" },
      createdAt: new Date("2026-12-11T01:00:10Z") });
    const build = (extra: Record<string, unknown>) => buildExecutionContinuation({
      db, companyId, issueId, agentId, context: { issueId, wakeReason: "transient_failure_retry", ...extra },
      summary: null, exposeLowTrustRaw: false,
    });
    return { firstStopRunId, secondStopRunId, childIssueId, build };
  }

  it("lists comments and issues from every stopped attempt back to the last success", async () => {
    const f = await fixture();
    const envelope = await f.build({ retryOfRunId: f.secondStopRunId });
    expect(envelope.interruptedRunActions).toEqual([
      expect.objectContaining({ kind: "comment_posted", runId: f.firstStopRunId, excerpt: "step-1" }),
      expect.objectContaining({ kind: "issue_created", runId: f.firstStopRunId, issueId: f.childIssueId, identifier: "INT-9", title: "Follow-up" }),
      expect.objectContaining({ kind: "comment_posted", runId: f.secondStopRunId, excerpt: "step-2" }),
    ]);
  });

  it("adds nothing to an ordinary wake", async () => {
    const f = await fixture();
    const envelope = await f.build({});
    expect(envelope).not.toHaveProperty("interruptedRunActions");
  });
});
