import { and, eq, inArray } from "drizzle-orm";
import { issues, type Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { issueService } from "./issues.js";

/**
 * Early warning for the host Claude login's weekly quota (PEN-1259).
 *
 * Agents on this host run on the `claude_local:host` login, which AI
 * connections do not manage, so the quota page cannot see it. Once an hour this
 * reads `seven_day.utilization` / `resets_at` for that login and opens one task
 * for the configured user per tier (80%, 95%) per weekly window.
 *
 * Credential rules (r2 gate):
 *  1. The token only lives in memory for the request. Nothing here logs it or
 *     writes it into an issue, activity row or result; failures log the HTTP
 *     status (or a fixed reason) only.
 *  2. Read-only: `readClaudeToken()` reads the credentials file and skips an
 *     expired token. Nothing refreshes it or writes `~/.claude/.credentials.json`.
 *  3. The alert carries only the percentage and the reset time, never an
 *     account identifier.
 *
 * Failures never alert and never touch runs: the check is its own timer.
 */

export const CLAUDE_WEEK_QUOTA_ALERT_ORIGIN_KIND = "claude_week_quota_alert";
export const CLAUDE_WEEK_QUOTA_ALERT_INTERVAL_MS = 60 * 60 * 1000;
export const CLAUDE_WEEK_QUOTA_ALERT_STARTUP_DELAY_MS = 2 * 60 * 1000;
export const CLAUDE_WEEK_QUOTA_ALERT_TIERS = [80, 95] as const;

export type ClaudeWeekQuotaAlertTier = (typeof CLAUDE_WEEK_QUOTA_ALERT_TIERS)[number];

export interface ClaudeWeekQuotaAlertConfig {
  companyId: string;
  userId: string;
  projectId: string | null;
}

/** Off unless both the company and the recipient are configured. */
export function readClaudeWeekQuotaAlertConfig(env: NodeJS.ProcessEnv = process.env): ClaudeWeekQuotaAlertConfig | null {
  const companyId = env.PAPERCLIP_CLAUDE_WEEK_QUOTA_ALERT_COMPANY_ID?.trim();
  const userId = env.PAPERCLIP_CLAUDE_WEEK_QUOTA_ALERT_USER_ID?.trim();
  if (!companyId || !userId) return null;
  return { companyId, userId, projectId: env.PAPERCLIP_CLAUDE_WEEK_QUOTA_ALERT_PROJECT_ID?.trim() || null };
}

export const CLAUDE_WEEK_QUOTA_READER_UNAVAILABLE = "quota reader unavailable";

/** The two adapter functions this check needs, and nothing else. */
export interface ClaudeQuotaReader {
  readClaudeToken: ClaudeWeekQuotaAlertDeps["readToken"];
  fetchClaudeUsage: ClaudeWeekQuotaAlertDeps["fetchUsage"];
}

/**
 * Loaded lazily, per check, and never at module load.
 *
 * A top-level `import { fetchClaudeUsage } from "@paperclipai/adapter-claude-local/server"`
 * is a boot-time dependency on a brand-new export of a workspace package. When
 * the deployed tree resolves that package to an older copy, the server exits 1
 * before it can log anything — that is what rolled `pc-2026.12.11-17` back and
 * cost ~8 minutes of downtime (PEN-1789). An unresolvable reader has to cost
 * one warn line, like every other read failure here, not the process.
 */
export async function loadClaudeQuotaReader(
  load: () => Promise<unknown> = () => import("@paperclipai/adapter-claude-local/server"),
): Promise<ClaudeQuotaReader | null> {
  let mod: Partial<ClaudeQuotaReader>;
  try {
    mod = (await load()) as Partial<ClaudeQuotaReader>;
  } catch {
    return null;
  }
  if (typeof mod?.readClaudeToken !== "function" || typeof mod?.fetchClaudeUsage !== "function") return null;
  return { readClaudeToken: mod.readClaudeToken, fetchClaudeUsage: mod.fetchClaudeUsage };
}

export type ClaudeWeekQuotaAlertResult =
  | { status: "unavailable"; reason: string }
  | { status: "below_threshold"; usedPercent: number; resetsAt: string }
  | { status: "already_alerted"; usedPercent: number; resetsAt: string; tier: ClaudeWeekQuotaAlertTier }
  | { status: "alerted"; usedPercent: number; resetsAt: string; tier: ClaudeWeekQuotaAlertTier; issueId: string };

export interface ClaudeWeekQuotaAlertDeps {
  readToken: () => Promise<string | null>;
  fetchUsage: (token: string) => Promise<{ seven_day?: { utilization?: number | null; resets_at?: string | null } | null }>;
  /** Tiers already alerted for this weekly window. */
  alertedTiers: (windowKey: string) => Promise<ClaudeWeekQuotaAlertTier[]>;
  createAlert: (input: ClaudeWeekQuotaAlertIssue) => Promise<{ id: string }>;
}

export interface ClaudeWeekQuotaAlertIssue {
  tier: ClaudeWeekQuotaAlertTier;
  usedPercent: number;
  resetsAt: string;
  originId: string;
  title: string;
  description: string;
  priority: "high" | "critical";
}

/** Only the status code survives; anything else becomes a fixed reason. */
export function describeQuotaFetchError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const status = /returned (\d{3})\b/.exec(message)?.[1];
  if (status) return `http ${status}`;
  if (error instanceof Error && error.name === "AbortError") return "timeout";
  return "request failed";
}

/**
 * `resets_at` identifies the weekly window. Round it to the hour so sub-second
 * drift between polls cannot reopen an alert for the same window.
 */
export function weekWindowKey(resetsAt: string): string | null {
  const ms = Date.parse(resetsAt);
  if (!Number.isFinite(ms)) return null;
  const hour = 60 * 60 * 1000;
  return new Date(Math.round(ms / hour) * hour).toISOString();
}

function formatResetsAt(windowKey: string): string {
  const utc = windowKey.slice(0, 16).replace("T", " ");
  const beijing = new Date(Date.parse(windowKey) + 8 * 60 * 60 * 1000).toISOString().slice(0, 16).replace("T", " ");
  return `${utc} UTC（北京时间 ${beijing}）`;
}

export function buildClaudeWeekQuotaAlertIssue(
  usedPercent: number,
  tier: ClaudeWeekQuotaAlertTier,
  windowKey: string,
): ClaudeWeekQuotaAlertIssue {
  const resets = formatResetsAt(windowKey);
  const shown = Math.floor(usedPercent);
  const next = tier === 80
    ? "到 95% 会再提醒一次。"
    : "这是本周最后一次提醒，用满后 agent 会因额度失败，直到重置。";
  return {
    tier,
    usedPercent,
    resetsAt: windowKey,
    originId: `${windowKey}:${tier}`,
    title: `Claude 周额度已用 ${shown}%（过 ${tier}% 线），考虑换号`,
    description: [
      `本机 agent 共用的 Claude 登录，本周额度已用 **${shown}%**，过了 ${tier}% 提醒线。`,
      "",
      `- 本周额度重置时间：${resets}`,
      `- ${next}`,
      "",
      "要做的：决定是否换号，或在重置前减少 agent 负载。处理完把这张单关掉即可。",
      "",
      "这张单由服务端每小时自动检查生成（PEN-1259），同一周每档只开一次。只含百分比和重置时间，不含账号信息。",
    ].join("\n"),
    priority: tier >= 95 ? "critical" : "high",
  };
}

export async function runClaudeWeekQuotaCheck(deps: ClaudeWeekQuotaAlertDeps): Promise<ClaudeWeekQuotaAlertResult> {
  let token: string | null;
  try {
    token = await deps.readToken();
  } catch {
    return { status: "unavailable", reason: "credential unreadable" };
  }
  if (!token) return { status: "unavailable", reason: "no unexpired host login" };

  let usage: Awaited<ReturnType<ClaudeWeekQuotaAlertDeps["fetchUsage"]>>;
  try {
    usage = await deps.fetchUsage(token);
  } catch (error) {
    return { status: "unavailable", reason: describeQuotaFetchError(error) };
  }

  // The current API reports 0-100. Read it as-is: toPercent() would turn an
  // early-week 0.9 into 90% and raise a false alert.
  const utilization = usage?.seven_day?.utilization;
  const resetsAt = usage?.seven_day?.resets_at;
  if (typeof utilization !== "number" || !Number.isFinite(utilization) || typeof resetsAt !== "string") {
    return { status: "unavailable", reason: "seven_day missing" };
  }
  const windowKey = weekWindowKey(resetsAt);
  if (!windowKey) return { status: "unavailable", reason: "resets_at unparseable" };

  const reached = CLAUDE_WEEK_QUOTA_ALERT_TIERS.filter((tier) => utilization >= tier);
  const tier = reached[reached.length - 1];
  if (tier === undefined) return { status: "below_threshold", usedPercent: utilization, resetsAt: windowKey };

  // Jumping straight past 95% sends one alert, not two.
  const alerted = await deps.alertedTiers(windowKey);
  if (alerted.some((done) => done >= tier)) {
    return { status: "already_alerted", usedPercent: utilization, resetsAt: windowKey, tier };
  }
  const created = await deps.createAlert(buildClaudeWeekQuotaAlertIssue(utilization, tier, windowKey));
  return { status: "alerted", usedPercent: utilization, resetsAt: windowKey, tier, issueId: created.id };
}

export function claudeWeekQuotaAlertService(
  db: Db,
  config: ClaudeWeekQuotaAlertConfig,
  loadReader: () => Promise<ClaudeQuotaReader | null> = loadClaudeQuotaReader,
) {
  const depsFor = (reader: ClaudeQuotaReader): ClaudeWeekQuotaAlertDeps => ({
    readToken: () => reader.readClaudeToken(),
    fetchUsage: (token) => reader.fetchClaudeUsage(token),
    alertedTiers: async (windowKey) => {
      const rows = await db
        .select({ originId: issues.originId })
        .from(issues)
        .where(and(
          eq(issues.companyId, config.companyId),
          eq(issues.originKind, CLAUDE_WEEK_QUOTA_ALERT_ORIGIN_KIND),
          inArray(issues.originId, CLAUDE_WEEK_QUOTA_ALERT_TIERS.map((tier) => `${windowKey}:${tier}`)),
        ));
      return CLAUDE_WEEK_QUOTA_ALERT_TIERS.filter((tier) => rows.some((row) => row.originId === `${windowKey}:${tier}`));
    },
    createAlert: async (alert) => {
      const issue = await issueService(db).create(config.companyId, {
        title: alert.title,
        description: alert.description,
        status: "todo",
        priority: alert.priority,
        assigneeUserId: config.userId,
        projectId: config.projectId,
        originKind: CLAUDE_WEEK_QUOTA_ALERT_ORIGIN_KIND,
        originId: alert.originId,
        idempotencyKey: `${CLAUDE_WEEK_QUOTA_ALERT_ORIGIN_KIND}:${alert.originId}`,
      });
      return { id: issue.id };
    },
  });

  return {
    tick: async (): Promise<ClaudeWeekQuotaAlertResult> => {
      const reader = await loadReader();
      const result: ClaudeWeekQuotaAlertResult = reader
        ? await runClaudeWeekQuotaCheck(depsFor(reader))
        : { status: "unavailable", reason: CLAUDE_WEEK_QUOTA_READER_UNAVAILABLE };
      if (result.status === "unavailable") {
        logger.warn({ reason: result.reason }, "claude week quota check skipped");
      } else if (result.status === "alerted") {
        logger.info(
          { usedPercent: result.usedPercent, resetsAt: result.resetsAt, tier: result.tier, issueId: result.issueId },
          "claude week quota alert opened",
        );
      }
      return result;
    },
  };
}
