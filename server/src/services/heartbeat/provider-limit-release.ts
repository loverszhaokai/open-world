import { and, asc, desc, eq, gt, gte, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, companies, heartbeatRuns, issues } from "@paperclipai/db";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { PROVIDER_LIMIT_PROBE_TRUST_MS, providerAccountKey } from "./provider-limit-wait.js";

// PEN-1260: a trimmed local version of upstream releaseProviderLimitWaits
// (137bd29531). Upstream releases waits when the agent's connection grant
// changes; local Claude agents switch accounts without changing env, so their
// account key stays `claude_local:host` and there is no grant event. Instead,
// this release reads the account's own run evidence on the scheduler tick:
// - "recovered": a run started after the latest limit failure succeeded (or
//   has run long enough to prove the allowance is back), so every wait on that
//   account is released now;
// - "probe": the limit is older than the probe interval and nothing has proved
//   the account since, so exactly one wait is released to test it.
// Released work goes through normal dispatch; nothing here bypasses its checks.

/** Run errors that mean a wait is for an exhausted provider allowance. */
const QUOTA_WAIT_SOURCE_ERROR_CODES = ["provider_quota", "provider_limit_wait"];
/** Weekly limits report a reset days ahead, so evidence stays valid for a week. */
const LIMIT_EVIDENCE_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** At most one probe per account per interval, and none this soon after a limit failure. */
export const PROVIDER_LIMIT_PROBE_INTERVAL_MS = 60 * 60_000;
export const PROVIDER_LIMIT_RELEASE_ACTION = "issue.provider_limit_released";
const RELEASE_ACTOR_ID = "provider_limit_release";
const MAX_WAITS_PER_TICK = 200;

export type ProviderLimitReleaseMode = "recovered" | "probe";

export interface ProviderLimitWaitItem {
  kind: "monitor" | "scheduled_retry";
  companyId: string;
  issueId: string;
  agentId: string;
  /** The run whose quota failure this wait is for. */
  sourceRunId: string;
  dueAt: Date;
}

export interface ProviderLimitReleaseDependencies {
  /** The issue monitor "Check now" path: dispatches the monitor's retry now. */
  triggerIssueMonitor: (issueId: string, input: { now: Date; actorType: "system"; actorId: string }) => Promise<unknown>;
  /** The scheduled retry "Retry now" path: makes the issue's waiting retry due now. */
  retryScheduledRetryNow: (input: {
    issueId: string; now: Date; actor: { actorType: "system"; actorId: string };
  }) => Promise<{ outcome: string }>;
}

type AccountEvidence = {
  latestLimitAt: Date | null;
  recovered: boolean;
  probeInFlight: boolean;
  lastProbeAt: Date | null;
};

/** What to do with an account's waits, from its evidence alone. */
export function decideProviderLimitRelease(evidence: AccountEvidence, now: Date): ProviderLimitReleaseMode | null {
  if (evidence.recovered) return "recovered";
  const recent = (at: Date | null) => at !== null && now.getTime() - at.getTime() < PROVIDER_LIMIT_PROBE_INTERVAL_MS;
  if (recent(evidence.latestLimitAt) || recent(evidence.lastProbeAt) || evidence.probeInFlight) return null;
  return "probe";
}

export function createProviderLimitRelease(db: Db, deps: ProviderLimitReleaseDependencies) {
  /** Quota monitors and scheduled quota retries that are still waiting. */
  async function listWaits(now: Date, companyId?: string): Promise<ProviderLimitWaitItem[]> {
    const source = alias(heartbeatRuns, "provider_limit_source_run");
    const issueId = sql<string>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`;
    const retries = await db
      .select({
        companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId, issueId,
        sourceRunId: source.id, dueAt: heartbeatRuns.scheduledRetryAt,
      })
      .from(heartbeatRuns)
      .innerJoin(source, and(eq(source.id, heartbeatRuns.retryOfRunId), eq(source.companyId, heartbeatRuns.companyId)))
      .innerJoin(companies, eq(companies.id, heartbeatRuns.companyId))
      .where(and(
        eq(companies.status, "active"),
        ...(companyId ? [eq(heartbeatRuns.companyId, companyId)] : []),
        eq(heartbeatRuns.status, "scheduled_retry"),
        gt(heartbeatRuns.scheduledRetryAt, now),
        sql`${issueId} is not null`,
        inArray(source.errorCode, QUOTA_WAIT_SOURCE_ERROR_CODES),
      ))
      .orderBy(asc(heartbeatRuns.scheduledRetryAt))
      .limit(MAX_WAITS_PER_TICK);
    const externalRef = sql`${issues.executionPolicy} #>> '{monitor,externalRef}'`;
    const monitors = await db
      .select({
        companyId: issues.companyId, issueId: issues.id, agentId: heartbeatRuns.agentId,
        sourceRunId: heartbeatRuns.id, dueAt: issues.monitorNextCheckAt,
      })
      .from(issues)
      .innerJoin(companies, eq(companies.id, issues.companyId))
      .innerJoin(heartbeatRuns, and(
        sql`${heartbeatRuns.id}::text = ${externalRef}`, eq(heartbeatRuns.companyId, issues.companyId),
      ))
      .where(and(
        eq(companies.status, "active"),
        ...(companyId ? [eq(issues.companyId, companyId)] : []),
        gt(issues.monitorNextCheckAt, now),
        sql`${issues.executionPolicy} #>> '{monitor,serviceName}' = ${PROVIDER_QUOTA_MONITOR_SERVICE_NAME}`,
        inArray(issues.status, ["in_progress", "in_review"]),
        isNull(issues.assigneeUserId),
        sql`${issues.assigneeAgentId} is not null`,
      ))
      .orderBy(asc(issues.monitorNextCheckAt))
      .limit(MAX_WAITS_PER_TICK);
    // A monitor resumes with one more attempt without spending the retry
    // budget, so it is the cheaper probe; then the earliest due.
    return [
      ...monitors.map((row) => ({ ...row, kind: "monitor" as const, dueAt: row.dueAt! })),
      ...retries.map((row) => ({ ...row, kind: "scheduled_retry" as const, dueAt: row.dueAt! })),
    ];
  }

  async function readAccountEvidence(companyId: string, accountKey: string, poolAgentIds: string[], now: Date): Promise<AccountEvidence> {
    const observedAt = sql<Date>`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`;
    const latestLimit = await db
      .select({ at: observedAt.mapWith(heartbeatRuns.updatedAt) })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, companyId),
        inArray(heartbeatRuns.agentId, poolAgentIds),
        eq(heartbeatRuns.errorCode, "provider_quota"),
        gte(heartbeatRuns.startedAt, new Date(now.getTime() - LIMIT_EVIDENCE_WINDOW_MS)),
      ))
      .orderBy(desc(observedAt))
      .limit(1)
      .then((rows) => rows[0]?.at ?? null);
    let recovered = false;
    let probeInFlight = false;
    if (latestLimit) {
      // Only a run that started after the limit says anything about it: one
      // that started before may have finished on allowance it already held.
      const since = await db
        .select({ status: heartbeatRuns.status, startedAt: heartbeatRuns.startedAt })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.agentId, poolAgentIds),
          gt(heartbeatRuns.startedAt, latestLimit),
          inArray(heartbeatRuns.status, ["succeeded", "running"]),
        ));
      const trustedBefore = now.getTime() - PROVIDER_LIMIT_PROBE_TRUST_MS;
      recovered = since.some((run) =>
        run.status === "succeeded" || (run.startedAt !== null && run.startedAt.getTime() <= trustedBefore));
      probeInFlight = since.some((run) => run.status === "running");
    }
    const lastProbeAt = await db
      .select({ at: activityLog.createdAt })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.action, PROVIDER_LIMIT_RELEASE_ACTION),
        gte(activityLog.createdAt, new Date(now.getTime() - PROVIDER_LIMIT_PROBE_INTERVAL_MS)),
        sql`${activityLog.details} ->> 'mode' = 'probe'`,
        sql`${activityLog.details} ->> 'accountKey' = ${accountKey}`,
      ))
      .orderBy(desc(activityLog.createdAt))
      .limit(1)
      .then((rows) => rows[0]?.at ?? null);
    return { latestLimitAt: latestLimit, recovered, probeInFlight, lastProbeAt };
  }

  const waitKey = (wait: Pick<ProviderLimitWaitItem, "issueId" | "sourceRunId" | "dueAt">) =>
    `${wait.issueId}\u0000${wait.sourceRunId}\u0000${wait.dueAt.toISOString()}`;

  /** The waits on these tasks that an earlier tick already released. */
  async function releasedWaitKeys(companyId: string, issueIds: string[]) {
    if (issueIds.length === 0) return new Set<string>();
    const rows = await db
      .select({ entityId: activityLog.entityId, details: activityLog.details })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.action, PROVIDER_LIMIT_RELEASE_ACTION),
        eq(activityLog.entityType, "issue"),
        inArray(activityLog.entityId, [...new Set(issueIds)]),
      ));
    const keys = new Set<string>();
    for (const row of rows) {
      const details = (row.details ?? {}) as { sourceRunId?: unknown; dueAt?: unknown };
      if (typeof details.sourceRunId !== "string" || typeof details.dueAt !== "string") continue;
      const dueAt = new Date(details.dueAt);
      if (Number.isNaN(dueAt.getTime())) continue;
      keys.add(waitKey({ issueId: row.entityId, sourceRunId: details.sourceRunId, dueAt }));
    }
    return keys;
  }

  async function releaseWait(item: ProviderLimitWaitItem, mode: ProviderLimitReleaseMode, accountKey: string, now: Date) {
    const actor = { actorType: "system" as const, actorId: RELEASE_ACTOR_ID };
    let outcome: string;
    try {
      if (item.kind === "monitor") {
        await deps.triggerIssueMonitor(item.issueId, { now, ...actor });
        outcome = "triggered";
      } else {
        outcome = (await deps.retryScheduledRetryNow({ issueId: item.issueId, now, actor })).outcome;
      }
    } catch (err) {
      logger.warn({ err, issueId: item.issueId, mode }, "provider limit release could not start the waiting work");
      outcome = "failed";
    }
    // Recorded even when the start failed: a probe attempt counts against the
    // interval, so a wait that cannot start is not retried on every tick.
    await logActivity(db, {
      companyId: item.companyId, actorType: "system", actorId: RELEASE_ACTOR_ID,
      agentId: item.agentId, runId: null,
      action: PROVIDER_LIMIT_RELEASE_ACTION, entityType: "issue", entityId: item.issueId,
      details: {
        mode, accountKey, kind: item.kind, sourceRunId: item.sourceRunId,
        dueAt: item.dueAt.toISOString(), outcome,
      },
    });
    return outcome;
  }

  /**
   * Releases waiting quota work per provider account: all of it once the
   * account is proven to work again, else one probe per interval.
   */
  async function tickProviderLimitReleases(now = new Date(), options: { companyId?: string } = {}) {
    const waits = await listWaits(now, options.companyId);
    if (waits.length === 0) return { released: 0, probes: 0 };
    const companyIds = [...new Set(waits.map((wait) => wait.companyId))];
    const companyAgents = await db
      .select({ id: agents.id, companyId: agents.companyId, adapterType: agents.adapterType, adapterConfig: agents.adapterConfig })
      .from(agents)
      .where(inArray(agents.companyId, companyIds));
    const keyByAgent = new Map(companyAgents.map((agent) => [agent.id, providerAccountKey(agent)]));
    const groups = new Map<string, { companyId: string; accountKey: string; waits: ProviderLimitWaitItem[] }>();
    for (const wait of waits) {
      const accountKey = keyByAgent.get(wait.agentId);
      if (!accountKey) continue;
      const groupKey = `${wait.companyId}\u0000${accountKey}`;
      const group = groups.get(groupKey) ?? { companyId: wait.companyId, accountKey, waits: [] };
      group.waits.push(wait);
      groups.set(groupKey, group);
    }
    let released = 0;
    let probes = 0;
    for (const group of groups.values()) {
      const poolAgentIds = companyAgents
        .filter((agent) => agent.companyId === group.companyId && keyByAgent.get(agent.id) === group.accountKey)
        .map((agent) => agent.id);
      const mode = decideProviderLimitRelease(
        await readAccountEvidence(group.companyId, group.accountKey, poolAgentIds, now), now);
      if (!mode) continue;
      // Each wait is released once. A wait that could not start (a monitor
      // whose dispatch was refused keeps its nextCheckAt) must not be retried
      // on every tick, nor take the account's probe slot again.
      const alreadyReleased = await releasedWaitKeys(group.companyId, group.waits.map((wait) => wait.issueId));
      // One release per task; a task with both a monitor and a retry needs one start.
      const seen = new Set<string>();
      const targets = group.waits.filter((wait) => !alreadyReleased.has(waitKey(wait))
        && !seen.has(wait.issueId) && Boolean(seen.add(wait.issueId)));
      for (const wait of mode === "probe" ? targets.slice(0, 1) : targets) {
        await releaseWait(wait, mode, group.accountKey, now);
        if (mode === "probe") probes += 1;
        else released += 1;
      }
    }
    return { released, probes };
  }

  return { tickProviderLimitReleases, listWaits };
}
