import { and, eq, gte, inArray, isNotNull, isNull, lt, ne, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, goals, heartbeatRuns, issues } from "@paperclipai/db";
import type {
  TeamUtilizationDay,
  TeamUtilizationGoalTeam,
  TeamUtilizationReport,
  TeamUtilizationStuckIssue,
  TeamUtilizationUnassignedGroup,
} from "@paperclipai/shared";
import { executionIssueCondition } from "./issue-visibility.js";

// Team pass line v0 (PEN-372, the CPO's team_pass.py). A team "passes" a day
// when both hold:
//   A  agents that ran at least once in the window / agents on the roster >= 30%
//   B  no stuck tickets (see STUCK_* below)
// Days run 02:00 -> next day 02:00 UTC so the numbers line up with the daily
// report, which is cut at 02:00.
//
// v0.2 (PEN-452 / PEN-453, CAO 11-29) judges each top-level goal on its own:
// the goal's team is its owner plus everyone under them on the reporting
// chain, and A and B are measured inside that team. Agents under no goal owner
// are only counted. The company-wide verdict stays as one row for comparison
// with the daily reports since 11-23.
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
  title: string | null;
  reportsTo: string | null;
  createdAt: Date;
};

/** A top-level goal with an owner; its owner heads the goal's team. */
export type TeamUtilizationGoal = {
  id: string;
  title: string;
  ownerAgentId: string;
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
  goals: TeamUtilizationGoal[];
};

// Colleague mirrors (agents titled "…的镜像") and their reports, when they sit
// under no goal owner, get their own unassigned row.
const MIRROR_TITLE_MARK = "的镜像";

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

/** Walks up from the agent itself; the first agent `hit` accepts wins. Stops at the roster edge or a cycle. */
function climb(
  byId: Map<string, TeamUtilizationAgent>,
  agentId: string,
  hit: (agent: TeamUtilizationAgent) => boolean,
): string | null {
  const seen = new Set<string>();
  let id: string | null = agentId;
  while (id && byId.has(id) && !seen.has(id)) {
    const agent: TeamUtilizationAgent = byId.get(id)!;
    if (hit(agent)) return id;
    seen.add(id);
    id = agent.reportsTo;
  }
  return null;
}

/**
 * Which goal owner's team each agent is on: the nearest goal owner up its
 * reporting chain, itself included. Agents with none land in an unassigned
 * group instead: "mirror" under a colleague mirror, otherwise "staff".
 */
export function assignGoalTeams(roster: TeamUtilizationAgent[], ownerIds: Set<string>) {
  const byId = new Map(roster.map((agent) => [agent.id, agent]));
  const ownerOf = new Map<string, string>();
  const unassignedOf = new Map<string, TeamUtilizationUnassignedGroup["key"]>();
  for (const agent of roster) {
    const owner = climb(byId, agent.id, (candidate) => ownerIds.has(candidate.id));
    if (owner) {
      ownerOf.set(agent.id, owner);
      continue;
    }
    const mirror = climb(byId, agent.id, (candidate) => (candidate.title ?? "").includes(MIRROR_TITLE_MARK));
    unassignedOf.set(agent.id, mirror ? "mirror" : "staff");
  }
  return { ownerOf, unassignedOf };
}

const UNASSIGNED_LABELS: Record<TeamUtilizationUnassignedGroup["key"], string> = {
  staff: "管理 / 幕僚",
  mirror: "同事镜像",
};

/** One window's A for a set of agents, roster as of the window's end so a day before a hire isn't diluted. */
function measureDays(
  agentsInScope: TeamUtilizationAgent[],
  activeAgentIdsByDay: Set<string>[],
  firstStart: number,
  now: Date,
): TeamUtilizationDay[] {
  return activeAgentIdsByDay.map((active, index) => {
    const since = new Date(firstStart + index * DAY_MS);
    const until = new Date(since.getTime() + DAY_MS);
    const roster = agentsInScope.filter((agent) => agent.createdAt < until);
    const activeAgents = roster.filter((agent) => active.has(agent.id)).length;
    return {
      date: since.toISOString().slice(0, 10),
      since: since.toISOString(),
      until: until.toISOString(),
      partial: until > now,
      activeAgents,
      rosterAgents: roster.length,
      ratePercent: percent(activeAgents, roster.length),
      activeRatePass: roster.length > 0 && activeAgents / roster.length >= TEAM_UTILIZATION_ACTIVE_RATE_LINE,
    };
  });
}

function gapsOf(today: TeamUtilizationDay, stuck: TeamUtilizationStuckIssue[]): string[] {
  const gaps: string[] = [];
  if (!today.activeRatePass) {
    const needed = Math.ceil(TEAM_UTILIZATION_ACTIVE_RATE_LINE * today.rosterAgents) - today.activeAgents;
    gaps.push(`A 差 ${Math.max(needed, 0)} 个 agent`);
  }
  if (stuck.length > 0) gaps.push(`B 有 ${stuck.length} 张卡死单`);
  return gaps;
}

export function summarizeTeamUtilization(input: TeamUtilizationInput): TeamUtilizationReport {
  const { now } = input;
  const todayStart = teamUtilizationWindowStart(now);
  const dayCount = input.activeAgentIdsByDay.length;
  const firstStart = todayStart.getTime() - (dayCount - 1) * DAY_MS;

  const days = measureDays(input.agents, input.activeAgentIdsByDay, firstStart, now);
  const today = days[days.length - 1]!;

  const names = new Map(input.agents.map((agent) => [agent.id, agent.name]));
  const ownerIds = new Set(input.goals.map((goal) => goal.ownerAgentId));
  const { ownerOf, unassignedOf } = assignGoalTeams(input.agents, ownerIds);
  // Two goals with one owner share the team; each goal still gets its own block.
  const goalTeams: TeamUtilizationGoalTeam[] = [...input.goals]
    .sort((a, b) => a.title.localeCompare(b.title))
    .map((goal) => {
      const members = input.agents.filter((agent) => ownerOf.get(agent.id) === goal.ownerAgentId);
      const memberIds = new Set(members.map((agent) => agent.id));
      const teamDays = measureDays(members, input.activeAgentIdsByDay, firstStart, now);
      const stuck = input.stuck.filter((issue) => issue.assigneeAgentId != null && memberIds.has(issue.assigneeAgentId));
      const gaps = gapsOf(teamDays[teamDays.length - 1]!, stuck);
      return {
        goalId: goal.id,
        goalTitle: goal.title,
        ownerAgentId: goal.ownerAgentId,
        ownerName: names.get(goal.ownerAgentId) ?? goal.ownerAgentId,
        days: teamDays,
        stuck,
        pass: gaps.length === 0,
        gaps,
      };
    });

  const todayActive = input.activeAgentIdsByDay[dayCount - 1] ?? new Set<string>();
  const unassigned: TeamUtilizationUnassignedGroup[] = (["staff", "mirror"] as const).map((key) => {
    const members = input.agents.filter((agent) => unassignedOf.get(agent.id) === key);
    return {
      key,
      label: UNASSIGNED_LABELS[key],
      activeAgents: members.filter((agent) => todayActive.has(agent.id)).length,
      rosterAgents: members.length,
    };
  });
  const stuckOutsideGoals = input.stuck.filter(
    (issue) => issue.assigneeAgentId == null || !ownerOf.has(issue.assigneeAgentId),
  );

  const rosterIds = new Set(input.agents.map((agent) => agent.id));
  const agentsWithOpenWork = [...input.openWorkAgentIds].filter((id) => rosterIds.has(id)).length;
  const gaps = gapsOf(today, input.stuck);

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
    goalTeams,
    unassigned,
    stuckOutsideGoals,
    pass: gaps.length === 0,
    gaps,
  };
}

export function teamUtilizationService(db: Db) {
  async function loadRoster(companyId: string): Promise<TeamUtilizationAgent[]> {
    return db
      .select({
        id: agents.id,
        name: agents.name,
        title: agents.title,
        reportsTo: agents.reportsTo,
        createdAt: agents.createdAt,
      })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated")));
  }

  async function loadGoals(companyId: string): Promise<TeamUtilizationGoal[]> {
    const rows = await db
      .select({ id: goals.id, title: goals.title, ownerAgentId: goals.ownerAgentId })
      .from(goals)
      .where(and(eq(goals.companyId, companyId), isNull(goals.parentId), isNotNull(goals.ownerAgentId)));
    return rows.map((row) => ({ ...row, ownerAgentId: row.ownerAgentId! }));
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
        assigneeAgentId: issues.assigneeAgentId,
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
      assigneeAgentId: row.assigneeAgentId,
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
      const [roster, goalRows, activeAgentIdsByDay, openWorkAgentIds, stuck] = await Promise.all([
        loadRoster(companyId),
        loadGoals(companyId),
        loadActiveByDay(companyId, firstStart, end, TEAM_UTILIZATION_DAYS),
        loadOpenWorkAgentIds(companyId),
        loadStuck(companyId, now, options.readCondition),
      ]);
      return summarizeTeamUtilization({ now, agents: roster, activeAgentIdsByDay, openWorkAgentIds, stuck, goals: goalRows });
    },
  };
}
