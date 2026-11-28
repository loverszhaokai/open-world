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

export interface TeamUtilizationLine {
  headAgentId: string;
  headName: string;
  activeAgents: number;
  rosterAgents: number;
  ratePercent: number;
}

export interface TeamUtilizationStuckIssue {
  id: string;
  identifier: string | null;
  title: string;
  blockedHours: number;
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
  /** Today's active rate per reporting line. */
  lines: TeamUtilizationLine[];
  pass: boolean;
  /** Why today fails, one entry per failed condition. */
  gaps: string[];
}
