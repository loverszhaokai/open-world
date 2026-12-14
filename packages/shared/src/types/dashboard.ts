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

/** `现状` in the kai-requests table; the writer only uses these four (PEN-528). */
export type KaiRequestStatus = "待做" | "在做" | "已上线" | "不做";

export interface KaiRequestItem {
  /** `单号` as written, e.g. "PEN-140" or "PEN-135 / 153". */
  identifier: string;
  summary: string;
  proposedOn: string;
  status: KaiRequestStatus;
  /** `上线日` "MM-DD", null while not shipped. */
  shippedOn: string | null;
  /** `提出→上线天数`, null while not shipped. */
  days: number | null;
}

/** O2: Kai's own requests (PEN-529), from the `kai-requests` document on PEN-528. */
export interface OkrProgressKaiRequestsBlock extends OkrProgressBlockBase {
  /** This block's own threshold: the document is refreshed daily at 07:00 UTC. */
  staleAfterHours: number;
  /** Rows whose status is 待做 or 在做, counted from the table. */
  openCount: number | null;
  /** Median `提出→上线天数` over 已上线 rows, counted from the table. */
  medianDays: number | null;
  /** Open rows first, then the rest in document order. */
  items: KaiRequestItem[];
}

/** An "a / b" cell; null when the cell isn't two whole numbers. */
export interface OkrProgressFraction {
  done: number;
  total: number;
}

/** One row of the report's "目标完成度" table (PEN-544), header names in comments. */
export interface OkrProgressGoalCompletionRow {
  /** `目标` as written, e.g. "26Q4 O2". */
  goal: string;
  /** O1/O2 read out of `目标`; null when neither. */
  key: "O1" | "O2" | null;
  /** `指标到线` "8 / 18"; null for "不在本仪表盘" and the like. */
  metrics: OkrProgressFraction | null;
  /** `单做完 / 接`. */
  issues: OkrProgressFraction;
  /** `非例行做完 / 接`. */
  nonRoutine: OkrProgressFraction | null;
  /** `例行做完 / 接`. */
  routine: OkrProgressFraction | null;
  /** `近 7 天做完`. */
  done7d: number | null;
  /** `近 7 天上线`. */
  shipped7d: number | null;
  /** `里程碑` as written ("W1（11-30）9 / 12；…"); null when "无". */
  milestones: string | null;
}

/** "完成了多少" per goal (PEN-545), from the same dashboard report as the O2 block. */
export interface OkrProgressGoalCompletionBlock extends OkrProgressBlockBase {
  rows: OkrProgressGoalCompletionRow[];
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
  kaiRequests: OkrProgressKaiRequestsBlock;
  goalCompletion: OkrProgressGoalCompletionBlock;
  /** Live from the goals table, so always current. */
  objectives: OkrProgressObjective[];
}

/**
 * Where a ticket stands on the release train (PEN-460):
 * scheduled = the forecast puts it on a train within the horizon;
 * waiting = approved and queued, but not on any train within the horizon;
 * blocked = the train won't take it as is (no APPROVED, red line not cleared, …);
 * not_queued = approved, but neither in QUEUE nor in_review with the release officer;
 * merged = folded into another ticket, ships with it.
 */
export type ReleaseTrainTicketState = "scheduled" | "waiting" | "blocked" | "not_queued" | "merged";

export interface ReleaseTrainTicket {
  /** Evidence-backed kind; absent on older servers. */
  kind?: "plain" | "redline" | "extra" | "recovery";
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
  /** Evidence-backed kind; absent on older servers. */
  kind?: "plain" | "redline" | "extra" | "recovery";
  version: string;
  departsAt: string;
  /** Started but no RELEASES.md row yet. */
  running: boolean;
  /** The 17:00 red-line train: red-line tickets only, one at a time (PEN-462). */
  redline: boolean;
  tickets: string[];
}

export interface ReleaseTrainRun {
  /** Evidence-backed kind; absent on older servers. */
  kind?: "plain" | "redline" | "extra" | "recovery";
  version: string;
  departsAt: string;
  outcome: "shipped" | "empty" | "not_run";
  tickets: string[];
  deployedAt: string | null;
  commit: string | null;
  /** Empty / not-run reason, cut out of the RELEASES.md result cell. */
  reason: string | null;
  /** Tickets train.sh deferred on this train, with its reason (`顺延 PEN-N: …`). */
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

/** One ticket's train line on its detail page (PEN-475); `none` = not on the train at all. */
export interface ReleaseTrainIssueStatus {
  /** Evidence-backed kind; absent on older servers. */
  kind?: "plain" | "redline" | "extra" | "recovery";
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
