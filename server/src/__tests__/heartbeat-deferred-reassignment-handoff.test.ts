import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: () => ({ track: vi.fn(), hashPrivateRef: vi.fn(() => "test-private-reference") }),
}));

import { heartbeatService } from "../services/heartbeat.ts";
import { cancelSupersededAssignmentWakes, recordLegacyAgentSelfHandoff } from "../legacy-run-task-ownership.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// PEN-1038: a reassignment by someone other than the running run leaves that
// run alone. The new assignee's wake waits behind it and runs exactly once
// after the run finishes, whether it succeeds or fails, and a second
// reassignment while it is still running only wakes the final assignee.
describeEmbeddedPostgres("deferred reassignment hand-off", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let releaseDir = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-deferred-reassignment-handoff-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    releaseDir = mkdtempSync(path.join(tmpdir(), "pen1038-"));
    const now = new Date();
    await db.insert(authUsers).values({
      id: "responsible-user", name: "Responsible User", email: "responsible-user@example.test",
      emailVerified: true, createdAt: now, updatedAt: now,
    });
  }, 60_000);

  // Every test seeds its own company and agents, so rows are left in place.
  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
  });

  afterAll(async () => {
    rmSync(releaseDir, { recursive: true, force: true });
    await tempDb?.cleanup();
  });

  async function seed(exitCode: number) {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const releaseFile = path.join(releaseDir, `${issueId}.release`);
    // The outgoing agent keeps running until the test releases it.
    const holderScript =
      `const fs=require("fs");const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(releaseFile)})){` +
      `clearInterval(t);process.exit(${exitCode});}},50);`;
    const [coder, reviewer, third] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(companies).values({
      id: companyId, name: "Paperclip", issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member",
    });
    await db.insert(agents).values([
      [coder, "Coder", holderScript],
      [reviewer, "Reviewer", "process.exit(0)"],
      [third, "Third", "process.exit(0)"],
    ].map(([id, name, script]) => ({
      id, companyId, name, role: "engineer", status: "idle", adapterType: "process",
      adapterConfig: { command: process.execPath, args: ["-e", script] }, runtimeConfig: {}, permissions: {},
    })));
    await db.insert(issues).values({
      id: issueId, companyId, title: "Deferred hand-off", status: "in_progress", priority: "medium",
      assigneeAgentId: coder, issueNumber: 1, identifier: `T-${issueId.slice(0, 8)}`,
    });
    return { companyId, issueId, coder, reviewer, third, releaseFile };
  }

  const wake = (agentId: string, issueId: string) => heartbeat.wakeup(agentId, {
    source: "assignment", triggerDetail: "system", reason: "issue_assigned",
    payload: { issueId }, contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
    requestedByActorType: "user", requestedByActorId: "local-board",
  });

  async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (done(value)) return value;
      if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  // The new assignee may queue its own missing-comment follow-up afterwards.
  const isAssignmentRun = (run: typeof heartbeatRuns.$inferSelect) =>
    (run.contextSnapshot as Record<string, unknown> | null)?.wakeReason !== "missing_issue_comment";
  const runsFor = (agentId: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));

  /** Mirrors the PATCH route: record the hand-off on the running run, then move the task. */
  async function reassignWhileRunning(input: {
    companyId: string; issueId: string; runId: string; fromAgentId: string; toAgentId: string;
    previousAssigneeAgentId?: string;
  }) {
    if (input.previousAssigneeAgentId) {
      expect(await cancelSupersededAssignmentWakes(db, {
        companyId: input.companyId, agentId: input.previousAssigneeAgentId, issueId: input.issueId,
      })).toBe(1);
    }
    expect(await recordLegacyAgentSelfHandoff(db, {
      companyId: input.companyId, runId: input.runId, agentId: input.fromAgentId, issueId: input.issueId,
      assigneeAgentId: input.toAgentId, assigneeUserId: null, mode: "deferred", reason: "test",
    })).toBe(true);
    await db.update(issues).set({ assigneeAgentId: input.toAgentId, executionRunId: null, executionLockedAt: null })
      .where(eq(issues.id, input.issueId));
    expect(await wake(input.toAgentId, input.issueId)).toBeNull();
  }

  it.each([
    ["succeeds", 0, "succeeded"],
    ["fails", 1, "failed"],
  ])("wakes the new assignee exactly once after the outgoing run %s", async (_label, exitCode, finalStatus) => {
    const { companyId, issueId, coder, reviewer, releaseFile } = await seed(exitCode as number);
    await wake(coder, issueId);
    const [holder] = await waitFor(() => runsFor(coder), (runs) => runs[0]?.status === "running");

    await reassignWhileRunning({ companyId, issueId, runId: holder!.id, fromAgentId: coder, toAgentId: reviewer });

    // Still deferred while the outgoing run works; it is not cancelled.
    expect(await runsFor(reviewer)).toHaveLength(0);
    expect((await runsFor(coder))[0]?.status).toBe("running");
    expect(await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, reviewer),
      eq(agentWakeupRequests.status, "deferred_issue_execution")))).toHaveLength(1);

    writeFileSync(releaseFile, "go");
    await waitFor(() => runsFor(coder), (runs) => runs[0]?.status !== "running");
    await drainHeartbeatRunsToQuiescence(db, heartbeat);

    const coderRuns = await runsFor(coder);
    expect(coderRuns).toHaveLength(1);
    expect(coderRuns[0]).toMatchObject({ status: finalStatus });
    expect(coderRuns[0]?.errorCode).not.toBe("issue_reassigned");
    const reviewerRuns = (await runsFor(reviewer)).filter(isAssignmentRun);
    expect(reviewerRuns).toHaveLength(1);
    expect(reviewerRuns[0]?.status).toBe("succeeded");
  }, 60_000);

  it("wakes only the final assignee when the task is reassigned twice while the run works", async () => {
    const { companyId, issueId, coder, reviewer, third, releaseFile } = await seed(0);
    await wake(coder, issueId);
    const [holder] = await waitFor(() => runsFor(coder), (runs) => runs[0]?.status === "running");

    await reassignWhileRunning({ companyId, issueId, runId: holder!.id, fromAgentId: coder, toAgentId: reviewer });
    await reassignWhileRunning({
      companyId, issueId, runId: holder!.id, fromAgentId: coder, toAgentId: third, previousAssigneeAgentId: reviewer,
    });

    writeFileSync(releaseFile, "go");
    await waitFor(() => runsFor(coder), (runs) => runs[0]?.status !== "running");
    await drainHeartbeatRunsToQuiescence(db, heartbeat);

    expect((await runsFor(coder))[0]?.status).toBe("succeeded");
    expect(await runsFor(reviewer)).toHaveLength(0);
    const thirdRuns = (await runsFor(third)).filter(isAssignmentRun);
    expect(thirdRuns).toHaveLength(1);
    expect(thirdRuns[0]?.status).toBe("succeeded");
  }, 60_000);

  it("refuses to record a hand-off on a run that already finished", async () => {
    const { companyId, issueId, coder, reviewer, releaseFile } = await seed(0);
    await wake(coder, issueId);
    const [holder] = await waitFor(() => runsFor(coder), (runs) => runs[0]?.status === "running");
    writeFileSync(releaseFile, "go");
    await waitFor(() => runsFor(coder), (runs) => runs[0]?.status !== "running");

    // The route then falls back to the verified stop, which is a no-op here.
    expect(await recordLegacyAgentSelfHandoff(db, {
      companyId, runId: holder!.id, agentId: coder, issueId, assigneeAgentId: reviewer, mode: "deferred",
    })).toBe(false);
    expect(existsSync(releaseFile)).toBe(true);
  }, 60_000);
});
