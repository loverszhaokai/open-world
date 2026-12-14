import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, instanceSettings, issues,
} from "@paperclipai/db";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "@paperclipai/shared";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import {
  createProviderLimitRelease, decideProviderLimitRelease, PROVIDER_LIMIT_PROBE_INTERVAL_MS, PROVIDER_LIMIT_RELEASE_ACTION,
} from "../services/heartbeat/provider-limit-release.js";
import { recoveryService } from "../services/recovery/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
if (!embeddedPostgresSupport.supported) {
  console.warn(`Skipping provider limit release tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`);
}

const MIN = 60_000;

describe("provider limit release decision", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  const ago = (minutes: number) => new Date(now.getTime() - minutes * MIN);

  it("releases everything once the account is proven, whatever the probe clock says", () => {
    expect(decideProviderLimitRelease({ latestLimitAt: ago(1), recovered: true, probeInFlight: false, lastProbeAt: ago(1) }, now))
      .toBe("recovered");
  });

  it("probes at most once per interval, never soon after a limit, and not while a probe runs", () => {
    const base = { latestLimitAt: ago(61), recovered: false, probeInFlight: false, lastProbeAt: null };
    expect(decideProviderLimitRelease(base, now)).toBe("probe");
    expect(decideProviderLimitRelease({ ...base, latestLimitAt: ago(59) }, now)).toBeNull();
    expect(decideProviderLimitRelease({ ...base, lastProbeAt: ago(59) }, now)).toBeNull();
    expect(decideProviderLimitRelease({ ...base, probeInFlight: true }, now)).toBeNull();
    expect(PROVIDER_LIMIT_PROBE_INTERVAL_MS).toBeLessThanOrEqual(60 * MIN);
  });
});

/**
 * Work waiting on an exhausted provider allowance resumes before the parsed
 * weekly reset: all of it once a run on the same account works again, and
 * otherwise one probe per hour (PEN-1260).
 */
describeEmbeddedPostgres("provider limit release (PEN-1260)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  const adapterTypes = ["claude_local", "codex_local"] as const;
  const dispatched = new Set<string>();
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-provider-limit-release-");
    db = createDb(tempDb.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-provider-limit-release-"));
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
  }, 120_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    for (const adapterType of adapterTypes) unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await tempDb?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function setFlag(enabled: boolean) {
    await db.insert(instanceSettings)
      .values({ singletonKey: "default", general: {}, experimental: { enableProviderLimitWait: enabled } })
      .onConflictDoUpdate({ target: [instanceSettings.singletonKey], set: { experimental: { enableProviderLimitWait: enabled } } });
  }

  /** A company whose agents A and B share one Claude login, plus C on Codex. */
  async function seed() {
    const companyId = randomUUID();
    const userId = `release-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Release user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Provider limit release fixture", issuePrefix: `R${companyId.slice(0, 6).toUpperCase()}` });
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
    const issueFor = async (agentId: string, status = "in_progress") => {
      const id = randomUUID();
      issueNumber += 1;
      await db.insert(issues).values({ id, companyId, title: `Task ${issueNumber}`, status, assigneeAgentId: agentId, responsibleUserId: userId, issueNumber });
      return id;
    };
    return { companyId, userId, a, b, c, issueFor };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  async function run(f: Fixture, agentId: string, values: Partial<typeof heartbeatRuns.$inferInsert>) {
    const [row] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId, invocationSource: "automation", triggerDetail: "system", ...values,
    }).returning();
    return row!;
  }

  /** A run that hit the provider limit, finishing at `finishedAt`. */
  const limitFailure = (f: Fixture, agentId: string, finishedAt: Date, issueId?: string) => run(f, agentId, {
    status: "failed", errorCode: "provider_quota", error: "You've hit your weekly limit",
    startedAt: new Date(finishedAt.getTime() - MIN), finishedAt,
    resultJson: { errorFamily: "provider_quota", providerQuotaRetryNotBefore: new Date(finishedAt.getTime() + 32 * 60 * MIN).toISOString() },
    ...(issueId ? { contextSnapshot: { issueId } } : {}),
  });
  const success = (f: Fixture, agentId: string, startedAt: Date, finishedAt: Date) =>
    run(f, agentId, { status: "succeeded", startedAt, finishedAt });

  /** A transient retry of a limit failure, waiting for the parsed reset. */
  async function waitingRetry(f: Fixture, agentId: string, issueId: string, failedAt: Date) {
    const source = await limitFailure(f, agentId, failedAt, issueId);
    return run(f, agentId, {
      status: "scheduled_retry", retryOfRunId: source.id, scheduledRetryAttempt: 1,
      scheduledRetryReason: "transient_failure", scheduledRetryAt: new Date(failedAt.getTime() + 32 * 60 * MIN),
      contextSnapshot: { issueId },
    });
  }

  /** A provider quota monitor armed at the parsed reset, as the recovery sweep does. */
  async function quotaMonitor(f: Fixture, agentId: string, issueId: string, failedAt: Date) {
    const source = await limitFailure(f, agentId, failedAt, issueId);
    const nextCheckAt = new Date(failedAt.getTime() + 32 * 60 * MIN);
    await db.update(issues).set({
      monitorNextCheckAt: nextCheckAt,
      executionPolicy: {
        mode: "normal", commentRequired: true, stages: [],
        monitor: {
          nextCheckAt: nextCheckAt.toISOString(), kind: "external_service", scheduledBy: "assignee",
          serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, externalRef: source.id, recoveryPolicy: "wake_owner",
        },
      },
    }).where(eq(issues.id, issueId));
    return source;
  }

  function mockedRelease() {
    const deps = {
      triggerIssueMonitor: vi.fn(async () => ({ outcome: "triggered" })),
      retryScheduledRetryNow: vi.fn(async () => ({ outcome: "promoted" })),
    };
    const release = createProviderLimitRelease(db, deps);
    const releasedIssueIds = () => [
      ...deps.triggerIssueMonitor.mock.calls.map(call => (call as unknown as [string])[0]),
      ...deps.retryScheduledRetryNow.mock.calls.map(call => (call as unknown as [{ issueId: string }])[0].issueId),
    ];
    return { deps, release, releasedIssueIds };
  }

  it("releases every wait on the account once a run started after the limit succeeds, and leaves other accounts alone", async () => {
    const f = await seed();
    const now = new Date();
    const ago = (minutes: number) => new Date(now.getTime() - minutes * MIN);
    const retryIssue = await f.issueFor(f.b);
    const monitorIssue = await f.issueFor(f.a);
    const otherAccountIssue = await f.issueFor(f.c);
    await waitingRetry(f, f.b, retryIssue, ago(30));
    await quotaMonitor(f, f.a, monitorIssue, ago(30));
    await waitingRetry(f, f.c, otherAccountIssue, ago(30));
    // A on the same login worked again 10 minutes after the limit.
    await success(f, f.a, ago(20), ago(18));

    const { deps, release, releasedIssueIds } = mockedRelease();
    expect(await release.tickProviderLimitReleases(now, { companyId: f.companyId })).toEqual({ released: 2, probes: 0 });

    expect(releasedIssueIds().sort()).toEqual([retryIssue, monitorIssue].sort());
    expect(deps.triggerIssueMonitor).toHaveBeenCalledWith(monitorIssue, expect.objectContaining({ actorType: "system" }));
    const activity = await db.select().from(activityLog)
      .where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, PROVIDER_LIMIT_RELEASE_ACTION)));
    expect(activity.map(row => row.entityId).sort()).toEqual([retryIssue, monitorIssue].sort());
    expect(activity.every(row => (row.details as { mode?: string }).mode === "recovered")).toBe(true);
  });

  it("does not release while the same account is still limited", async () => {
    const f = await seed();
    const now = new Date();
    const ago = (minutes: number) => new Date(now.getTime() - minutes * MIN);
    const issueId = await f.issueFor(f.b);
    await waitingRetry(f, f.b, issueId, ago(30));
    // A run that started before the limit says nothing about it, even though it finished after.
    await success(f, f.a, ago(45), ago(5));
    const { release, releasedIssueIds } = mockedRelease();
    expect(await release.tickProviderLimitReleases(now, { companyId: f.companyId })).toEqual({ released: 0, probes: 0 });

    // A later limit failure on the same login outweighs an earlier success.
    const g = await seed();
    const gIssue = await g.issueFor(g.b);
    await waitingRetry(g, g.b, gIssue, ago(40));
    await success(g, g.a, ago(30), ago(25));
    await limitFailure(g, g.a, ago(2));
    expect(await release.tickProviderLimitReleases(now, { companyId: g.companyId })).toEqual({ released: 0, probes: 0 });
    expect(releasedIssueIds()).toEqual([]);
  });

  it("while the quota is still used up, releases one probe per hour and never the whole backlog", async () => {
    const f = await seed();
    const now = new Date();
    const at = (minutes: number) => new Date(now.getTime() + minutes * MIN);
    const backlog = [await f.issueFor(f.a), await f.issueFor(f.b), await f.issueFor(f.b)];
    await quotaMonitor(f, f.a, backlog[0]!, at(-120));
    await waitingRetry(f, f.b, backlog[1]!, at(-120));
    await waitingRetry(f, f.b, backlog[2]!, at(-118));
    const { release, releasedIssueIds } = mockedRelease();
    const tick = (minutes: number) => release.tickProviderLimitReleases(at(minutes), { companyId: f.companyId });

    expect(await tick(0)).toEqual({ released: 0, probes: 1 });
    // The monitor is the probe: it resumes without spending the retry budget.
    expect(releasedIssueIds()).toEqual([backlog[0]]);
    expect(await tick(0)).toEqual({ released: 0, probes: 0 });
    expect(await tick(30)).toEqual({ released: 0, probes: 0 });

    // The probe failed on the limit again at +40m: the next probe waits an hour from it.
    await limitFailure(f, f.a, at(40));
    expect(await tick(90)).toEqual({ released: 0, probes: 0 });
    expect(await tick(101)).toEqual({ released: 0, probes: 1 });
    expect(releasedIssueIds()).toHaveLength(2);

    // A run that is testing the account right now is the probe.
    const h = await seed();
    const hIssue = await h.issueFor(h.b);
    await waitingRetry(h, h.b, hIssue, at(-120));
    await run(h, h.a, { status: "running", startedAt: at(-2) });
    expect(await release.tickProviderLimitReleases(now, { companyId: h.companyId })).toEqual({ released: 0, probes: 0 });
  });

  it("sends released work through normal dispatch: a still-limited account holds it again, a proven one runs it", async () => {
    await setFlag(true);
    try {
      const f = await seed();
      const ago = (minutes: number) => new Date(Date.now() - minutes * MIN);
      await limitFailure(f, f.a, ago(70));
      const issueId = await f.issueFor(f.b);
      const wake = await heartbeat.wakeup(f.b, {
        source: "automation", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId }, contextSnapshot: { issueId },
      });
      await heartbeat.drainActiveRunExecutions();
      const [held] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wake!.id));
      expect(held).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
      const waiting = async () => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.b)))
        .find(row => row.status === "scheduled_retry");
      const firstRetry = await waiting();
      expect(firstRetry).toBeDefined();

      // The hourly probe starts the wait, but dispatch still reads the limit
      // evidence and holds it again before any provider work.
      expect(await heartbeat.tickProviderLimitReleases(new Date(), { companyId: f.companyId })).toEqual({ released: 0, probes: 1 });
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      expect(dispatched.has(firstRetry!.id)).toBe(false);
      const [reheld] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, firstRetry!.id));
      expect(reheld).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait" });
      const secondRetry = await waiting();
      expect(secondRetry).toBeDefined();

      // A on the same login works again: the wait is released and runs.
      await success(f, f.a, ago(1), new Date());
      expect(await heartbeat.tickProviderLimitReleases(new Date(), { companyId: f.companyId })).toEqual({ released: 1, probes: 0 });
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      expect(dispatched.has(secondRetry!.id)).toBe(true);
    } finally {
      await setFlag(false);
    }
  }, 60_000);

  it("releases a wait that cannot start only once, and does not let it hold the probe slot (r2 review)", async () => {
    const f = await seed();
    const ago = (minutes: number) => new Date(Date.now() - minutes * MIN);
    // A quota monitor whose dispatch is refused: its source run is B's, the task is A's,
    // so the monitor path answers 409 and keeps monitorNextCheckAt.
    const blocked = await f.issueFor(f.a);
    await quotaMonitor(f, f.b, blocked, ago(120));
    await success(f, f.a, ago(20), ago(18));

    const tick = (at = new Date()) => heartbeat.tickProviderLimitReleases(at, { companyId: f.companyId });
    expect(await tick()).toEqual({ released: 1, probes: 0 });
    expect(await tick()).toEqual({ released: 0, probes: 0 });
    expect(await tick()).toEqual({ released: 0, probes: 0 });
    const [kept] = await db.select().from(issues).where(eq(issues.id, blocked));
    expect(kept!.monitorNextCheckAt).not.toBeNull();
    const releases = await db.select().from(activityLog)
      .where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, PROVIDER_LIMIT_RELEASE_ACTION)));
    expect(releases).toHaveLength(1);
    expect((releases[0]!.details as { outcome?: string }).outcome).toBe("failed");

    // Probe mode: the refused monitor takes one probe, then the next hour's probe goes to the real retry.
    const g = await seed();
    const gBlocked = await g.issueFor(g.a);
    await quotaMonitor(g, g.b, gBlocked, ago(120));
    const gRetryIssue = await g.issueFor(g.b);
    await waitingRetry(g, g.b, gRetryIssue, ago(119));
    const gTick = (at: Date) => heartbeat.tickProviderLimitReleases(at, { companyId: g.companyId });
    const now = new Date();
    expect(await gTick(now)).toEqual({ released: 0, probes: 1 });
    expect(await gTick(new Date(now.getTime() + 61 * MIN))).toEqual({ released: 0, probes: 1 });
    expect(await gTick(new Date(now.getTime() + 122 * MIN))).toEqual({ released: 0, probes: 0 });
    const gReleases = await db.select().from(activityLog)
      .where(and(eq(activityLog.companyId, g.companyId), eq(activityLog.action, PROVIDER_LIMIT_RELEASE_ACTION)));
    expect(gReleases.map(row => row.entityId).sort()).toEqual([gBlocked, gRetryIssue].sort());
  }, 60_000);

  describe("a provider quota failure with no retry arms the quota monitor (PEN-605 gap)", () => {
    const recovery = () => recoveryService(db, { enqueueWakeup: vi.fn(async () => null) as never });

    it("arms the monitor for the assignee of a plain in_review task", async () => {
      const f = await seed();
      const issueId = await f.issueFor(f.a, "in_review");
      const failed = await limitFailure(f, f.a, new Date(), issueId);

      const armed = await recovery().armProviderQuotaMonitorForUnretriedRun(failed.id);

      expect(armed).not.toBeNull();
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(issue!.monitorNextCheckAt).not.toBeNull();
      expect(issue!.executionPolicy).toMatchObject({
        monitor: { serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME, externalRef: failed.id },
      });
    });

    it("never replaces another monitor, and ignores failures that are not a provider quota", async () => {
      const f = await seed();
      const monitored = await f.issueFor(f.a);
      const nextCheckAt = new Date(Date.now() + 10 * MIN);
      await db.update(issues).set({ monitorNextCheckAt: nextCheckAt }).where(eq(issues.id, monitored));
      const quota = await limitFailure(f, f.a, new Date(), monitored);
      expect(await recovery().armProviderQuotaMonitorForUnretriedRun(quota.id)).toBeNull();
      const [kept] = await db.select().from(issues).where(eq(issues.id, monitored));
      expect(kept!.monitorNextCheckAt?.getTime()).toBe(nextCheckAt.getTime());

      const plain = await f.issueFor(f.a);
      const other = await run(f, f.a, {
        status: "failed", errorCode: "adapter_failed", error: "exit 1", startedAt: new Date(), finishedAt: new Date(),
        contextSnapshot: { issueId: plain },
      });
      expect(await recovery().armProviderQuotaMonitorForUnretriedRun(other.id)).toBeNull();
    });
  });
});
