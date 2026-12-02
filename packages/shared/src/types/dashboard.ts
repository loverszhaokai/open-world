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

/**
 * Where a ticket stands on the release train:
 * scheduled = the forecast puts it on a train within the horizon;
 * waiting = approved and queued, but not on any train within the horizon;
 * blocked = the train won't take it as is (no APPROVED, red line not cleared, …);
 * not_queued = approved, but neither in QUEUE nor in_review with the release officer;
 * merged = folded into another ticket, ships with it.
 */
export type ReleaseTrainTicketState = "scheduled" | "waiting" | "blocked" | "not_queued" | "merged";

export interface ReleaseTrainTicket {
  identifier: string;
  issueId: string;
  title: string;
  status: string;
  /** Approved head from the last roll call, 10 chars. */
  head: string | null;
  redline: string[];
  /** `@pc-…` written in QUEUE: the earliest train it may board. */
  queueSlot: string | null;
  needs: string[];
  state: ReleaseTrainTicketState;
  /** Forecast train (also set for `merged`: the train of the ticket it was folded into). */
  version: string | null;
  departsAt: string | null;
  /** Why it waits / is blocked / moved past its QUEUE slot. */
  note: string | null;
  /** In QUEUE but added after the last roll call, so DELIVERY / APPROVED aren't checked yet. */
  unverified: boolean;
}

export interface ReleaseTrainSlot {
  version: string;
  departsAt: string;
  /** Started but no RELEASES.md row yet. */
  running: boolean;
  /** The 17:00 red-line train: red-line tickets only, one at a time. */
  redline: boolean;
  tickets: string[];
}

export interface ReleaseTrainRun {
  version: string;
  departsAt: string;
  outcome: "shipped" | "empty" | "not_run";
  tickets: string[];
  deployedAt: string | null;
  commit: string | null;
  /** Empty / not-run reason, cut out of the RELEASES.md result cell. */
  reason: string | null;
  /** Tickets train.sh deferred on this train, with its reason (`顺延 KEY-N: …`). */
  deferred: { issue: string; reason: string }[];
}

export interface ReleaseTrainReport {
  /** False when there is no release dir, or none of its tickets belong to this company. */
  available: boolean;
  generatedAt: string;
  maxPerSlot: number;
  horizonSlots: number;
  /** The train whose candidates.json the approvals come from. */
  rollCallFrom: string | null;
  nextTrain: ReleaseTrainSlot | null;
  upcoming: ReleaseTrainSlot[];
  tickets: ReleaseTrainTicket[];
  /** Newest first. */
  recentTrains: ReleaseTrainRun[];
}

export type ReleaseTrainIssueState = ReleaseTrainTicketState | "shipped" | "none";

/** One ticket's train line on its detail page; `none` = not on the train at all. */
export interface ReleaseTrainIssueStatus {
  /** False when there is no release dir or the ticket isn't this company's / readable. */
  available: boolean;
  generatedAt: string;
  identifier: string;
  state: ReleaseTrainIssueState;
  /** Shipped: the train it went out on. Scheduled / merged: the forecast train. */
  version: string | null;
  departsAt: string | null;
  deployedAt: string | null;
  commit: string | null;
  head: string | null;
  redline: string[];
  queueSlot: string | null;
  needs: string[];
  /** Why it waits / is blocked / moved past its QUEUE slot (train_lib's roll-call reason when blocked). */
  note: string | null;
  unverified: boolean;
  /** Newest train that deferred it, with train.sh's reason. */
  lastDeferred: { version: string; departsAt: string; reason: string } | null;
  rollCallFrom: string | null;
}
