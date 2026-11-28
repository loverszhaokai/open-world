import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, authUsers, companies, companyMemberships, createDb, heartbeatRunEvents, heartbeatRuns, instanceSettings,
  issueComments, issues,
} from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import {
  createProviderLimitWait, PROVIDER_LIMIT_PROBE_TRUST_MS, providerAccountKey, providerLimitResetAt,
} from "../services/heartbeat/provider-limit-wait.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
if (!embeddedPostgresSupport.supported) {
  console.warn(`Skipping provider limit wait tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`);
}

describe("provider limit reset parsing", () => {
  it("reads a dated weekly reset and prefers it over an earlier recovery schedule", () => {
    const observedAt = new Date("2026-11-23T01:06:26Z");
    expect(providerLimitResetAt({
      error: "ACP agent reported a terminal limit failure.\nYou've hit your weekly limit · resets Nov 27, 3am (UTC)",
      resultJson: { providerQuotaRetryNotBefore: "2026-11-23T22:04:30.227Z" },
    }, observedAt)).toEqual({ resetAt: new Date("2026-11-27T03:00:00Z"), resetReported: true });
  });

  it("falls back to a short recheck when no reset is reported", () => {
    const observedAt = new Date("2026-11-23T01:00:00Z");
    expect(providerLimitResetAt({ error: "provider quota exceeded", resultJson: {} }, observedAt))
      .toEqual({ resetAt: new Date("2026-11-23T01:15:00Z"), resetReported: false });
  });

  it("keys the account by adapter and login env, never by agent", () => {
    expect(providerAccountKey({ adapterType: "claude_local", adapterConfig: { env: {}, model: "a" } }))
      .toBe(providerAccountKey({ adapterType: "claude_local", adapterConfig: { model: "b" } }));
    expect(providerAccountKey({ adapterType: "claude_local", adapterConfig: {} }))
      .not.toBe(providerAccountKey({ adapterType: "codex_local", adapterConfig: {} }));
    expect(providerAccountKey({ adapterType: "claude_local", adapterConfig: { env: { CLAUDE_CONFIG_DIR: "/other" } } }))
      .not.toBe(providerAccountKey({ adapterType: "claude_local", adapterConfig: {} }));
  });
});

/**
 * Agents that share a provider account must not each start new work that
 * fails on the same exhausted allowance. Automated wakes wait for the reset;
 * runs a person triggered still start.
 */
describeEmbeddedPostgres("heartbeat provider usage limit wait (shared account)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  const adapterTypes = ["claude_local", "codex_local"] as const;
  const dispatched = new Set<string>();
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  async function setFlag(enabled: boolean) {
    await db.insert(instanceSettings)
      .values({ singletonKey: "default", general: {}, experimental: { enableProviderLimitWait: enabled } })
      .onConflictDoUpdate({ target: [instanceSettings.singletonKey], set: { experimental: { enableProviderLimitWait: enabled } } });
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-provider-limit-");
    db = createDb(tempDb.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-provider-limit-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    for (const adapterType of adapterTypes) {
      registerServerAdapter({
        type: adapterType, supportsLocalAgentJwt: false,
        execute: async input => {
          dispatched.add(input.runId);
          return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
        },
        testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
      });
    }
    await setFlag(true);
  }, 120_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    for (const adapterType of adapterTypes) unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await tempDb?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  /** A company whose agents A and B share one Claude login, plus C on Codex. */
  async function seed() {
    const companyId = randomUUID();
    const userId = `limit-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Limit user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Provider limit fixture", issuePrefix: `L${companyId.slice(0, 6).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    const agent = async (name: string, adapterType: string) => {
      const id = randomUUID();
      await db.insert(agents).values({ id, companyId, name, adapterType, status: "idle", adapterConfig: { env: {} } });
      return id;
    };
    const a = await agent("Agent A", "claude_local");
    const b = await agent("Agent B", "claude_local");
    const c = await agent("Agent C", "codex_local");
    let issueNumber = 0;
    const issueFor = async (agentId: string) => {
      const id = randomUUID();
      issueNumber += 1;
      await db.insert(issues).values({ id, companyId, title: `Task ${issueNumber}`, status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber });
      return id;
    };
    return { companyId, userId, a, b, c, issueFor };
  }

  type Fixture = Awaited<ReturnType<typeof seed>>;

  async function priorRun(f: Fixture, agentId: string, values: Partial<typeof heartbeatRuns.$inferInsert>) {
    const [row] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId, invocationSource: "automation", triggerDetail: "system", ...values,
    }).returning();
    return row!;
  }

  const weeklyLimit = (minutesAgo: number, resetsInMinutes: number, adapterType = "claude_local") => {
    const reset = new Date(Date.now() + resetsInMinutes * 60_000);
    return {
      status: "failed",
      startedAt: new Date(Date.now() - (minutesAgo + 1) * 60_000),
      finishedAt: new Date(Date.now() - minutesAgo * 60_000),
      errorCode: "provider_quota",
      error: "ACP agent reported a terminal limit failure.",
      runnerProfileJson: { adapterDispatch: { adapterType } },
      // The persisted reset is what the recovery path reads back.
      resultJson: { providerQuotaRetryNotBefore: reset.toISOString() },
      reset,
    };
  };
  const insertLimit = (f: Fixture, agentId: string, limit: ReturnType<typeof weeklyLimit>) => {
    const { reset: _reset, ...values } = limit;
    return priorRun(f, agentId, values);
  };

  async function wake(agentId: string, issueId: string, opts: {
    source?: "automation" | "on_demand" | "assignment"; actor?: "user" | "system"; contextSnapshot?: Record<string, unknown>;
    reason?: string;
  } = {}) {
    const run = await heartbeat.wakeup(agentId, {
      source: opts.source ?? "automation",
      triggerDetail: opts.source === "on_demand" ? "manual" : "system",
      reason: opts.reason ?? "issue_assigned",
      payload: { issueId },
      contextSnapshot: { issueId, ...opts.contextSnapshot },
      ...(opts.actor ? { requestedByActorType: opts.actor, requestedByActorId: opts.actor === "user" ? "u" : null } : {}),
    });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    return finished!;
  }

  it("holds another agent on the same account until the reported reset, then retries", async () => {
    const f = await seed();
    const limit = weeklyLimit(3, 120);
    const source = await insertLimit(f, f.a, limit);
    const finished = await wake(f.b, await f.issueFor(f.b));

    expect(dispatched.has(finished.id)).toBe(false);
    expect(finished).toMatchObject({
      status: "cancelled",
      errorCode: "provider_limit_wait",
      resultJson: {
        executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false },
        providerLimitWait: { state: "limited", resetAt: limit.reset.toISOString(), sourceRunId: source.id, sourceAgentId: f.a },
      },
    });
    const retry = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.b)))
      .find(run => run.status === "scheduled_retry");
    expect(retry).toMatchObject({ scheduledRetryReason: "ai_connection_pool_wait" });
    expect(retry!.scheduledRetryAt!.getTime()).toBeGreaterThanOrEqual(limit.reset.getTime());
    expect(retry!.scheduledRetryAt!.getTime()).toBeLessThan(limit.reset.getTime() + 5 * 60_000);
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, finished.id));
    expect(events.some(event => event.message?.includes("provider usage limit"))).toBe(true);
    // The retry is not due before the reset.
    expect((await heartbeat.promoteDueScheduledRetries(new Date())).runIds).not.toContain(retry!.id);

    // Nothing is dropped: once the reset passes, the held wake is the probe and runs.
    await db.update(heartbeatRuns).set({ resultJson: { providerQuotaRetryNotBefore: new Date(Date.now() - 60_000).toISOString() } })
      .where(eq(heartbeatRuns.id, source.id));
    expect((await heartbeat.promoteDueScheduledRetries(new Date(retry!.scheduledRetryAt!.getTime() + 1))).runIds).toContain(retry!.id);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(dispatched.has(retry!.id)).toBe(true);
    const [resumed] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retry!.id));
    expect(resumed!.status).toBe("succeeded");
  }, 60_000);

  it("keeps a held wake for an agent that is not the issue's assignee", async () => {
    const f = await seed();
    const limit = weeklyLimit(3, 120);
    const source = await insertLimit(f, f.b, limit);
    // Issue is B's; A is woken by another agent's comment on it.
    const issueId = await f.issueFor(f.b);
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId, authorAgentId: f.c, body: "@A please look" }).returning();
    const held = await wake(f.a, issueId, { reason: "issue_commented", contextSnapshot: { wakeCommentId: comment!.id } });

    expect(held).toMatchObject({ errorCode: "provider_limit_wait", contextSnapshot: { aiConnectionBusyDeferredWhileAssignee: false } });
    const retry = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.a)))
      .find(run => run.status === "scheduled_retry");
    expect(retry).toMatchObject({ scheduledRetryReason: "ai_connection_pool_wait" });

    // Once the reset passes the retry runs instead of being dropped.
    await db.update(heartbeatRuns).set({ resultJson: { providerQuotaRetryNotBefore: new Date(Date.now() - 60_000).toISOString() } })
      .where(eq(heartbeatRuns.id, source.id));
    expect((await heartbeat.promoteDueScheduledRetries(new Date(retry!.scheduledRetryAt!.getTime() + 1))).runIds).toContain(retry!.id);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(dispatched.has(retry!.id)).toBe(true);
  }, 60_000);

  it("starts runs a person triggered: on demand, a user's wake, and a user's comment", async () => {
    const f = await seed();
    await insertLimit(f, f.a, weeklyLimit(3, 120));

    expect(dispatched.has((await wake(f.b, await f.issueFor(f.b), { source: "on_demand" })).id)).toBe(true);
    expect(dispatched.has((await wake(f.b, await f.issueFor(f.b), { source: "assignment", actor: "user" })).id)).toBe(true);

    const issueId = await f.issueFor(f.b);
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId, authorUserId: f.userId, body: "Please check this" }).returning();
    expect(dispatched.has((await wake(f.b, issueId, { contextSnapshot: { wakeCommentId: comment!.id } })).id)).toBe(true);

    // An agent's comment is still automation. (The successes above restored
    // the first account, so use a fresh one.)
    const g = await seed();
    await insertLimit(g, g.a, weeklyLimit(3, 120));
    const agentIssue = await g.issueFor(g.b);
    const [agentComment] = await db.insert(issueComments).values({ companyId: g.companyId, issueId: agentIssue, authorAgentId: g.a, body: "Handing over" }).returning();
    expect((await wake(g.b, agentIssue, { contextSnapshot: { wakeCommentId: agentComment!.id } })).errorCode).toBe("provider_limit_wait");
  }, 60_000);

  it("does not let one account's limit hold another account", async () => {
    const f = await seed();
    // Codex ran out; the Claude agents keep working, and the Codex agent waits.
    await insertLimit(f, f.c, weeklyLimit(3, 120, "codex_local"));
    expect(dispatched.has((await wake(f.b, await f.issueFor(f.b))).id)).toBe(true);
    expect((await wake(f.c, await f.issueFor(f.c))).errorCode).toBe("provider_limit_wait");

    // A Claude agent's run from before it switched off Codex is Codex evidence.
    const g = await seed();
    await insertLimit(g, g.a, weeklyLimit(3, 120, "codex_local"));
    expect(dispatched.has((await wake(g.b, await g.issueFor(g.b))).id)).toBe(true);
  }, 60_000);

  it("after the reset lets one run probe the account, then everyone once it holds", async () => {
    const f = await seed();
    const limit = weeklyLimit(30, -10);
    await insertLimit(f, f.a, limit);
    // The first wake after the reset is the probe and starts.
    expect(dispatched.has((await wake(f.b, await f.issueFor(f.b))).id)).toBe(true);

    // While a probe is still young, other wakes wait for it.
    const g = await seed();
    await insertLimit(g, g.a, weeklyLimit(30, -10));
    const probeStartedAt = new Date(Date.now() - 60_000);
    const probe = await priorRun(g, g.a, { status: "running", startedAt: probeStartedAt, runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } } });
    const held = await wake(g.b, await g.issueFor(g.b));
    expect(held).toMatchObject({
      errorCode: "provider_limit_wait",
      resultJson: { providerLimitWait: { state: "probing", probeRunId: probe.id,
        retryAt: new Date(probeStartedAt.getTime() + PROVIDER_LIMIT_PROBE_TRUST_MS).toISOString() } },
    });

    // A probe that has run long enough proves the account works.
    await db.update(heartbeatRuns).set({ startedAt: new Date(Date.now() - PROVIDER_LIMIT_PROBE_TRUST_MS - 1000) }).where(eq(heartbeatRuns.id, probe.id));
    expect(dispatched.has((await wake(g.b, await g.issueFor(g.b))).id)).toBe(true);
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, probe.id));

    // A success after the limit clears it even before the reset.
    const h = await seed();
    await insertLimit(h, h.a, weeklyLimit(30, 120));
    await priorRun(h, h.b, { status: "succeeded", startedAt: new Date(Date.now() - 10 * 60_000), finishedAt: new Date(Date.now() - 9 * 60_000) });
    expect(dispatched.has((await wake(h.b, await h.issueFor(h.b))).id)).toBe(true);
  }, 60_000);

  it("changes nothing while the switch is off", async () => {
    const f = await seed();
    await insertLimit(f, f.a, weeklyLimit(3, 120));
    await setFlag(false);
    try {
      expect(dispatched.has((await wake(f.b, await f.issueFor(f.b))).id)).toBe(true);
    } finally {
      await setFlag(true);
    }
  }, 60_000);

  it("releases the task when its retry cannot be scheduled, even if diagnostics fail", async () => {
    const f = await seed();
    await insertLimit(f, f.a, weeklyLimit(3, 120));
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.b));
    const run = await priorRun(f, f.b, { status: "running", startedAt: new Date() });
    const deps = {
      isEnabled: async () => true,
      setRunStatusIfRunning: vi.fn(async () => ({ updated: true, run: { ...run, status: "cancelled" } })),
      setWakeupStatus: vi.fn(async () => { throw new Error("wakeup write failed"); }),
      appendRunEvent: vi.fn(async () => { throw new Error("event write failed"); }),
      scheduleBoundedRetryForRun: vi.fn(async () => { throw new Error("retry write failed"); }),
      releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
      finalizeAgentStatus: vi.fn(async () => undefined),
    };
    const { deferRunForProviderLimit } = createProviderLimitWait(db, deps as never);
    await expect(deferRunForProviderLimit(run, agent!, { resumingAdmittedRun: false, conversation: false, issueAssigneeAgentId: f.b })).resolves.toBe(true);
    expect(deps.scheduleBoundedRetryForRun).toHaveBeenCalledTimes(2);
    expect(deps.releaseIssueExecutionAndPromote).toHaveBeenCalledOnce();
    expect(deps.finalizeAgentStatus).toHaveBeenCalledOnce();

    // A scheduled retry keeps the task lock for its successor.
    deps.scheduleBoundedRetryForRun.mockReset().mockResolvedValue({ outcome: "scheduled" } as never);
    deps.releaseIssueExecutionAndPromote.mockClear();
    await expect(deferRunForProviderLimit(run, agent!, { resumingAdmittedRun: false, conversation: false, issueAssigneeAgentId: f.b })).resolves.toBe(true);
    expect(deps.releaseIssueExecutionAndPromote).not.toHaveBeenCalled();

    // Recovering runs and conversation turns are never held.
    await expect(deferRunForProviderLimit(run, agent!, { resumingAdmittedRun: true, conversation: false, issueAssigneeAgentId: f.b })).resolves.toBe(false);
    await expect(deferRunForProviderLimit(run, agent!, { resumingAdmittedRun: false, conversation: true, issueAssigneeAgentId: f.b })).resolves.toBe(false);
  }, 60_000);
});
