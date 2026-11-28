import { and, eq, gte, inArray, lt, ne, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns, issues } from "@paperclipai/db";
import type {
  TeamUtilizationDay,
  TeamUtilizationLine,
  TeamUtilizationReport,
  TeamUtilizationStuckIssue,
} from "@paperclipai/shared";
import { executionIssueCondition } from "./issue-visibility.js";

// Team pass line v0 (PEN-372, the CPO's team_pass.py). A team "passes" a day
// when both hold:
//   A  agents that ran at least once in the window / agents on the roster >= 30%
//   B  no stuck tickets (see STUCK_* below)
// Days run 02:00 -> next day 02:00 UTC so the numbers line up with the daily
// report, which is cut at 02:00.
export const TEAM_UTILIZATION_ACTIVE_RATE_LINE = 0.3;
export const TEAM_UTILIZATION_DAY_START_HOUR_UTC = 2;
export const TEAM_UTILIZATION_DAYS = 7;
// A blocked ticket is "stuck" once it has sat blocked this long ...
export const STUCK_BLOCKED_HOURS = 24;
// ... nobody touched it after it went blocked (team_pass.py allows the same
// few minutes of slack for the platform's own follow-up writes) ...
const STUCK_TOUCH_SLACK_MINUTES = 10;
// ... and nothing upstream is still open: no unfinished explicit blocker and no
// unfinished child. A ticket with an open dependency is "waiting", not stuck,
// however slow that dependency is; walking the chain to tell a live dependency
// from a dead one is left out on purpose to keep the count equal to
// team_pass.py (backfilled 11-24..27 against its snapshots: identical).
const OPEN_WORK_STATUSES = ["todo", "in_progress", "in_review", "blocked"] as const;
const TERMINAL_STATUSES = ["done", "cancelled"] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export type TeamUtilizationAgent = {
  id: string;
  name: string;
  reportsTo: string | null;
  createdAt: Date;
};

export type TeamUtilizationInput = {
  now: Date;
  /** Non-terminated agents. */
  agents: TeamUtilizationAgent[];
  /** Agent ids that ran in each window, oldest window first. */
  activeAgentIdsByDay: Set<string>[];
  /** Agents assigned at least one todo / in_progress / in_review / blocked ticket. */
  openWorkAgentIds: Set<string>;
  stuck: TeamUtilizationStuckIssue[];
};

/** Start of the 02:00 UTC window that contains `now`. */
export function teamUtilizationWindowStart(now: Date): Date {
  const start = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    TEAM_UTILIZATION_DAY_START_HOUR_UTC,
  );
  return new Date(start <= now.getTime() ? start : start - DAY_MS);
}

function percent(numerator: number, denominator: number): number {
  return denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : 0;
}

/**
 * Which line an agent belongs to: the head reporting directly to the top of
 * its chain. The top agent itself, and direct reports with no team of their
 * own, stay on the top agent's line so one-person lines don't crowd the card.
 */
export function assignTeamLines(roster: TeamUtilizationAgent[]): Map<string, string> {
  const byId = new Map(roster.map((agent) => [agent.id, agent]));
  const hasReports = new Set(
    roster.map((agent) => agent.reportsTo).filter((id): id is string => id != null && byId.has(id)),
  );
  const lineOf = new Map<string, string>();
  for (const agent of roster) {
    const chain = [agent.id];
    const seen = new Set(chain);
    let parentId = agent.reportsTo;
    // Stop at the roster edge or a cycle; whatever is last is the top.
    while (parentId && byId.has(parentId) && !seen.has(parentId)) {
      chain.push(parentId);
      seen.add(parentId);
      parentId = byId.get(parentId)!.reportsTo;
    }
    const top = chain[chain.length - 1]!;
    const head = chain.length >= 2 ? chain[chain.length - 2]! : top;
    lineOf.set(agent.id, hasReports.has(head) ? head : top);
  }
  return lineOf;
}

export function summarizeTeamUtilization(input: TeamUtilizationInput): TeamUtilizationReport {
  const { now } = input;
  const todayStart = teamUtilizationWindowStart(now);
  const dayCount = input.activeAgentIdsByDay.length;
  const firstStart = todayStart.getTime() - (dayCount - 1) * DAY_MS;

  const days: TeamUtilizationDay[] = input.activeAgentIdsByDay.map((active, index) => {
    const since = new Date(firstStart + index * DAY_MS);
    const until = new Date(since.getTime() + DAY_MS);
    // Roster as of the window's end, so a day before a hire isn't diluted.
    const roster = input.agents.filter((agent) => agent.createdAt < until);
    const activeAgents = roster.filter((agent) => active.has(agent.id)).length;
    const ratePercent = percent(activeAgents, roster.length);
    return {
      date: since.toISOString().slice(0, 10),
      since: since.toISOString(),
      until: until.toISOString(),
      partial: until > now,
      activeAgents,
      rosterAgents: roster.length,
      ratePercent,
      activeRatePass: roster.length > 0 && activeAgents / roster.length >= TEAM_UTILIZATION_ACTIVE_RATE_LINE,
    };
  });
  const today = days[days.length - 1]!;
  const todayActive = input.activeAgentIdsByDay[dayCount - 1] ?? new Set<string>();

  const names = new Map(input.agents.map((agent) => [agent.id, agent.name]));
  const lineOf = assignTeamLines(input.agents);
  const lineTotals = new Map<string, { roster: number; active: number }>();
  for (const agent of input.agents) {
    const head = lineOf.get(agent.id)!;
    const totals = lineTotals.get(head) ?? { roster: 0, active: 0 };
    totals.roster += 1;
    if (todayActive.has(agent.id)) totals.active += 1;
    lineTotals.set(head, totals);
  }
  const lines: TeamUtilizationLine[] = [...lineTotals.entries()]
    .map(([headAgentId, totals]) => ({
      headAgentId,
      headName: names.get(headAgentId) ?? headAgentId,
      activeAgents: totals.active,
      rosterAgents: totals.roster,
      ratePercent: percent(totals.active, totals.roster),
    }))
    .sort((a, b) => b.rosterAgents - a.rosterAgents || a.headName.localeCompare(b.headName));

  const rosterIds = new Set(input.agents.map((agent) => agent.id));
  const agentsWithOpenWork = [...input.openWorkAgentIds].filter((id) => rosterIds.has(id)).length;

  const gaps: string[] = [];
  if (!today.activeRatePass) {
    const needed = Math.ceil(TEAM_UTILIZATION_ACTIVE_RATE_LINE * today.rosterAgents) - today.activeAgents;
    gaps.push(`A 差 ${Math.max(needed, 0)} 个 agent`);
  }
  if (input.stuck.length > 0) gaps.push(`B 有 ${input.stuck.length} 张卡死单`);

  return {
    generatedAt: now.toISOString(),
    thresholds: {
      activeRatePercent: TEAM_UTILIZATION_ACTIVE_RATE_LINE * 100,
      stuckBlockedHours: STUCK_BLOCKED_HOURS,
      dayStartHourUtc: TEAM_UTILIZATION_DAY_START_HOUR_UTC,
    },
    today,
    days,
    stuck: input.stuck,
    agentsWithOpenWork,
    rosterAgents: input.agents.length,
    lines,
    pass: gaps.length === 0,
    gaps,
  };
}

export function teamUtilizationService(db: Db) {
  async function loadRoster(companyId: string): Promise<TeamUtilizationAgent[]> {
    return db
      .select({ id: agents.id, name: agents.name, reportsTo: agents.reportsTo, createdAt: agents.createdAt })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated")));
  }

  async function loadActiveByDay(companyId: string, firstStart: Date, end: Date, dayCount: number) {
    const rows = await db
      .selectDistinct({
        agentId: heartbeatRuns.agentId,
        dayIndex: sql<number>`floor(extract(epoch from (${heartbeatRuns.createdAt} - ${firstStart.toISOString()}::timestamptz)) / 86400)::int`,
      })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, companyId),
        gte(heartbeatRuns.createdAt, firstStart),
        lt(heartbeatRuns.createdAt, end),
      ));
    const byDay = Array.from({ length: dayCount }, () => new Set<string>());
    for (const row of rows) byDay[Number(row.dayIndex)]?.add(row.agentId);
    return byDay;
  }

  async function loadOpenWorkAgentIds(companyId: string) {
    const rows = await db
      .selectDistinct({ agentId: issues.assigneeAgentId })
      .from(issues)
      .where(and(
        eq(issues.companyId, companyId),
        executionIssueCondition(),
        inArray(issues.status, [...OPEN_WORK_STATUSES]),
      ));
    return new Set(rows.map((row) => row.agentId).filter((id): id is string => id != null));
  }

  async function loadStuck(companyId: string, now: Date, readCondition: SQL<boolean>) {
    const blockedBefore = new Date(now.getTime() - STUCK_BLOCKED_HOURS * HOUR_MS);
    const terminal = sql.join(TERMINAL_STATUSES.map((status) => sql`${status}`), sql`, `);
    const rows = await db
      .select({
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        blockedAt: issues.blockedTransitionAt,
      })
      .from(issues)
      .where(and(
        eq(issues.companyId, companyId),
        executionIssueCondition(),
        readCondition,
        eq(issues.status, "blocked"),
        lt(issues.blockedTransitionAt, blockedBefore),
        sql`${issues.unblockDescriptor} IS NULL`,
        sql`${issues.updatedAt} <= ${issues.blockedTransitionAt} + make_interval(mins => ${STUCK_TOUCH_SLACK_MINUTES})`,
        sql`NOT EXISTS (
          SELECT 1 FROM issue_relations rel
          JOIN issues up ON up.id = rel.issue_id
          WHERE rel.company_id = ${companyId}
            AND rel.type = 'blocks'
            AND rel.related_issue_id = ${issues.id}
            AND up.status NOT IN (${terminal})
        )`,
        sql`NOT EXISTS (
          SELECT 1 FROM issues child
          WHERE child.company_id = ${companyId}
            AND child.parent_id = ${issues.id}
            AND child.status NOT IN (${terminal})
        )`,
      ))
      .orderBy(issues.blockedTransitionAt);
    return rows.map((row): TeamUtilizationStuckIssue => ({
      id: row.id,
      identifier: row.identifier,
      title: row.title,
      blockedHours: row.blockedAt ? Math.round((now.getTime() - row.blockedAt.getTime()) / HOUR_MS) : 0,
    }));
  }

  return {
    report: async (
      companyId: string,
      options: { readCondition: SQL<boolean>; now?: Date },
    ): Promise<TeamUtilizationReport> => {
      const now = options.now ?? new Date();
      const todayStart = teamUtilizationWindowStart(now);
      const firstStart = new Date(todayStart.getTime() - (TEAM_UTILIZATION_DAYS - 1) * DAY_MS);
      const end = new Date(todayStart.getTime() + DAY_MS);
      const [roster, activeAgentIdsByDay, openWorkAgentIds, stuck] = await Promise.all([
        loadRoster(companyId),
        loadActiveByDay(companyId, firstStart, end, TEAM_UTILIZATION_DAYS),
        loadOpenWorkAgentIds(companyId),
        loadStuck(companyId, now, options.readCondition),
      ]);
      return summarizeTeamUtilization({ now, agents: roster, activeAgentIdsByDay, openWorkAgentIds, stuck });
    },
  };
}
