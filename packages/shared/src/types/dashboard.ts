export interface DashboardRunActivityDay {
  date: string;
  succeeded: number;
  /**
   * True failures for the day, excluding process-loss/restart kills that were
   * later recovered by a successful retry (those are surfaced in `recovered`).
   */
  failed: number;
  /**
   * Runs that terminated in a failure state (failed/timed_out) but whose retry
   * chain eventually succeeded — e.g. restart-killed runs that recovered. Kept
   * out of `failed` so the headline failure count reflects true, unrecovered
   * failures.
   */
  recovered: number;
  other: number;
  total: number;
  /**
   * Per-error-code breakdown of the (true) `failed` count for the day, so a
   * spike can be attributed to an error class (e.g. `process_lost`,
   * `provider_quota`, `workspace_validation_failed`). Recovered runs are not
   * included here. Runs with no error code are bucketed under `unknown`.
   */
  failedByErrorCode: Record<string, number>;
}

export interface DashboardSummary {
  companyId: string;
  agents: {
    active: number;
    running: number;
    paused: number;
    error: number;
  };
  tasks: {
    open: number;
    inProgress: number;
    blocked: number;
    done: number;
  };
  costs: {
    monthSpendCents: number;
    monthBudgetCents: number;
    monthUtilizationPercent: number;
  };
  pendingApprovals: number;
  budgets: {
    activeIncidents: number;
    pendingApprovals: number;
    pausedAgents: number;
    pausedProjects: number;
  };
  runActivity: DashboardRunActivityDay[];
}

/** One 02:00 -> 02:00 UTC window of the team pass line (PEN-372 / PEN-394). */
export interface TeamUtilizationDay {
  /** Window start date, `YYYY-MM-DD` (UTC). */
  date: string;
  since: string;
  until: string;
  /** True for the window still in progress. */
  partial: boolean;
  activeAgents: number;
  rosterAgents: number;
  ratePercent: number;
  activeRatePass: boolean;
}

export interface TeamUtilizationStuckIssue {
  id: string;
  identifier: string | null;
  title: string;
  blockedHours: number;
  assigneeAgentId: string | null;
}

/**
 * The team behind one top-level goal (PEN-452, pass line v0.2): the goal's
 * owner plus everyone under them on the reporting chain. A and B are measured
 * inside the team only.
 */
export interface TeamUtilizationGoalTeam {
  goalId: string;
  goalTitle: string;
  ownerAgentId: string;
  ownerName: string;
  /** Oldest first; the last entry is today. */
  days: TeamUtilizationDay[];
  /** Stuck tickets assigned to someone in the team. */
  stuck: TeamUtilizationStuckIssue[];
  pass: boolean;
  gaps: string[];
}

/** Agents under no goal owner: counted, no pass line, in nobody's denominator. */
export interface TeamUtilizationUnassignedGroup {
  key: "staff" | "mirror";
  label: string;
  activeAgents: number;
  rosterAgents: number;
}

export interface TeamUtilizationReport {
  generatedAt: string;
  thresholds: {
    activeRatePercent: number;
    stuckBlockedHours: number;
    dayStartHourUtc: number;
  };
  today: TeamUtilizationDay;
  /** Oldest first; the last entry is `today`. */
  days: TeamUtilizationDay[];
  stuck: TeamUtilizationStuckIssue[];
  agentsWithOpenWork: number;
  rosterAgents: number;
  /** One per top-level goal with an owner, by goal title. */
  goalTeams: TeamUtilizationGoalTeam[];
  unassigned: TeamUtilizationUnassignedGroup[];
  /** Stuck tickets whose assignee is in no goal team; they only count company-wide. */
  stuckOutsideGoals: TeamUtilizationStuckIssue[];
  /** Company-wide verdict (pass line v0), kept for comparison with the daily reports since 11-23. */
  pass: boolean;
  /** Why the company-wide verdict fails, one entry per failed condition. */
  gaps: string[];
}

/** A Markdown table lifted out of a report document, cells as plain text. */
export interface OkrProgressTable {
  headers: string[];
  rows: string[][];
}

/** Where a block's numbers came from; `href` opens the document on its issue. */
export interface OkrProgressSource {
  issueId: string;
  identifier: string | null;
  issueTitle: string;
  documentKey: string;
  href: string;
}

/**
 * - `ok`: parsed against the header contract.
 * - `missing`: no source issue/document yet (nothing to link to, or only the issue).
 * - `unparsed`: the document exists but doesn't match the contract; show the link.
 */
export type OkrProgressBlockState = "ok" | "missing" | "unparsed";

interface OkrProgressBlockBase {
  state: OkrProgressBlockState;
  source: OkrProgressSource | null;
  /** When the numbers were read (ISO); null when unknown. */
  readAt: string | null;
  /** Older than `staleAfterHours`. */
  stale: boolean;
  /** Why `unparsed`/`missing`, in one line. */
  note: string | null;
}

/** O2 (platform): the iteration bot's latest "OKR 仪表盘" report. */
export interface OkrProgressPlatformBlock extends OkrProgressBlockBase {
  main: OkrProgressTable | null;
  auxiliary: OkrProgressTable | null;
  /** First paragraph under "## 建议". */
  suggestion: string | null;
}

/** O1 (user acquisition): HoPG's `o1-daily` document. */
export interface OkrProgressAcquisitionBlock extends OkrProgressBlockBase {
  table: OkrProgressTable | null;
}

export interface OkrProgressGoal {
  id: string;
  title: string;
  status: string;
  ownerAgentId: string | null;
  ownerName: string | null;
}

export interface OkrProgressObjective extends OkrProgressGoal {
  key: "O1" | "O2";
  keyResults: OkrProgressGoal[];
}

export interface OkrProgressReport {
  generatedAt: string;
  staleAfterHours: number;
  o2: OkrProgressPlatformBlock;
  o1: OkrProgressAcquisitionBlock;
  /** Live from the goals table, so always current. */
  objectives: OkrProgressObjective[];
}
