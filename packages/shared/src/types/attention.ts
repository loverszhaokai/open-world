import type {
  IssueThreadInteractionCanonicalResolverPolicy,
  IssueThreadInteractionEffectiveResolverPolicySource,
  IssueThreadInteractionResolverPolicyProvenance,
} from "../constants.js";
import type { InboxDismissalKind } from "./inbox-dismissal.js";

export const ATTENTION_SOURCE_KINDS = [
  "approval",
  "decision",
  "issue_thread_interaction",
  "join_request",
  "recovery_action",
  // Legacy persisted decision sources remain readable; no feed items are generated.
  "productivity_review",
  "blocker_attention",
  "review",
  "failed_run",
  "budget_alert",
  "agent_error_alert",
] as const;

export type AttentionSourceKind = (typeof ATTENTION_SOURCE_KINDS)[number];

export type AttentionSubjectKind =
  | "approval"
  | "decision"
  | "issue"
  | "interaction"
  | "join_request"
  | "recovery_action"
  | "run"
  | "budget_incident"
  | "agent";

export type AttentionSeverity = "critical" | "high" | "medium" | "low";

export interface AttentionSubject {
  kind: AttentionSubjectKind;
  id: string;
  companyId: string;
  title: string | null;
  identifier: string | null;
  status: string | null;
  href: string | null;
  metadata?: Record<string, unknown>;
}

export interface AttentionDecisionVerb {
  id: string;
  label: string;
  description: string | null;
}

export interface AttentionProjectRef {
  id: string;
  name: string;
  urlKey: string;
  color: string | null;
  icon: string | null;
}

export interface AttentionWorkspaceRef {
  id: string;
  name: string;
}

export interface AttentionQueueRef {
  key: string;
  title: string;
}

export interface AttentionTriageAttribution {
  type: "agent" | "user";
  agentId: string | null;
  agentName: string | null;
  userId: string | null;
  runId: string | null;
  responsibleUserId: string | null;
  updatedAt: string;
}

export type AttentionSortMode = "activity" | "decide";

export interface AttentionFeedQuery {
  includeDismissed?: boolean;
  archived?: boolean;
  /** Return the complete filtered snapshot in one response. */
  all?: boolean;
  activitySince?: string;
  activityUntil?: string;
  queue?: string;
  sort?: AttentionSortMode;
  cursor?: string;
  limit?: number;
}

export interface AttentionDetailImage {
  assetId: string;
  alt?: string | null;
}

export interface AttentionItemDismissal {
  kind: InboxDismissalKind;
  dismissedAt: string;
  snoozedUntil: string | null;
  isActive: boolean;
}

export type AttentionItemDetail =
  | {
      kind: "approval";
      approvalType: string;
      summaryExcerpt: string | null;
      images: AttentionDetailImage[];
    }
  | {
      kind: "plan_approval";
      issueTitle: string | null;
      planTitle: string | null;
      summaryExcerpt: string | null;
      images: AttentionDetailImage[];
    }
  | {
      kind: "confirmation";
      promptExcerpt: string | null;
      isPlanTarget: false;
      images: AttentionDetailImage[];
    }
  | {
      kind: "questions";
      questionCount: number;
      firstQuestionText: string | null;
      images: AttentionDetailImage[];
    }
  | {
      kind: "suggested_tasks";
      taskCount: number;
      firstTaskTitle: string | null;
      images: AttentionDetailImage[];
    }
  | {
      kind: "checkbox_confirmation";
      optionCount: number;
      promptExcerpt: string | null;
      images: AttentionDetailImage[];
    }
  | {
      kind: "item_verdicts";
      itemCount: number;
      promptExcerpt: string | null;
      images: AttentionDetailImage[];
    }
  | {
      kind: "failed_run";
      agentName: string | null;
      failureReasonExcerpt: string | null;
      images: AttentionDetailImage[];
    }
  | {
      kind: "blocker";
      blockingIssue: {
        id: string | null;
        identifier: string | null;
        title: string | null;
      } | null;
      blockedTaskCount?: number;
      images: AttentionDetailImage[];
    }
  | {
      kind: "budget";
      observedPercent: number;
      amountObserved: number;
      amountLimit: number;
      images: AttentionDetailImage[];
    }
  | {
      kind: "agent_error";
      agentName: string | null;
      failureReasonExcerpt: string | null;
      images: AttentionDetailImage[];
    }
  | {
      kind: "generic";
      summaryExcerpt: string | null;
      images: AttentionDetailImage[];
      /**
       * Review cards only (PEN-1297): the issue's deliverable document, picked
       * by the same rule as delivery cards. `null` means the issue has no
       * document; absent means the card is not a review card.
       */
      document?: AttentionDeliveryDocument | null;
    }
  | AttentionDeliveryDetail;

export type AttentionDeliverySummaryPart = "conclusion" | "numbers" | "document";

/**
 * Why a document was picked as the deliverable (PEN-1297):
 * - `linked_in_comment`: the delivering agent's latest comment links it;
 * - `latest_updated`: no usable link, so the issue's most recently updated document.
 */
export type AttentionDeliveryDocumentSource = "linked_in_comment" | "latest_updated";

export interface AttentionDeliveryDocument {
  key: string;
  title: string | null;
  href: string;
  source: AttentionDeliveryDocumentSource;
  /** Documents on the issue; more than one means the rule above made a choice. */
  documentCount: number;
}

/**
 * A `done` issue with at least one document, listed in the Decisions "最近交付"
 * lookup (PEN-1297). Read-only history: it carries no decision verbs and never
 * counts toward the desk badge.
 */
export interface AttentionRecentDelivery {
  issueId: string;
  identifier: string | null;
  title: string;
  href: string;
  /** When the issue became done (falls back to `updatedAt` for legacy rows). */
  completedAt: string;
  deliveredByAgentId: string | null;
  deliveredByAgentName: string | null;
  assigneeUserId: string | null;
  document: AttentionDeliveryDocument;
}

export interface AttentionRecentDeliveriesQuery {
  /** Case-insensitive match on identifier or title. */
  q?: string;
  cursor?: string;
  limit?: number;
}

export interface AttentionRecentDeliveriesPage {
  companyId: string;
  items: AttentionRecentDelivery[];
  nextCursor: string | null;
}

/**
 * Delivery card (PEN-1076): an agent-owned `in_review` issue, summarised from
 * the assignee's latest comment and the issue's latest document. Parts that
 * could not be found are listed in `missing`; they never block the status change.
 */
export interface AttentionDeliveryDetail {
  kind: "delivery";
  /** Up to three plain-text conclusion lines. */
  conclusionLines: string[];
  /** Up to three lines that carry the key numbers. */
  keyNumbers: string[];
  document: AttentionDeliveryDocument | null;
  missing: AttentionDeliverySummaryPart[];
  deliveredByAgentId: string | null;
  deliveredByAgentName: string | null;
  /** Current execution-policy reviewer when it is an agent; board cannot approve over it. */
  reviewerAgentId: string | null;
  reviewerAgentName: string | null;
  /** When the issue entered `in_review` (falls back to `updatedAt`). */
  inReviewSince: string;
  /** Last time the delivery was handled: entering review or a later board comment. */
  waitingSince: string;
  /**
   * Waiting for more than 24h with no agent reviewer in place — pinned to the
   * top of the desk instead of aging out.
   */
  overdue: boolean;
  images: AttentionDetailImage[];
}

/**
 * Who may resolve an issue-thread interaction, as the server evaluated it
 * (PAP-17287). A collapsed attention row carries decision buttons before the
 * full interaction is ever fetched, so the audience has to travel with the feed
 * item — otherwise the queue asks for a decision without saying whose it is.
 *
 * These are *facts*, not copy: the canonical policy the resolution evaluator
 * will apply plus the identities it will compare against. Presentation layers
 * turn them into a sentence; nothing here grants or withholds capability, which
 * the server re-checks at use time.
 */
export interface AttentionResolverAudience {
  /** Canonical policy the creator asked for, before caps and clamps. */
  requestedResolverPolicy: IssueThreadInteractionCanonicalResolverPolicy;
  /** Canonical policy the server will actually enforce. */
  effectiveResolverPolicy: IssueThreadInteractionCanonicalResolverPolicy;
  /** Why the effective policy differs from the requested one, if it does. */
  effectiveResolverPolicySource: IssueThreadInteractionEffectiveResolverPolicySource;
  /** Whether the requested policy was explicit, inherited, or pre-migration. */
  resolverPolicyProvenance: IssueThreadInteractionResolverPolicyProvenance;
  /** Agent the card is addressed to, when it names one. */
  addresseeAgentId: string | null;
  /** User the card is addressed to, when it names one. */
  addresseeUserId?: string | null;
  /** Display name of the agent addressee, resolved server-side. */
  addresseeName: string | null;
  /** Agent that created the card, excluded when the policy is `not_creator`. */
  createdByAgentId: string | null;
  /** Display name of {@link createdByAgentId}, resolved server-side. */
  createdByAgentName: string | null;
}

export interface AttentionItem {
  id: string;
  companyId: string;
  sourceKind: AttentionSourceKind;
  subject: AttentionSubject;
  whyNow: string;
  decisionVerbs: AttentionDecisionVerb[];
  inlineResolvable: boolean;
  entryRule: string;
  exitRule: string;
  dedupKey: string;
  dismissalKey: string;
  dismissal: AttentionItemDismissal | null;
  severity: AttentionSeverity;
  rank: number;
  activityAt: string;
  createdAt: string;
  updatedAt: string;
  relatedIssue: AttentionSubject | null;
  project: AttentionProjectRef | null;
  workspace: AttentionWorkspaceRef | null;
  expiresAt: string | null;
  ruleKey: string | null;
  originAgentName: string | null;
  queues: AttentionQueueRef[];
  shelf: boolean;
  retentionDays: number;
  keep: boolean;
  archivedAt: string | null;
  retentionVersion: number;
  decideBy: string | null;
  decideByAttribution: AttentionTriageAttribution | null;
  snoozedUntil: string | null;
  detail: AttentionItemDetail | null;
  trainingExampleId: string | null;
  /**
   * Set for `issue_thread_interaction` rows only. Absent on every other source
   * kind, whose decisions are not governed by a resolver policy.
   */
  resolverAudience?: AttentionResolverAudience | null;
  /**
   * Open downstream work held behind this row's issue: issues it `blocks`,
   * followed transitively through further dependents and children. Set for
   * issue-linked interaction and approval rows; absent elsewhere.
   */
  blockedWorkCount?: number | null;
}

/** Wait buckets for pending interactions: `<24h`, `24–72h`, `>72h`. */
export const PENDING_INTERACTION_AGE_BUCKETS = ["lt24h", "h24to72", "gt72h"] as const;

export type PendingInteractionAgeBucket = (typeof PENDING_INTERACTION_AGE_BUCKETS)[number];

/**
 * Company-wide pending-interaction load, aggregated with the same predicate as
 * `GET /companies/:companyId/interactions?status=pending` (PEN-183): pending
 * rows on issues that are not done/cancelled and that the caller can read.
 */
export interface PendingInteractionSummary {
  total: number;
  byKind: Record<string, number>;
  byAgeBucket: Record<PendingInteractionAgeBucket, number>;
  /** Wait of the oldest pending row in hours (one decimal), or null when empty. */
  oldestAgeHours: number | null;
}

/** Both the 24h and the 72h boundary fall in `h24to72`. */
export function pendingInteractionAgeBucket(ageHours: number): PendingInteractionAgeBucket {
  if (ageHours < 24) return "lt24h";
  if (ageHours <= 72) return "h24to72";
  return "gt72h";
}

export function roundWaitingHours(ageMs: number) {
  return Math.round((ageMs / 3_600_000) * 10) / 10;
}

export function summarizePendingInteractions(
  rows: ReadonlyArray<{ kind: string; createdAt: Date | string }>,
  now: number,
): PendingInteractionSummary {
  const summary: PendingInteractionSummary = {
    total: 0,
    byKind: {},
    byAgeBucket: { lt24h: 0, h24to72: 0, gt72h: 0 },
    oldestAgeHours: null,
  };
  let oldest = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    const createdAt = new Date(row.createdAt).getTime();
    summary.total += 1;
    summary.byKind[row.kind] = (summary.byKind[row.kind] ?? 0) + 1;
    summary.byAgeBucket[pendingInteractionAgeBucket((now - createdAt) / 3_600_000)] += 1;
    if (createdAt < oldest) oldest = createdAt;
  }
  if (summary.total > 0) summary.oldestAgeHours = roundWaitingHours(now - oldest);
  return summary;
}

export interface AttentionFeed {
  companyId: string;
  generatedAt: string;
  totalCount: number;
  /**
   * The sidebar badge: distinct items that either surfaced today ("new today")
   * or carry an explicit decide-by deadline that is due today/past ("overdue").
   * Computed before pagination so a small first page still reflects the
   * company-wide load. The desk no longer editorializes about what "can wait".
   */
  deskBadgeCount: number;
  nextCursor: string | null;
  countsBySourceKind: Record<AttentionSourceKind, number>;
  /**
   * Pending-interaction load, aggregated in SQL independently of feed filters,
   * dismissals and pagination so it equals the PEN-183 company queue. Absent
   * from servers that predate it.
   */
  summary?: PendingInteractionSummary;
  items: AttentionItem[];
}
