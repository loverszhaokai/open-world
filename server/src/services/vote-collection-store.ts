/**
 * Database half of the vote-collection backstop — PEN-1856.
 *
 * Reads every convening the `vote-collection` documents declare, turns each
 * into a `VoteCollectionSnapshot`, and provides the effects that apply a
 * decision. Kept separate from `vote-collection-backstop.ts` so the sequencing
 * rules stay testable without a database.
 *
 * Its writes are deliberately narrow: blocker rows pointing at the convener's
 * task, `authorType: "system"` issue comments, agent wakes, and the convening
 * document. It never writes `issue_thread_interactions`, so no code path here
 * can resolve a card, and it never calls a chat, mail or webhook service, so no
 * path here reaches an external channel.
 */

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  documents,
  issueComments,
  issueDocuments,
  issueRelations,
  issueThreadInteractions,
  issues,
  type Db,
} from "@paperclipai/db";
import { documentService } from "./documents.js";
import { findExistingIssueBlockersResolvedWakeForReadyState } from "./issue-dependency-wakeups.js";
import { issueService } from "./issues.js";
import {
  VOTE_COLLECTION_DOCUMENT_KEY,
  convenerWakeFailed,
  parseVoteCollectionRecord,
  type VoteCollectionRecord,
  type VoteCollectionWakeObservation,
  type VoteObservation,
} from "./vote-collection.js";
import {
  VOTE_COLLECTION_CONVENER_WAKE_STEPS,
  applyVoteCollectionPass,
  voteCollectionWakeIdempotencyKey,
  type VoteCollectionEffects,
  type VoteCollectionSnapshot,
} from "./vote-collection-backstop.js";
import type { NoticeAgent, NoticeIssue } from "./vote-collection-notices.js";

/** Presentation title of the rejected-record notice, used to find the last one. */
const RECORD_REJECTED_NOTICE_TITLE = "收票记录无效";

const VOTE_COLLECTION_DOCUMENT_TITLE = "收票记录";

/** Convenings examined per pass. Far above any realistic concurrent count. */
const MAX_CONVENINGS_PER_PASS = 200;

/** Most recent voter comments read per vote task; the last marker wins. */
const VOTER_COMMENTS_PER_VOTE = 10;

/** A card id that no longer resolves to a row. */
const MISSING_CARD_STATUS = "missing";

type HeartbeatWakeup = (
  agentId: string,
  options: {
    source: "automation";
    triggerDetail: "system";
    reason: string;
    payload: Record<string, unknown>;
    idempotencyKey: string;
  },
) => Promise<unknown>;

function issueSummary(row: {
  id: string;
  identifier: string | null;
  title: string;
}): NoticeIssue {
  return { id: row.id, identifier: row.identifier, title: row.title };
}

/**
 * Load every declared convening.
 *
 * One batch of queries regardless of how many convenings are open: the
 * document scan comes first, then the related rows are fetched by id.
 */
export async function loadVoteCollectionSnapshots(
  db: Db,
  options: { limit?: number } = {},
): Promise<VoteCollectionSnapshot[]> {
  const documentRows = await db
    .select({
      companyId: issueDocuments.companyId,
      convenerIssueId: issueDocuments.issueId,
      documentUpdatedAt: documents.updatedAt,
      latestBody: documents.latestBody,
      convenerIdentifier: issues.identifier,
      convenerTitle: issues.title,
      convenerBlockedTransitionAt: issues.blockedTransitionAt,
    })
    .from(issueDocuments)
    .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
    .innerJoin(issues, eq(issueDocuments.issueId, issues.id))
    .where(eq(issueDocuments.key, VOTE_COLLECTION_DOCUMENT_KEY))
    .orderBy(desc(documents.updatedAt))
    .limit(options.limit ?? MAX_CONVENINGS_PER_PASS);

  if (documentRows.length === 0) return [];

  type Parsed = (typeof documentRows)[number] & {
    record: VoteCollectionRecord | null;
    recordErrors: string[];
  };
  const parsed: Parsed[] = documentRows.map((row) => {
    const result = parseVoteCollectionRecord(row.latestBody);
    return result.ok
      ? { ...row, record: result.record, recordErrors: [] }
      : { ...row, record: null, recordErrors: result.errors };
  });

  const records = parsed.filter((row): row is Parsed & { record: VoteCollectionRecord } => row.record !== null);
  const convenerIssueIds = [...new Set(parsed.map((row) => row.convenerIssueId))];
  const relatedIssueIds = [
    ...new Set(records.flatMap((row) => [row.record.cardIssueId, ...row.record.voteIssueIds])),
  ];
  const interactionIds = [...new Set(records.map((row) => row.record.cardInteractionId))];

  const [interactionRows, issueRows, blockerRows, rejectionRows] = await Promise.all([
    interactionIds.length > 0
      ? db
          .select({ id: issueThreadInteractions.id, status: issueThreadInteractions.status })
          .from(issueThreadInteractions)
          .where(inArray(issueThreadInteractions.id, interactionIds))
      : Promise.resolve([]),
    relatedIssueIds.length > 0
      ? db
          .select({
            id: issues.id,
            identifier: issues.identifier,
            title: issues.title,
            status: issues.status,
            assigneeAgentId: issues.assigneeAgentId,
          })
          .from(issues)
          .where(inArray(issues.id, relatedIssueIds))
      : Promise.resolve([]),
    db
      .select({
        blockerIssueId: issueRelations.issueId,
        blockedIssueId: issueRelations.relatedIssueId,
      })
      .from(issueRelations)
      .where(
        and(
          eq(issueRelations.type, "blocks"),
          inArray(issueRelations.relatedIssueId, convenerIssueIds),
        ),
      ),
    db
      .select({
        issueId: issueComments.issueId,
        createdAt: issueComments.createdAt,
      })
      .from(issueComments)
      .where(
        and(
          inArray(issueComments.issueId, convenerIssueIds),
          sql`${issueComments.presentation}->>'title' = ${RECORD_REJECTED_NOTICE_TITLE}`,
        ),
      ),
  ]);

  const voteIssueIds = [...new Set(records.flatMap((row) => row.record.voteIssueIds))];
  const issuesById = new Map(issueRows.map((row) => [row.id, row]));
  const voterCommentRows = voteIssueIds.length > 0
    ? await db
        .select({
          issueId: issueComments.issueId,
          authorAgentId: issueComments.authorAgentId,
          body: issueComments.body,
          createdAt: issueComments.createdAt,
        })
        .from(issueComments)
        .where(
          and(
            inArray(issueComments.issueId, voteIssueIds),
            sql`${issueComments.authorAgentId} is not null`,
          ),
        )
        .orderBy(issueComments.issueId, desc(issueComments.createdAt))
    : [];
  // Voters are only known once the vote tasks are loaded, so the agent lookup
  // comes last; without their assignees a notice could not name who voted.
  const agentIds = [
    ...new Set(
      [
        ...records.flatMap((row) => [
          row.record.convenerAgentId,
          row.record.approverAgentId,
          ...row.record.escalationAgentIds,
        ]),
        ...voteIssueIds.map((voteIssueId) => issuesById.get(voteIssueId)?.assigneeAgentId ?? null),
      ].filter((agentId): agentId is string => Boolean(agentId)),
    ),
  ];
  const agentRows = agentIds.length > 0
    ? await db
        .select({ id: agents.id, name: agents.name })
        .from(agents)
        .where(inArray(agents.id, agentIds))
    : [];

  const interactionStatusById = new Map(interactionRows.map((row) => [row.id, row.status]));
  const agentsById = new Map<string, NoticeAgent>(
    agentRows.map((row) => [row.id, { id: row.id, name: row.name }]),
  );
  const blockersByConvenerIssueId = new Map<string, string[]>();
  for (const row of blockerRows) {
    const list = blockersByConvenerIssueId.get(row.blockedIssueId) ?? [];
    list.push(row.blockerIssueId);
    blockersByConvenerIssueId.set(row.blockedIssueId, list);
  }
  const lastRejectionByIssueId = new Map<string, Date>();
  for (const row of rejectionRows) {
    const current = lastRejectionByIssueId.get(row.issueId);
    if (!current || row.createdAt.getTime() > current.getTime()) {
      lastRejectionByIssueId.set(row.issueId, row.createdAt);
    }
  }
  // Only the vote owner's own words count as their vote, so a platform notice
  // or a bystander's comment can never be read as a conclusion.
  const voterBodiesByIssueId = new Map<string, string[]>();
  for (const row of voterCommentRows) {
    const voteIssue = issuesById.get(row.issueId);
    if (!voteIssue || !row.authorAgentId || row.authorAgentId !== voteIssue.assigneeAgentId) continue;
    const list = voterBodiesByIssueId.get(row.issueId) ?? [];
    if (list.length >= VOTER_COMMENTS_PER_VOTE) continue;
    list.push(row.body);
    voterBodiesByIssueId.set(row.issueId, list);
  }

  const snapshots: VoteCollectionSnapshot[] = [];
  for (const row of parsed) {
    const convenerIssue: NoticeIssue = {
      id: row.convenerIssueId,
      identifier: row.convenerIdentifier,
      title: row.convenerTitle,
    };
    const base = {
      companyId: row.companyId,
      convenerIssue,
      documentUpdatedAt: row.documentUpdatedAt,
      lastRecordRejectionNoticeAt: lastRejectionByIssueId.get(row.convenerIssueId) ?? null,
      existingBlockerIssueIds: blockersByConvenerIssueId.get(row.convenerIssueId) ?? [],
    };

    if (!row.record) {
      snapshots.push({
        ...base,
        record: null,
        recordErrors: row.recordErrors,
        cardIssue: null,
        cardStatus: MISSING_CARD_STATUS,
        votes: [],
        convenerWake: { exists: false, status: null },
        convener: null,
        approver: null,
        escalationAgents: [],
        voterByVoteIssueId: new Map(),
      });
      continue;
    }

    const record = row.record;
    const votes: VoteObservation[] = record.voteIssueIds.map((voteIssueId) => {
      const voteIssue = issuesById.get(voteIssueId);
      // A vote task that no longer exists cannot be waited on; report it as
      // abandoned so the convening escalates instead of hanging.
      if (!voteIssue) {
        return { issueId: voteIssueId, exists: false, identifier: null, status: "cancelled", latestBody: null };
      }
      const bodies = voterBodiesByIssueId.get(voteIssueId) ?? [];
      return {
        issueId: voteIssueId,
        exists: true,
        identifier: voteIssue.identifier,
        status: voteIssue.status,
        // Oldest first, so the newest marker is the one that wins.
        latestBody: bodies.length > 0 ? [...bodies].reverse().join("\n\n") : null,
      };
    });

    snapshots.push({
      ...base,
      record,
      recordErrors: [],
      cardIssue: (() => {
        const cardIssue = issuesById.get(record.cardIssueId);
        return cardIssue ? issueSummary(cardIssue) : null;
      })(),
      cardStatus: interactionStatusById.get(record.cardInteractionId) ?? MISSING_CARD_STATUS,
      votes,
      convenerWake: await readConvenerWake(db, {
        companyId: row.companyId,
        record,
        convenerBlockedTransitionAt: row.convenerBlockedTransitionAt,
      }),
      convener: agentsById.get(record.convenerAgentId) ?? null,
      approver: record.approverAgentId ? agentsById.get(record.approverAgentId) ?? null : null,
      escalationAgents: record.escalationAgentIds
        .map((agentId) => agentsById.get(agentId))
        .filter((agent): agent is NoticeAgent => Boolean(agent)),
      voterByVoteIssueId: new Map(
        record.voteIssueIds.map((voteIssueId) => [
          voteIssueId,
          (() => {
            const voteIssue = issuesById.get(voteIssueId);
            const voterId = voteIssue?.assigneeAgentId ?? null;
            return voterId ? agentsById.get(voterId) ?? null : null;
          })(),
        ]),
      ),
    });
  }
  return snapshots;
}

/**
 * Whether the convener has a live wake for this convening, from either source:
 * the dependency wake the blocker edges produce, or the backstop's own wake.
 * Either one means the convener has been told.
 *
 * PEN-2079 B: "the backstop's own wake" is whichever step this convening
 * actually used — `collected` on agreeing votes, `halted` on a split — so every
 * key in `VOTE_COLLECTION_CONVENER_WAKE_STEPS` is read and the most recent row
 * wins. Reading only `collected` reported every halted convening as "唤醒召集人
 * 这一步没成" one backstop tick (5 minutes) after the halt wake had in fact gone
 * out, and sent that to CAO and CEO.
 */
async function readConvenerWake(
  db: Db,
  input: {
    companyId: string;
    record: VoteCollectionRecord;
    convenerBlockedTransitionAt: Date | null;
  },
): Promise<VoteCollectionWakeObservation> {
  const { companyId, record } = input;
  const ownKeys = VOTE_COLLECTION_CONVENER_WAKE_STEPS.map((step) =>
    voteCollectionWakeIdempotencyKey({
      step,
      convenerIssueId: record.convenerIssueId,
      cardInteractionId: record.cardInteractionId,
      agentId: record.convenerAgentId,
    }),
  );
  const ownRows = await db
    .select({ status: agentWakeupRequests.status, requestedAt: agentWakeupRequests.requestedAt })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, companyId),
        inArray(agentWakeupRequests.idempotencyKey, ownKeys),
      ),
    )
    .orderBy(desc(agentWakeupRequests.requestedAt));
  const own = pickLatestConvenerWake(ownRows);
  if (own) return { exists: true, status: own.status };

  const dependencyWake = await findExistingIssueBlockersResolvedWakeForReadyState(db, {
    companyId,
    dependentIssueId: record.convenerIssueId,
    blockerIssueIds: record.voteIssueIds,
    blockedTransitionAt: input.convenerBlockedTransitionAt,
  });
  return dependencyWake
    ? { exists: true, status: dependencyWake.status }
    : { exists: false, status: null };
}

/**
 * The convener wake that speaks for this convening: the most recently requested
 * one. Rows that share the newest timestamp — two steps queued inside the same
 * pass, which `requestedAt` cannot order — resolve to a delivered one, because
 * on a tie the convener was in fact reached and reporting a lost wake would be
 * the false alarm this function exists to avoid.
 *
 * Takes rows already ordered newest first.
 */
export function pickLatestConvenerWake<T extends { status: string; requestedAt: Date }>(
  rows: readonly T[],
): T | null {
  const newest = rows[0];
  if (!newest) return null;
  const tied = rows.filter((row) => row.requestedAt.getTime() === newest.requestedAt.getTime());
  return tied.find((row) => !convenerWakeFailed({ exists: true, status: row.status })) ?? newest;
}

/** The write side. Each effect is idempotent or guarded by the record stamps. */
export function voteCollectionEffects(
  db: Db,
  deps: { wakeup: HeartbeatWakeup | null },
): VoteCollectionEffects {
  const issuesSvc = issueService(db);
  const documentsSvc = documentService(db);
  return {
    linkBlockers: async (input) => {
      // Plain blocker rows on the convener's task. The unique edge index makes
      // a repeat a no-op; no issue status is touched, so this cannot change
      // what any task is waiting on beyond recording the dependency.
      await db
        .insert(issueRelations)
        .values(
          input.blockerIssueIds.map((blockerIssueId) => ({
            companyId: input.companyId,
            issueId: blockerIssueId,
            relatedIssueId: input.convenerIssueId,
            type: "blocks" as const,
          })),
        )
        .onConflictDoNothing();
    },
    postComment: async (input) => {
      // `authorType: "system"` with no user actor and no `mirrorToSlack`: the
      // comment stays in the platform. See the module note.
      const comment = await issuesSvc.addComment(
        input.issueId,
        input.body,
        {},
        {
          authorType: "system",
          presentation: input.presentation,
          metadata: input.metadata,
        },
      );
      return { id: comment.id };
    },
    saveRecord: async (input) => {
      // Through the document service so the revision chain stays consistent;
      // the stamped record is then auditable revision by revision. The current
      // revision is read here rather than from the snapshot so a concurrent
      // edit by the convener surfaces as a conflict instead of being clobbered.
      const existing = await documentsSvc.getIssueDocumentByKey(input.convenerIssueId, input.key);
      await documentsSvc.upsertIssueDocument({
        issueId: input.convenerIssueId,
        key: input.key,
        title: VOTE_COLLECTION_DOCUMENT_TITLE,
        format: "markdown",
        body: input.body,
        baseRevisionId: existing?.latestRevisionId ?? null,
        changeSummary: "收票兜底更新进度",
      });
    },
    wakeAgent: async (input) => {
      if (!deps.wakeup) return;
      await deps.wakeup(input.agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: input.reason,
        payload: input.payload,
        idempotencyKey: input.idempotencyKey,
      });
    },
  };
}

/** Backstop cadence: well inside the 30-minute click deadline it enforces. */
export const VOTE_COLLECTION_BACKSTOP_INTERVAL_MS = 5 * 60 * 1000;
export const VOTE_COLLECTION_BACKSTOP_STARTUP_DELAY_MS = 60 * 1000;

export type VoteCollectionBackstopTickResult = {
  convenings: number;
  /** Convenings where this tick did something observable. */
  acted: number;
  steps: Record<string, number>;
  failures: { convenerIssueId: string; error: unknown }[];
};

/**
 * One backstop tick over every declared convening. Returns a count per step so
 * a quiet tick (the common case) logs nothing.
 */
export function voteCollectionBackstopService(
  db: Db,
  deps: { wakeup: HeartbeatWakeup | null },
) {
  return {
    tick: async (now = new Date()): Promise<VoteCollectionBackstopTickResult> => {
      const snapshots = await loadVoteCollectionSnapshots(db);
      const steps: Record<string, number> = {};
      const failures: VoteCollectionBackstopTickResult["failures"] = [];
      let acted = 0;
      for (const snapshot of snapshots) {
        // One convening's failure must not strand the others, so the error is
        // reported and the loop continues.
        let result;
        try {
          // One transaction per convening, so a posted notice and the record
          // stamp that marks it done commit together. Without this, a failed
          // stamp would leave the notice posted and re-post it every tick.
          // Wakes deliberately stay outside: they are keyed and idempotent,
          // and a duplicate wake is harmless where a lost one is not.
          result = await db.transaction(async (tx) =>
            applyVoteCollectionPass(snapshot, voteCollectionEffects(tx as unknown as Db, deps), now),
          );
        } catch (err) {
          steps.failed = (steps.failed ?? 0) + 1;
          failures.push({ convenerIssueId: snapshot.convenerIssue.id, error: err });
          continue;
        }
        let actedHere = false;
        for (const step of result.steps) {
          steps[step.kind] = (steps[step.kind] ?? 0) + 1;
          if (step.kind !== "wait" && step.kind !== "settled") actedHere = true;
        }
        if (actedHere) acted += 1;
      }
      return { convenings: snapshots.length, acted, steps, failures };
    },
  };
}
