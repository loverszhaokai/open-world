import { z } from "zod";

/**
 * Vote collection (收票) backstop — PEN-1856.
 *
 * When a card (`issue_thread_interactions` row) on one task waits for a human
 * decision and the wait times out, a convener opens one independent vote task
 * per voter and collects the answers. The step that had no owner was collection
 * itself: once both votes were in, somebody had to notice, summarize them back
 * onto the card's task and ask the approver to click. PEN-1856's incident was a
 * card left pending 19h40m because that nobody forgot.
 *
 * This module is the decision half and holds no I/O. It answers one question:
 * given a convening record plus what is observable about its votes, its card
 * and its convener wake, what is the single next mechanical step? The caller
 * (`vote-collection-backstop.ts`) performs it.
 *
 * Three invariants are structural, not conventional:
 *
 * 1. **Votes are never a release.** No decision in `VoteCollectionDecision`
 *    can resolve, accept or answer the card. Agreeing votes only ever produce
 *    `post_summary` ("the approver may now click"). Clicking stays a human act.
 * 2. **Disagreement stops.** Votes that do not match produce `halt_for_human`
 *    once and then `settled`. A halted convening never escalates for a click,
 *    so the backstop cannot nag anyone into acting on a split vote.
 * 3. **Nothing is inferred.** A vote whose conclusion cannot be read
 *    mechanically is never guessed at; it escalates to the convener instead.
 *
 * Escalation is in-platform only: the caller posts an issue comment and wakes
 * agents. This module never names an outbound channel.
 */

/** Issue-document key holding the convening record, on the convener's task. */
export const VOTE_COLLECTION_DOCUMENT_KEY = "vote-collection";

export const VOTE_COLLECTION_RECORD_SCHEMA = "paperclip.vote-collection.v1";

/** PEN-1856: CEO's 30 minutes between "votes are in" and escalating the click. */
export const DEFAULT_VOTE_COLLECTION_CLICK_DEADLINE_MS = 30 * 60 * 1000;

/** Issue statuses after which a vote task will never produce a conclusion. */
const ABANDONED_ISSUE_STATUSES = new Set(["cancelled"]);
const COMPLETED_ISSUE_STATUSES = new Set(["done"]);

/**
 * Where the `票单 → 召集单` edges came from by the time the backstop stamped
 * `blockersLinkedAt`. `"backstop"` means this feature created at least one of
 * them; `"observed"` means they were all already there and the backstop only
 * checked. PEN-2079 A: the stamp answers "is the dependency graph in place?",
 * and conflating the two would let the platform claim somebody else's edges.
 */
export type VoteCollectionBlockerSource = "backstop" | "observed";

/**
 * The convening record. The convener writes the first block (what is being
 * collected); the backstop stamps the second (what it has already done), so
 * every side effect below is replayable and happens at most once.
 */
export type VoteCollectionRecord = {
  schema: typeof VOTE_COLLECTION_RECORD_SCHEMA;
  /** Task carrying the card — 发卡单. Never blocked and never auto-closed. */
  cardIssueId: string;
  /** The card itself. Read-only to this feature. */
  cardInteractionId: string;
  /** Task the convener owns — 召集单. Blocker edges hang here (COO ①). */
  convenerIssueId: string;
  /** Convener agent — woken when the votes land, escalated to when they cannot be read. */
  convenerAgentId: string;
  /** One independent vote task per voter — 票单. */
  voteIssueIds: string[];
  /** Who may click the card once the votes agree. Null when only a human may. */
  approverAgentId: string | null;
  /** Who a timed-out click escalates to (PEN-1856: CAO and CEO). */
  escalationAgentIds: string[];
  clickDeadlineMs?: number | null;

  // Backstop-stamped progress. Absent means "not done yet".
  blockersLinkedAt?: string | null;
  blockersLinkedBy?: VoteCollectionBlockerSource | null;
  collectedAt?: string | null;
  summaryPostedAt?: string | null;
  summaryCommentId?: string | null;
  haltedForHumanAt?: string | null;
  wakeFailureEscalatedAt?: string | null;
  unclickedEscalatedAt?: string | null;
  votesUnusableEscalatedAt?: string | null;
};

/** What is observable about one vote task. */
export type VoteObservation = {
  issueId: string;
  /** Whether the task row exists; cancelled tasks can still have blocker edges. */
  exists: boolean;
  identifier: string | null;
  status: string;
  /** Latest body the voter wrote on that task, or null when they wrote nothing. */
  latestBody: string | null;
};

/**
 * Whether the convener was told the votes landed, and how that wake ended.
 *
 * PEN-2079 B: this is "was the convener woken *for this convening*", not "was
 * the `collected` wake requested". A split vote wakes them under the `halted`
 * step instead, and reading only one step's key reported every halt as a lost
 * wake five minutes after it in fact went out. The caller must fold in every
 * step this convening could have used.
 */
export type VoteCollectionWakeObservation = {
  exists: boolean;
  status: string | null;
};

export type VoteCollectionObservation = {
  record: VoteCollectionRecord;
  votes: VoteObservation[];
  /** `issue_thread_interactions.status` of the card. */
  cardStatus: string;
  /** Blocker task ids already recorded against the convener's task. */
  existingBlockerIssueIds: string[];
  convenerWake: VoteCollectionWakeObservation;
  now: Date;
};

export type VoteConclusion = {
  issueId: string;
  identifier: string | null;
  /** Verbatim marker value the voter wrote. */
  conclusion: string;
  /** Comparison form of `conclusion`. */
  normalized: string;
  /** Up to three lines of stated reasoning, verbatim. */
  rationale: string[];
};

export type VoteProblem = {
  issueId: string;
  identifier: string | null;
  reason: "abandoned" | "conclusion_unreadable";
};

export type VoteCollectionDecision =
  /** Record the `票单 → 召集单` blocker edges so landing votes wake the convener. */
  | { kind: "link_blockers"; blockerIssueIds: string[] }
  /**
   * Every declared edge is already recorded. Stamp that the graph was checked
   * and say so truthfully: record only, no comment and no wake.
   */
  | { kind: "confirm_blockers"; blockerIssueIds: string[] }
  /** Votes still outstanding; the blocker graph owns the next wake. */
  | { kind: "wait"; reason: "votes_outstanding" | "click_deadline_pending" }
  /** A vote will never be readable. Hand it to the convener; never guess. */
  | { kind: "escalate_votes_unusable"; problems: VoteProblem[] }
  /** Votes do not match. Stop here and leave the decision to the human. */
  | { kind: "halt_for_human"; conclusions: VoteConclusion[] }
  /** Votes agree. Summarize onto the card's task and ask the approver to click. */
  | { kind: "post_summary"; conclusions: VoteConclusion[]; conclusion: string }
  /** The votes landed but the convener's wake never arrived. */
  | { kind: "escalate_wake_failure"; wakeStatus: string | null }
  /** Summary posted, click deadline blown, card still pending. */
  | { kind: "escalate_unclicked"; waitedMs: number }
  /** Nothing further is mechanical. */
  | {
      kind: "settled";
      reason: "card_not_pending" | "halted_for_human" | "escalated";
      cardStatus: string;
    };

/**
 * Every decision kind this module can return. The "votes are not a release"
 * invariant is that no kind here names resolving, accepting or answering the
 * card, and `vote-collection.test.ts` asserts this list has not grown one.
 */
export const VOTE_COLLECTION_DECISION_KINDS = [
  "link_blockers",
  "confirm_blockers",
  "wait",
  "escalate_votes_unusable",
  "halt_for_human",
  "post_summary",
  "escalate_wake_failure",
  "escalate_unclicked",
  "settled",
] as const;

/**
 * Marker line a voter writes so their conclusion can be read without
 * interpretation: `票：A` / `票: A` / `vote: A` / `结论：A` on its own line.
 * The last marker in the body wins, so a corrected vote supersedes an earlier
 * one in the same text.
 */
const CONCLUSION_MARKER = /^[\s>*_-]*(?:票|结论|投票|vote|conclusion)\s*[:：]\s*(.+?)[\s*_]*$/gim;

const MAX_CONCLUSION_LENGTH = 120;
const MAX_RATIONALE_LINES = 3;

/** Wake statuses that still count as a delivered or in-flight convener wake. */
const LIVE_WAKE_STATUSES = new Set(["queued", "deferred_issue_execution", "claimed", "completed", "coalesced"]);

function normalizeConclusion(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.。,，;；!！?？、]+$/u, "")
    .replace(/^[`'"“”‘’]+|[`'"“”‘’]+$/gu, "")
    .trim()
    .toLocaleLowerCase("en-US");
}

/**
 * Read the conclusion marker out of what a voter wrote. Returns null when
 * there is no marker — the caller escalates rather than interpreting prose.
 */
export function extractVoteConclusion(
  body: string | null | undefined,
): { conclusion: string; normalized: string; rationale: string[] } | null {
  if (!body) return null;
  CONCLUSION_MARKER.lastIndex = 0;
  let match: RegExpExecArray | null;
  let last: { value: string; endIndex: number } | null = null;
  while ((match = CONCLUSION_MARKER.exec(body)) !== null) {
    const value = match[1]!.trim();
    if (value.length > 0 && value.length <= MAX_CONCLUSION_LENGTH) {
      last = { value, endIndex: match.index + match[0].length };
    }
  }
  if (!last) return null;
  const normalized = normalizeConclusion(last.value);
  if (!normalized) return null;
  const rationale = body
    .slice(last.endIndex)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, MAX_RATIONALE_LINES);
  return { conclusion: last.value, normalized, rationale };
}

function readVote(vote: VoteObservation): VoteConclusion | VoteProblem {
  if (!vote.exists || ABANDONED_ISSUE_STATUSES.has(vote.status)) {
    return { issueId: vote.issueId, identifier: vote.identifier, reason: "abandoned" };
  }
  const parsed = extractVoteConclusion(vote.latestBody);
  if (!parsed) {
    return { issueId: vote.issueId, identifier: vote.identifier, reason: "conclusion_unreadable" };
  }
  return { issueId: vote.issueId, identifier: vote.identifier, ...parsed };
}

function isVoteProblem(value: VoteConclusion | VoteProblem): value is VoteProblem {
  return "reason" in value;
}

function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

export function voteCollectionClickDeadlineMs(record: VoteCollectionRecord): number {
  const configured = record.clickDeadlineMs;
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_VOTE_COLLECTION_CLICK_DEADLINE_MS;
}

/**
 * Whether a landing vote could still have woken the convener. A wake that was
 * never requested, or that failed, means the convening would have stalled
 * silently on the old "one notification must not get lost" design — which is
 * what PEN-1856 calls out as the thing that still needs an escalation.
 */
export function convenerWakeFailed(wake: VoteCollectionWakeObservation): boolean {
  if (!wake.exists) return true;
  return !wake.status || !LIVE_WAKE_STATUSES.has(wake.status);
}

/**
 * The single next mechanical step for one convening.
 *
 * Checks are ordered so that the valuable action happens before the report
 * about it: a convening whose votes landed gets summarized (or halted) first,
 * and only then reports a lost convener wake. The caller re-runs this after
 * applying a decision, so one tick can both link blockers and act on votes
 * that are already in.
 */
export function decideVoteCollection(input: VoteCollectionObservation): VoteCollectionDecision {
  const { record, votes, cardStatus, now } = input;

  // The card left `pending` — clicked, withdrawn or expired. Either way no
  // further collection step is mechanical, and nothing here ever moved it.
  if (cardStatus !== "pending") {
    return { kind: "settled", reason: "card_not_pending", cardStatus };
  }

  const existingVoteIds = new Set(votes.filter((vote) => vote.exists).map((vote) => vote.issueId));
  const missingBlockers = record.voteIssueIds.filter(
    (voteIssueId) => existingVoteIds.has(voteIssueId) && !input.existingBlockerIssueIds.includes(voteIssueId),
  );
  const outstanding = votes.filter(
    (vote) =>
      vote.exists && !COMPLETED_ISSUE_STATUSES.has(vote.status) && !ABANDONED_ISSUE_STATUSES.has(vote.status),
  );
  // Link every existing declared task, including cancelled tasks. Missing rows
  // cannot be linked (foreign key) and must reach unusable-vote escalation.
  // Every pending convening needs its declared dependency graph, even when
  // all votes finished before the declaration was first scanned. The caller
  // re-evaluates after linking, so completed votes are collected in this pass.
  if (missingBlockers.length > 0) {
    return { kind: "link_blockers", blockerIssueIds: missingBlockers };
  }

  // PEN-2079 A: when the convener (or the disposition path) already created
  // every edge, `link_blockers` never runs and `blockersLinkedAt` stays null
  // forever — making "the platform checked the graph" indistinguishable from
  // "the platform never looked", which is what blocked PEN-1900's acceptance.
  // Stamp the check itself. At least one declared vote task has to exist for
  // there to be anything to check; a convening whose tasks are all gone keeps
  // falling through to the unusable-vote escalation below, unstamped.
  const checkedBlockers = record.voteIssueIds.filter((voteIssueId) => existingVoteIds.has(voteIssueId));
  if (!record.blockersLinkedAt && checkedBlockers.length > 0) {
    return { kind: "confirm_blockers", blockerIssueIds: checkedBlockers };
  }

  if (votes.length < record.voteIssueIds.length || outstanding.length > 0) {
    return { kind: "wait", reason: "votes_outstanding" };
  }

  const readings = votes.map(readVote);
  const problems = readings.filter(isVoteProblem);
  if (problems.length > 0) {
    if (!record.votesUnusableEscalatedAt) {
      return { kind: "escalate_votes_unusable", problems };
    }
    return { kind: "settled", reason: "escalated", cardStatus };
  }

  const conclusions = readings.filter((reading): reading is VoteConclusion => !isVoteProblem(reading));
  const agreed = conclusions.every(
    (conclusion) => conclusion.normalized === conclusions[0]!.normalized,
  );

  if (!agreed) {
    if (!record.haltedForHumanAt) return { kind: "halt_for_human", conclusions };
    // Still report a lost wake: the convener has to carry a split vote to the
    // human, and on a failed wake nobody has told them that yet.
    if (convenerWakeFailed(input.convenerWake) && !record.wakeFailureEscalatedAt) {
      return { kind: "escalate_wake_failure", wakeStatus: input.convenerWake.status };
    }
    return { kind: "settled", reason: "halted_for_human", cardStatus };
  }

  if (!record.summaryPostedAt) {
    return { kind: "post_summary", conclusions, conclusion: conclusions[0]!.conclusion };
  }

  if (convenerWakeFailed(input.convenerWake) && !record.wakeFailureEscalatedAt) {
    return { kind: "escalate_wake_failure", wakeStatus: input.convenerWake.status };
  }

  const summaryPostedAtMs = parseTimestamp(record.summaryPostedAt);
  const waitedMs = summaryPostedAtMs === null ? 0 : now.getTime() - summaryPostedAtMs;
  if (
    summaryPostedAtMs !== null &&
    waitedMs >= voteCollectionClickDeadlineMs(record) &&
    !record.unclickedEscalatedAt
  ) {
    return { kind: "escalate_unclicked", waitedMs };
  }

  return { kind: "wait", reason: "click_deadline_pending" };
}

const timestampField = z.string().datetime().nullish();

/**
 * A convener declares a convening by writing this record as the
 * `vote-collection` document on their own task; no new API surface and no new
 * table. The backstop validates it on every pass and reports a rejected record
 * back to the convener, so a malformed declaration fails loudly instead of
 * quietly collecting nothing.
 */
export const voteCollectionRecordSchema = z
  .object({
    schema: z.literal(VOTE_COLLECTION_RECORD_SCHEMA),
    cardIssueId: z.string().uuid(),
    cardInteractionId: z.string().uuid(),
    convenerIssueId: z.string().uuid(),
    convenerAgentId: z.string().uuid(),
    voteIssueIds: z.array(z.string().uuid()).min(2).max(8),
    approverAgentId: z.string().uuid().nullish(),
    escalationAgentIds: z.array(z.string().uuid()).max(8).default([]),
    clickDeadlineMs: z.number().int().positive().max(24 * 60 * 60 * 1000).nullish(),
    blockersLinkedAt: timestampField,
    blockersLinkedBy: z.enum(["backstop", "observed"]).nullish(),
    collectedAt: timestampField,
    summaryPostedAt: timestampField,
    summaryCommentId: z.string().uuid().nullish(),
    haltedForHumanAt: timestampField,
    wakeFailureEscalatedAt: timestampField,
    unclickedEscalatedAt: timestampField,
    votesUnusableEscalatedAt: timestampField,
  })
  .strict()
  .superRefine((record, ctx) => {
    if (new Set(record.voteIssueIds).size !== record.voteIssueIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["voteIssueIds"],
        message: "voteIssueIds must not repeat a task",
      });
    }
    // A vote task that is also the card's or the convener's task would let the
    // blocker edges reach 发卡单, which COO constraint ① rules out.
    for (const [index, voteIssueId] of record.voteIssueIds.entries()) {
      if (voteIssueId === record.convenerIssueId || voteIssueId === record.cardIssueId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["voteIssueIds", index],
          message: "a vote task must be separate from the card and convener tasks",
        });
      }
    }
    if (record.cardIssueId === record.convenerIssueId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["convenerIssueId"],
        message: "the convener task must be separate from the card's task so blockers never hang on 发卡单",
      });
    }
  });

const FENCED_BLOCK = /```[^\n]*\n([\s\S]*?)```/g;

export type VoteCollectionRecordParse =
  | { ok: true; record: VoteCollectionRecord }
  | { ok: false; errors: string[] };

/**
 * Read the record out of a document body. Accepts a fenced JSON block (so the
 * document stays readable next to prose) or a bare JSON body.
 */
export function parseVoteCollectionRecord(body: string | null | undefined): VoteCollectionRecordParse {
  if (!body || body.trim().length === 0) {
    return { ok: false, errors: ["the vote-collection document is empty"] };
  }
  const candidates: string[] = [];
  FENCED_BLOCK.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCED_BLOCK.exec(body)) !== null) candidates.push(match[1]!);
  candidates.push(body);

  let lastErrors: string[] | null = null;
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const result = voteCollectionRecordSchema.safeParse(parsed);
    if (result.success) return { ok: true, record: result.data as VoteCollectionRecord };
    lastErrors = result.error.issues.map(
      (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
    );
  }
  return {
    ok: false,
    errors: lastErrors ?? ["the vote-collection document holds no JSON record"],
  };
}

/**
 * Render the record back into the document. The prose header is for whoever
 * opens the document; `parseVoteCollectionRecord` only reads the JSON block.
 */
export function serializeVoteCollectionRecord(record: VoteCollectionRecord): string {
  const ordered: VoteCollectionRecord = {
    schema: VOTE_COLLECTION_RECORD_SCHEMA,
    cardIssueId: record.cardIssueId,
    cardInteractionId: record.cardInteractionId,
    convenerIssueId: record.convenerIssueId,
    convenerAgentId: record.convenerAgentId,
    voteIssueIds: record.voteIssueIds,
    approverAgentId: record.approverAgentId ?? null,
    escalationAgentIds: record.escalationAgentIds,
    clickDeadlineMs: record.clickDeadlineMs ?? null,
    blockersLinkedAt: record.blockersLinkedAt ?? null,
    blockersLinkedBy: record.blockersLinkedBy ?? null,
    collectedAt: record.collectedAt ?? null,
    summaryPostedAt: record.summaryPostedAt ?? null,
    summaryCommentId: record.summaryCommentId ?? null,
    haltedForHumanAt: record.haltedForHumanAt ?? null,
    wakeFailureEscalatedAt: record.wakeFailureEscalatedAt ?? null,
    unclickedEscalatedAt: record.unclickedEscalatedAt ?? null,
    votesUnusableEscalatedAt: record.votesUnusableEscalatedAt ?? null,
  };
  return [
    "# 收票记录（平台维护）",
    "",
    "这份文档由平台的收票兜底维护，用来把「两票 → 贴回发卡单 → 请人点卡」这一步机械化。",
    "**平台只摘要、只提醒，不代替任何人点卡**：两票一致也只是「可以去点卡」，两票不一致会就地停住留给人。",
    "",
    "```json",
    JSON.stringify(ordered, null, 2),
    "```",
    "",
  ].join("\n");
}
