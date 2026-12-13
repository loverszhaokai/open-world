/**
 * Vote collection backstop — PEN-1856.
 *
 * The orchestration half: it takes one snapshot of a convening, asks
 * `decideVoteCollection` for the next mechanical step, performs it through
 * injected effects, and stamps the record so each side effect happens once.
 * All I/O arrives as `VoteCollectionEffects`, so the sequencing below is
 * testable without a database.
 *
 * What makes this a backstop rather than another notification: it does not
 * depend on the convener having been woken. It reads the votes itself, posts
 * the summary itself, and treats a missing convener wake as something to
 * escalate rather than something to wait on.
 *
 * It never touches the card. The only writes are blocker rows, issue comments,
 * wakes, and the convening record on the convener's own task.
 */

import type { IssueCommentMetadata, IssueCommentPresentation } from "@paperclipai/shared";
import {
  VOTE_COLLECTION_DOCUMENT_KEY,
  decideVoteCollection,
  serializeVoteCollectionRecord,
  voteCollectionClickDeadlineMs,
  type VoteCollectionDecision,
  type VoteCollectionRecord,
  type VoteCollectionWakeObservation,
  type VoteConclusion,
  type VoteObservation,
} from "./vote-collection.js";
import {
  buildVoteCollectionHaltNotice,
  buildVoteCollectionRecordRejectedNotice,
  buildVoteCollectionSummaryNotice,
  buildVoteCollectionUnclickedNotice,
  buildVoteCollectionUnusableNotice,
  buildVoteCollectionWakeFailureNotice,
  type NoticeAgent,
  type NoticeIssue,
  type VoteCollectionNotice,
} from "./vote-collection-notices.js";

/** Wake reasons this backstop emits, for the run log and for tests. */
export const VOTE_COLLECTION_WAKE_REASONS = {
  collected: "vote_collection_collected",
  halted: "vote_collection_halted_for_human",
  unclicked: "vote_collection_card_unclicked",
  wakeFailure: "vote_collection_wake_failed",
  unusable: "vote_collection_votes_unusable",
} as const;

/**
 * The steps whose wake means "the convener has been told the votes landed":
 * `collected` when the votes agree, `halted` when they do not. Exactly one of
 * them runs per convening, and either one hands the convening to its owner — so
 * `convenerWakeFailed` must be answered from both keys, not just `collected`.
 *
 * Deliberately excludes `wakeFailure` (that wake *is* the escalation, so
 * counting it would make the escalation self-satisfying), `unclicked` (about
 * the approver's click, not about collection having an owner) and `unusable`
 * (that path never claims the votes were collected).
 */
export const VOTE_COLLECTION_CONVENER_WAKE_STEPS: readonly (keyof typeof VOTE_COLLECTION_WAKE_REASONS)[] = [
  "collected",
  "halted",
];

/**
 * One convening as read from the database. `record` is null when the document
 * failed validation, in which case `recordErrors` says why.
 */
export type VoteCollectionSnapshot = {
  companyId: string;
  convenerIssue: NoticeIssue;
  record: VoteCollectionRecord | null;
  recordErrors: string[];
  documentUpdatedAt: Date | null;
  /** When the backstop last reported a rejected record on this task. */
  lastRecordRejectionNoticeAt: Date | null;
  cardIssue: NoticeIssue | null;
  /** `issue_thread_interactions.status`, or "missing" when the card is gone. */
  cardStatus: string;
  votes: VoteObservation[];
  existingBlockerIssueIds: string[];
  convenerWake: VoteCollectionWakeObservation;
  convener: NoticeAgent | null;
  approver: NoticeAgent | null;
  escalationAgents: NoticeAgent[];
  /** Vote task id → the agent who owns that vote, for naming them in notices. */
  voterByVoteIssueId: Map<string, NoticeAgent | null>;
};

export type VoteCollectionEffects = {
  /** Record `票单 → 召集单` blocker edges. Must be idempotent. */
  linkBlockers: (input: {
    companyId: string;
    convenerIssueId: string;
    blockerIssueIds: string[];
  }) => Promise<void>;
  postComment: (input: {
    companyId: string;
    issueId: string;
    body: string;
    presentation: IssueCommentPresentation;
    metadata: IssueCommentMetadata;
  }) => Promise<{ id: string }>;
  saveRecord: (input: {
    companyId: string;
    convenerIssueId: string;
    key: string;
    body: string;
  }) => Promise<void>;
  wakeAgent: (input: {
    companyId: string;
    agentId: string;
    reason: string;
    payload: Record<string, unknown>;
    /** Deterministic, so a replayed pass cannot queue the same wake twice. */
    idempotencyKey: string;
  }) => Promise<void>;
};

/**
 * Wake idempotency key. Scoped to the convening and the step, so these keys are
 * also what `loadVoteCollectionSnapshots` looks up to answer "was the convener
 * ever woken for this?". It must look up every step that wakes the convener
 * about landed votes — `collected` *and* `halted` — or a convening woken under
 * one of them reads as never woken (PEN-2079 B).
 */
export function voteCollectionWakeIdempotencyKey(input: {
  step: keyof typeof VOTE_COLLECTION_WAKE_REASONS;
  convenerIssueId: string;
  cardInteractionId: string;
  agentId: string;
}): string {
  return [
    "vote_collection",
    input.step,
    input.convenerIssueId,
    input.cardInteractionId,
    input.agentId,
  ].join(":");
}

export type VoteCollectionStep = {
  kind: VoteCollectionDecision["kind"] | "record_rejected";
  detail?: string;
};

export type VoteCollectionPassResult = {
  convenerIssueId: string;
  steps: VoteCollectionStep[];
  recordSaved: boolean;
};

/**
 * Decisions applied for one convening in one pass. Four covers the longest
 * real chain (link or confirm blockers → summarize → report a lost wake →
 * settle; `link_blockers` and `confirm_blockers` are mutually exclusive, since
 * the first stamps what the second waits on) and bounds the loop even if a
 * decision were ever to leave its own precondition unchanged.
 */
const MAX_STEPS_PER_PASS = 4;

function conclusionOf(conclusions: VoteConclusion[]): string | null {
  return conclusions[0]?.conclusion ?? null;
}

/**
 * Run one convening to its next resting point.
 *
 * Returns the steps taken. A pass that ends in `wait` or `settled` did nothing
 * observable, which is the common case: the backstop is quiet until a vote
 * lands or a deadline passes.
 */
export async function applyVoteCollectionPass(
  snapshot: VoteCollectionSnapshot,
  effects: VoteCollectionEffects,
  now: Date = new Date(),
): Promise<VoteCollectionPassResult> {
  const steps: VoteCollectionStep[] = [];

  // A record that does not validate is reported once per document revision and
  // then left alone; the platform has not taken this convening over.
  if (!snapshot.record) {
    const alreadyReported =
      snapshot.lastRecordRejectionNoticeAt !== null &&
      snapshot.documentUpdatedAt !== null &&
      snapshot.lastRecordRejectionNoticeAt.getTime() >= snapshot.documentUpdatedAt.getTime();
    if (!alreadyReported) {
      await post(effects, snapshot.companyId, snapshot.convenerIssue.id, buildVoteCollectionRecordRejectedNotice({
        errors: snapshot.recordErrors,
        documentKey: VOTE_COLLECTION_DOCUMENT_KEY,
      }));
      steps.push({ kind: "record_rejected", detail: snapshot.recordErrors[0] });
    }
    return { convenerIssueId: snapshot.convenerIssue.id, steps, recordSaved: false };
  }

  let record: VoteCollectionRecord = { ...snapshot.record };
  let existingBlockerIssueIds = [...snapshot.existingBlockerIssueIds];
  // Starts as whatever wake already existed, and is updated when this pass
  // wakes the convener itself: summarizing is also a wake, so a convening that
  // never needed a dependency wake must not be reported as having lost one.
  let convenerWake: VoteCollectionWakeObservation = { ...snapshot.convenerWake };
  let recordChanged = false;
  const nowIso = now.toISOString();
  const clickDeadlineMinutes = Math.floor(voteCollectionClickDeadlineMs(record) / 60_000);

  /**
   * Wake the given owners for a step, and remember whether the convener was
   * reached. Any delivered wake to the convener answers "has anyone been told
   * that the votes landed?", so a step that already woke them must not also
   * report the wake as lost.
   */
  const wakeOwners = async (
    step: keyof typeof VOTE_COLLECTION_WAKE_REASONS,
    payload: Record<string, unknown>,
    owners: (NoticeAgent | null | undefined)[],
  ) => {
    const { failedAgentIds } = await wakeAll(effects, {
      companyId: snapshot.companyId,
      step,
      convenerIssueId: record.convenerIssueId,
      cardInteractionId: record.cardInteractionId,
      payload,
    }, owners);
    const convenerId = snapshot.convener?.id;
    if (
      convenerId &&
      owners.some((owner) => owner?.id === convenerId) &&
      !failedAgentIds.has(convenerId)
    ) {
      convenerWake = { exists: true, status: "queued" };
    }
  };

  for (let step = 0; step < MAX_STEPS_PER_PASS; step += 1) {
    const decision = decideVoteCollection({
      record,
      votes: snapshot.votes,
      cardStatus: snapshot.cardStatus,
      existingBlockerIssueIds,
      convenerWake,
      now,
    });

    if (decision.kind === "wait" || decision.kind === "settled") {
      steps.push({ kind: decision.kind, detail: decision.reason });
      break;
    }

    switch (decision.kind) {
      case "link_blockers": {
        await effects.linkBlockers({
          companyId: snapshot.companyId,
          convenerIssueId: record.convenerIssueId,
          blockerIssueIds: decision.blockerIssueIds,
        });
        existingBlockerIssueIds = [...new Set([...existingBlockerIssueIds, ...decision.blockerIssueIds])];
        record = { ...record, blockersLinkedAt: nowIso, blockersLinkedBy: "backstop" };
        recordChanged = true;
        steps.push({ kind: decision.kind, detail: decision.blockerIssueIds.join(",") });
        break;
      }

      case "confirm_blockers": {
        // Record only. The edges are already there and somebody else put them
        // there, so there is nothing to do and nobody to tell: no comment, no
        // wake, and `blockersLinkedBy` says whose edges these are.
        record = { ...record, blockersLinkedAt: nowIso, blockersLinkedBy: "observed" };
        recordChanged = true;
        steps.push({ kind: decision.kind, detail: decision.blockerIssueIds.join(",") });
        break;
      }

      case "post_summary": {
        const notice = buildVoteCollectionSummaryNotice({
          conclusions: decision.conclusions,
          conclusion: decision.conclusion,
          voters: snapshot.voterByVoteIssueId,
          approver: snapshot.approver,
          convenerIssue: snapshot.convenerIssue,
          cardInteractionId: record.cardInteractionId,
          clickDeadlineMinutes,
        });
        // The summary goes on 发卡单 so it sits next to the card being clicked.
        const comment = await post(effects, snapshot.companyId, record.cardIssueId, notice);
        record = {
          ...record,
          collectedAt: record.collectedAt ?? nowIso,
          summaryPostedAt: nowIso,
          summaryCommentId: comment.id,
        };
        recordChanged = true;
        // "票齐自动唤醒召集人": a wake, not a mention — a mention does not wake
        // anyone. The approver is woken too, because they are the one who has
        // to click and @ alone would not reach them either.
        await wakeOwners("collected", {
          cardIssueId: record.cardIssueId,
          cardInteractionId: record.cardInteractionId,
          convenerIssueId: record.convenerIssueId,
          conclusion: decision.conclusion,
        }, [snapshot.convener, snapshot.approver]);
        steps.push({ kind: decision.kind, detail: decision.conclusion });
        break;
      }

      case "halt_for_human": {
        const notice = buildVoteCollectionHaltNotice({
          conclusions: decision.conclusions,
          voters: snapshot.voterByVoteIssueId,
          convener: snapshot.convener,
          convenerIssue: snapshot.convenerIssue,
          cardInteractionId: record.cardInteractionId,
        });
        await post(effects, snapshot.companyId, record.cardIssueId, notice);
        record = {
          ...record,
          collectedAt: record.collectedAt ?? nowIso,
          haltedForHumanAt: nowIso,
        };
        recordChanged = true;
        await wakeOwners("halted", {
          cardIssueId: record.cardIssueId,
          cardInteractionId: record.cardInteractionId,
          convenerIssueId: record.convenerIssueId,
          conclusions: decision.conclusions.map((conclusion) => conclusion.conclusion),
        }, [snapshot.convener]);
        steps.push({
          kind: decision.kind,
          detail: decision.conclusions.map((conclusion) => conclusion.conclusion).join(" / "),
        });
        break;
      }

      case "escalate_unclicked": {
        const notice = buildVoteCollectionUnclickedNotice({
          waitedMs: decision.waitedMs,
          escalationAgents: snapshot.escalationAgents,
          cardInteractionId: record.cardInteractionId,
          conclusion: null,
          convenerIssue: snapshot.convenerIssue,
        });
        await post(effects, snapshot.companyId, record.cardIssueId, notice);
        record = { ...record, unclickedEscalatedAt: nowIso };
        recordChanged = true;
        await wakeOwners("unclicked", {
          cardIssueId: record.cardIssueId,
          cardInteractionId: record.cardInteractionId,
          waitedMs: decision.waitedMs,
        }, snapshot.escalationAgents);
        steps.push({ kind: decision.kind, detail: String(decision.waitedMs) });
        break;
      }

      case "escalate_wake_failure": {
        const notice = buildVoteCollectionWakeFailureNotice({
          wakeStatus: decision.wakeStatus,
          convener: snapshot.convener,
          escalationAgents: snapshot.escalationAgents,
          cardIssue: snapshot.cardIssue,
          cardInteractionId: record.cardInteractionId,
        });
        // On 召集单: this is about collection having no owner, not about the card.
        await post(effects, snapshot.companyId, record.convenerIssueId, notice);
        record = { ...record, wakeFailureEscalatedAt: nowIso };
        recordChanged = true;
        await wakeOwners("wakeFailure", {
          cardIssueId: record.cardIssueId,
          cardInteractionId: record.cardInteractionId,
          convenerIssueId: record.convenerIssueId,
          wakeStatus: decision.wakeStatus,
        }, [snapshot.convener, ...snapshot.escalationAgents]);
        steps.push({ kind: decision.kind, detail: decision.wakeStatus ?? "missing" });
        break;
      }

      case "escalate_votes_unusable": {
        const notice = buildVoteCollectionUnusableNotice({
          problems: decision.problems,
          voters: snapshot.voterByVoteIssueId,
          convener: snapshot.convener,
          cardIssue: snapshot.cardIssue,
        });
        await post(effects, snapshot.companyId, record.convenerIssueId, notice);
        record = { ...record, votesUnusableEscalatedAt: nowIso };
        recordChanged = true;
        await wakeOwners("unusable", {
          cardIssueId: record.cardIssueId,
          convenerIssueId: record.convenerIssueId,
          problems: decision.problems,
        }, [snapshot.convener]);
        steps.push({
          kind: decision.kind,
          detail: decision.problems.map((problem) => problem.reason).join(","),
        });
        break;
      }
    }
  }

  if (recordChanged) {
    await effects.saveRecord({
      companyId: snapshot.companyId,
      convenerIssueId: record.convenerIssueId,
      key: VOTE_COLLECTION_DOCUMENT_KEY,
      body: serializeVoteCollectionRecord(record),
    });
  }

  return { convenerIssueId: snapshot.convenerIssue.id, steps, recordSaved: recordChanged };
}

async function post(
  effects: VoteCollectionEffects,
  companyId: string,
  issueId: string,
  notice: VoteCollectionNotice,
) {
  return effects.postComment({
    companyId,
    issueId,
    body: notice.body,
    presentation: notice.presentation,
    metadata: notice.metadata,
  });
}

/**
 * Wake each distinct agent once and report which wakes did not go out. A wake
 * that throws must not stop the rest: the comment is already posted, and
 * losing one wake is exactly the failure this feature escalates rather than
 * propagates.
 */
async function wakeAll(
  effects: VoteCollectionEffects,
  input: {
    companyId: string;
    step: keyof typeof VOTE_COLLECTION_WAKE_REASONS;
    convenerIssueId: string;
    cardInteractionId: string;
    payload: Record<string, unknown>;
  },
  agents: (NoticeAgent | null | undefined)[],
): Promise<{ failedAgentIds: Set<string> }> {
  const seen = new Set<string>();
  const failedAgentIds = new Set<string>();
  for (const agent of agents) {
    if (!agent || seen.has(agent.id)) continue;
    seen.add(agent.id);
    try {
      await effects.wakeAgent({
        companyId: input.companyId,
        agentId: agent.id,
        reason: VOTE_COLLECTION_WAKE_REASONS[input.step],
        payload: input.payload,
        idempotencyKey: voteCollectionWakeIdempotencyKey({
          step: input.step,
          convenerIssueId: input.convenerIssueId,
          cardInteractionId: input.cardInteractionId,
          agentId: agent.id,
        }),
      });
    } catch {
      // Swallowed on purpose: see the note above.
      failedAgentIds.add(agent.id);
    }
  }
  return { failedAgentIds };
}

/** Convenience wrapper for a whole company's convenings. */
export async function runVoteCollectionBackstop(
  snapshots: VoteCollectionSnapshot[],
  effects: VoteCollectionEffects,
  now: Date = new Date(),
): Promise<VoteCollectionPassResult[]> {
  const results: VoteCollectionPassResult[] = [];
  for (const snapshot of snapshots) {
    results.push(await applyVoteCollectionPass(snapshot, effects, now));
  }
  return results;
}
