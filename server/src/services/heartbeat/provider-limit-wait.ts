import { createHash } from "node:crypto";
import { and, desc, eq, gte, inArray, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, agentWakeupRequests, heartbeatRuns, issueComments } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { AI_CONNECTION_POOL_WAIT_RETRY_REASON } from "../../modules/run-dispatch/index.js";
import { parseObject } from "../../adapters/utils.js";
import { parseProviderQuotaClockReset, parseProviderQuotaDatedReset } from "../recovery/service.js";

// Ported from upstream e37ab23dbc (#19246) for the legacy adapter path, with
// one addition: the limit is held per provider account, not per agent. Every
// local agent shares one Claude login, so one agent's "weekly limit" applies
// to all of them (PEN-256).

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

/** Run errors that record an exhausted provider allowance. */
const PROVIDER_LIMIT_ERROR_CODES = ["provider_quota"];
/** Weekly limits report a reset days ahead, so evidence stays valid for a week. */
const PROVIDER_LIMIT_EVIDENCE_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** One hold never lasts longer than this; the retry then re-reads the evidence. */
const PROVIDER_LIMIT_MAX_HOLD_MS = 24 * 60 * 60_000;
/** With no reported reset, let one run test the account again after this. */
export const PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS = 15 * 60_000;
/** A probe that has run this long without a limit failure proved the account works. */
export const PROVIDER_LIMIT_PROBE_TRUST_MS = 5 * 60_000;
const LIMIT_EVIDENCE_ROWS = 50;

/** Adapter env keys that select which provider login a local CLI uses. */
const ACCOUNT_ENV_KEYS = [
  "HOME", "CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
  "CODEX_HOME", "OPENAI_API_KEY",
];

/**
 * Agents with the same adapter and the same login-selecting env share one
 * provider account. Values are hashed so secrets never leave this function.
 */
export function providerAccountKey(agent: Pick<Agent, "adapterType" | "adapterConfig">): string {
  const env = parseObject(parseObject(agent.adapterConfig).env);
  const selected = ACCOUNT_ENV_KEYS.filter((key) => env[key] !== undefined && env[key] !== null && env[key] !== "")
    .map((key) => [key, env[key]]);
  if (selected.length === 0) return `${agent.adapterType}:host`;
  return `${agent.adapterType}:${createHash("sha256").update(JSON.stringify(selected)).digest("hex").slice(0, 16)}`;
}

/** The reset a limit failure reported, read at the time the failure happened. */
export function providerLimitResetAt(
  failure: { error: string | null; resultJson: unknown },
  observedAt: Date,
): { resetAt: Date; resetReported: boolean } {
  const error = failure.error ?? "";
  const resultJson = parseObject(failure.resultJson);
  const reported = parseProviderQuotaDatedReset(error, observedAt) ?? parseProviderQuotaClockReset(error, observedAt);
  const persistedRaw = resultJson.providerQuotaRetryNotBefore ?? resultJson.retryNotBefore;
  const persisted = typeof persistedRaw === "string" ? new Date(persistedRaw) : null;
  const persistedValid = persisted && Number.isFinite(persisted.getTime()) && persisted > observedAt ? persisted : null;
  // The persisted retry time is a recovery schedule and can be earlier than the
  // provider's reset (a weekly limit), so the later of the two wins.
  const candidates = [reported, persistedValid].filter((value): value is Date => value !== null);
  if (candidates.length === 0) {
    return { resetAt: new Date(observedAt.getTime() + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS), resetReported: false };
  }
  return { resetAt: new Date(Math.max(...candidates.map((value) => value.getTime()))), resetReported: reported !== null };
}

export type ProviderAccountLimit =
  | { state: "limited"; resetAt: Date; resetReported: boolean; sourceRunId: string; sourceAgentId: string }
  | { state: "probing"; probeRunId: string; probeTrustedAt: Date; sourceRunId: string }
  | null;

/**
 * The account's latest limit, from the recent runs of every agent on it. A
 * later successful run clears older evidence. After the reset passes, the
 * first run to start is the probe; others wait until it fails or has run
 * long enough to prove the allowance is back.
 */
export async function providerAccountLimit(db: Db, input: {
  companyId: string;
  agent: Pick<Agent, "id" | "adapterType" | "adapterConfig">;
  runId: string;
  now: Date;
}): Promise<ProviderAccountLimit> {
  const accountKey = providerAccountKey(input.agent);
  const poolAgentIds = (await db
    .select({ id: agents.id, adapterType: agents.adapterType, adapterConfig: agents.adapterConfig })
    .from(agents)
    .where(and(eq(agents.companyId, input.companyId), eq(agents.adapterType, input.agent.adapterType))))
    .filter((row) => providerAccountKey(row) === accountKey)
    .map((row) => row.id);
  if (poolAgentIds.length === 0) return null;
  const now = input.now.getTime();
  const observedAt = sql<Date>`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`;
  // A run that started under another adapter (before an agent switched
  // providers) used another account; unrecorded adapters count as this one.
  const sameAdapter = sql`coalesce(${heartbeatRuns.runnerProfileJson} #>> '{adapterDispatch,adapterType}', ${input.agent.adapterType}) = ${input.agent.adapterType}`;
  const rows = await db
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status,
      error: heartbeatRuns.error,
      resultJson: heartbeatRuns.resultJson,
      observedAt: observedAt.mapWith(heartbeatRuns.updatedAt),
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      inArray(heartbeatRuns.agentId, poolAgentIds),
      ne(heartbeatRuns.id, input.runId),
      gte(heartbeatRuns.startedAt, new Date(now - PROVIDER_LIMIT_EVIDENCE_WINDOW_MS)),
      sameAdapter,
      or(eq(heartbeatRuns.status, "succeeded"), inArray(heartbeatRuns.errorCode, PROVIDER_LIMIT_ERROR_CODES)),
    ))
    .orderBy(desc(observedAt))
    .limit(LIMIT_EVIDENCE_ROWS);
  let latest: { resetAt: Date; resetReported: boolean; sourceRunId: string; sourceAgentId: string } | null = null;
  for (const row of rows) {
    // The provider accepted work after this point, so its allowance was restored.
    if (row.status === "succeeded") break;
    const reset = providerLimitResetAt(row, row.observedAt);
    if (!latest || reset.resetAt > latest.resetAt) {
      latest = { ...reset, sourceRunId: row.id, sourceAgentId: row.agentId };
    }
  }
  if (!latest) return null;
  if (latest.resetAt.getTime() > now) {
    return { state: "limited", ...latest, resetAt: new Date(Math.min(latest.resetAt.getTime(), now + PROVIDER_LIMIT_MAX_HOLD_MS)) };
  }
  // The reset passed but nothing has succeeded since. The earliest run that
  // started after the reset is the probe; this run is the probe when none is.
  const probe = await db
    .select({ id: heartbeatRuns.id, startedAt: heartbeatRuns.startedAt })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      inArray(heartbeatRuns.agentId, poolAgentIds),
      eq(heartbeatRuns.status, "running"),
      gte(heartbeatRuns.startedAt, latest.resetAt),
      sameAdapter,
    ))
    .orderBy(heartbeatRuns.startedAt, heartbeatRuns.id)
    .limit(1)
    .then((found) => found[0] ?? null);
  if (!probe?.startedAt || probe.id === input.runId) return null;
  const probeTrustedAt = new Date(probe.startedAt.getTime() + PROVIDER_LIMIT_PROBE_TRUST_MS);
  if (probeTrustedAt.getTime() <= now) return null;
  return { state: "probing", probeRunId: probe.id, probeTrustedAt, sourceRunId: latest.sourceRunId };
}

/** A person asked for this run: an on-demand run, a user's wake, or a user's comment. */
export async function isPersonTriggeredRun(db: Db, run: HeartbeatRun): Promise<boolean> {
  if (run.invocationSource === "on_demand") return true;
  if (run.wakeupRequestId) {
    const wake = await db
      .select({ requestedByActorType: agentWakeupRequests.requestedByActorType })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, run.wakeupRequestId))
      .then((rows) => rows[0] ?? null);
    if (wake?.requestedByActorType === "user") return true;
  }
  const commentId = parseObject(run.contextSnapshot).wakeCommentId;
  if (typeof commentId === "string" && /^[0-9a-f-]{36}$/i.test(commentId)) {
    const comment = await db
      .select({ authorUserId: issueComments.authorUserId })
      .from(issueComments)
      .where(eq(issueComments.id, commentId))
      .then((rows) => rows[0] ?? null);
    if (comment?.authorUserId) return true;
  }
  return false;
}

export interface ProviderLimitWaitDependencies {
  isEnabled: () => Promise<boolean>;
  setRunStatusIfRunning: (runId: string, status: "cancelled", patch: {
    error: string; errorCode: string; finishedAt: Date; resultJson: Record<string, unknown>;
    contextSnapshot: Record<string, unknown>;
  }) => Promise<{ updated: boolean; run?: HeartbeatRun | null }>;
  setWakeupStatus: (wakeupRequestId: string | null | undefined, status: "cancelled", patch: { finishedAt: Date; error: string }) => Promise<unknown>;
  appendRunEvent: (run: HeartbeatRun, event: {
    eventType: string; stream: "system"; level: "warn"; message: string; payload: Record<string, unknown>;
  }) => Promise<unknown>;
  scheduleBoundedRetryForRun: (run: HeartbeatRun, agent: Agent, opts: {
    now: Date; retryReason: string; wakeReason: string; maxAttempts: number; delayMs: number;
  }) => Promise<{ outcome: string }>;
  releaseIssueExecutionAndPromote: (run: HeartbeatRun) => Promise<unknown>;
  finalizeAgentStatus: (agentId: string, outcome: "cancelled") => Promise<unknown>;
}

/** Holds automated work while the agent's provider account is out of allowance. */
export function createProviderLimitWait(db: Db, deps: ProviderLimitWaitDependencies) {
  const {
    isEnabled, setRunStatusIfRunning, setWakeupStatus, appendRunEvent, scheduleBoundedRetryForRun,
    releaseIssueExecutionAndPromote, finalizeAgentStatus,
  } = deps;

  /**
   * An agent whose provider account recently reported an exhausted allowance
   * would fail new work the same way. Before any workspace or provider work,
   * hold the wake until the reported reset and retry it then. A run a person
   * triggered, a native run resuming its admitted lease, a conversation turn,
   * and pool routing (which selects another account) still start, so a person
   * can always test it. Legacy recovery retries (transient_failure_retry) hold
   * like any automated wake: they would fail on the same allowance.
   */
  async function deferRunForProviderLimit(
    run: HeartbeatRun,
    agent: Agent,
    options: { resumingAdmittedRun: boolean; conversation: boolean; issueAssigneeAgentId: string | null },
  ): Promise<boolean> {
    if (options.resumingAdmittedRun || options.conversation) return false;
    if (parseObject(parseObject(agent.runtimeConfig).aiConnection).mode === "router") return false;
    const now = new Date();
    let limit: ProviderAccountLimit;
    try {
      if (!(await isEnabled())) return false;
      if (await isPersonTriggeredRun(db, run)) return false;
      limit = await providerAccountLimit(db, { companyId: run.companyId, agent, runId: run.id, now });
    } catch (err) {
      // Missing evidence must not stop work; the provider still reports its own limit.
      logger.warn({ err, runId: run.id }, "provider limit evidence unavailable before dispatch");
      return false;
    }
    if (!limit) return false;
    const retryAt = limit.state === "limited" ? limit.resetAt : limit.probeTrustedAt;
    const retryAtIso = retryAt.toISOString();
    const message = limit.state === "limited"
      ? `The provider usage limit for this agent's account is expected to reset at ${retryAtIso}${
        limit.resetReported ? "" : " (no reset time was reported, so Paperclip tests the account again then)"
      }. Paperclip will start this work then.`
      : `The provider usage limit reset has passed and run ${limit.probeRunId} is testing the account. Paperclip will start this work by ${retryAtIso}.`;
    // As in the pool wait: a non-assignee wake holds no execution lock, and its
    // retry is only kept when the snapshot says it was deferred as a non-assignee.
    const contextSnapshot = {
      ...parseObject(run.contextSnapshot),
      aiConnectionBusyDeferredWhileAssignee: options.issueAssigneeAgentId === agent.id,
    };
    const cancelled = await setRunStatusIfRunning(run.id, "cancelled", {
      contextSnapshot,
      error: message, errorCode: "provider_limit_wait", finishedAt: now,
      resultJson: {
        executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false },
        providerLimitWait: limit.state === "limited"
          ? { state: "limited", resetAt: retryAtIso, resetReported: limit.resetReported, sourceRunId: limit.sourceRunId,
            sourceAgentId: limit.sourceAgentId, accountKey: providerAccountKey(agent) }
          : { state: "probing", retryAt: retryAtIso, probeRunId: limit.probeRunId, sourceRunId: limit.sourceRunId,
            accountKey: providerAccountKey(agent) },
        cancellation: {
          source: "control_plane", expected: true, initiator: { type: "system" },
          reason: "Waiting for the provider usage limit to reset", recordedAt: now.toISOString(),
        },
        retryAt: retryAtIso,
      },
    });
    if (!cancelled.updated) return true;
    const deferred = cancelled.run ?? { ...run, contextSnapshot };
    // The cancellation is committed. From here the wake must either gain its
    // retry or release its task lock; diagnostics never decide that.
    let scheduled = false;
    try {
      // Scheduling is idempotent per source run, so one more attempt is safe.
      for (let attempt = 1; attempt <= 2 && !scheduled; attempt += 1) {
        try {
          // Each wait is one retry; the wait lane does not spend the failure budget.
          const retry = await scheduleBoundedRetryForRun(deferred, agent, {
            now, retryReason: AI_CONNECTION_POOL_WAIT_RETRY_REASON, wakeReason: "provider_limit_retry",
            maxAttempts: (run.scheduledRetryAttempt ?? 0) + 1,
            delayMs: Math.max(1000, retryAt.getTime() - now.getTime() + 1000),
          });
          scheduled = retry.outcome === "scheduled";
          if (!scheduled) break;
        } catch (err) {
          logger.warn({ err, runId: run.id, attempt }, "failed to schedule the provider limit retry");
        }
      }
      await appendRunEvent(deferred, {
        eventType: "lifecycle", stream: "system", level: "warn",
        message: scheduled
          ? `Waiting for the provider usage limit (${limit.state}) until ${retryAtIso} before starting work`
          : `The provider usage limit holds until ${retryAtIso}; this wake could not schedule its retry and released the task`,
        payload: { state: limit.state, retryAt: retryAtIso, sourceRunId: limit.sourceRunId, retryScheduled: scheduled },
      }).catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to record the provider limit wait"));
      await setWakeupStatus(run.wakeupRequestId, "cancelled", { finishedAt: now, error: message })
        .catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to settle the provider limit wakeup"));
    } finally {
      try {
        if (!scheduled) await releaseIssueExecutionAndPromote(deferred);
      } finally {
        await finalizeAgentStatus(run.agentId, "cancelled");
      }
    }
    return true;
  }

  return { deferRunForProviderLimit };
}
