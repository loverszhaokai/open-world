/**
 * Database-level cover for the vote-collection backstop (PEN-1856).
 *
 * `vote-collection.test.ts` and `vote-collection-backstop.test.ts` pin the
 * decisions and the sequencing. This file runs the real queries and writes
 * against Postgres, so the loader's SQL and the effects are exercised rather
 * than only typechecked.
 */

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  documentRevisions,
  documents,
  issueComments,
  issueDocuments,
  issueRelations,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  VOTE_COLLECTION_DOCUMENT_KEY,
  parseVoteCollectionRecord,
  serializeVoteCollectionRecord,
  type VoteCollectionRecord,
} from "../services/vote-collection.js";
import { VOTE_COLLECTION_RECORD_SCHEMA } from "../services/vote-collection.js";
import {
  loadVoteCollectionSnapshots,
  pickLatestConvenerWake,
  voteCollectionEffects,
  voteCollectionBackstopService,
} from "../services/vote-collection-store.js";
import { voteCollectionWakeIdempotencyKey } from "../services/vote-collection-backstop.js";

// Needs no database, so it runs on hosts where the suite below is skipped.
describe("pickLatestConvenerWake", () => {
  const row = (status: string, requestedAt: string) => ({ status, requestedAt: new Date(requestedAt) });

  it("returns nothing when the convener was never woken for this convening", () => {
    expect(pickLatestConvenerWake([])).toBeNull();
  });

  it("lets the most recent wake speak, whichever step filed it", () => {
    expect(pickLatestConvenerWake([
      row("failed", "2026-12-13T19:38:00.000Z"),
      row("coalesced", "2026-12-13T19:30:00.000Z"),
    ])?.status).toBe("failed");
  });

  // Two steps queued inside one pass share a timestamp, and `requestedAt`
  // cannot order them. The convener was reached, so do not call it a lost wake.
  it("resolves a tie to the delivered wake", () => {
    const sameInstant = "2026-12-13T19:38:00.000Z";
    expect(pickLatestConvenerWake([
      row("failed", sameInstant),
      row("queued", sameInstant),
    ])?.status).toBe("queued");
    expect(pickLatestConvenerWake([
      row("failed", sameInstant),
      row("cancelled", sameInstant),
    ])?.status).toBe("failed");
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres vote-collection tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("vote collection backstop (postgres)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const wakes: { agentId: string; reason: string; idempotencyKey: string }[] = [];

  const wakeup = async (
    agentId: string,
    options: { reason: string; idempotencyKey: string },
  ) => {
    wakes.push({ agentId, reason: options.reason, idempotencyKey: options.idempotencyKey });
    // Mirror what the heartbeat queue would persist, so the next pass can see
    // that the convener was woken.
    await db.insert(agentWakeupRequests).values({
      companyId: scenarioCompanyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: options.reason,
      status: "queued",
      idempotencyKey: options.idempotencyKey,
    });
    return null;
  };

  let scenarioCompanyId = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-vote-collection-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    wakes.length = 0;
    await db.delete(issueComments);
    await db.delete(issueDocuments);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(issueThreadInteractions);
    await db.delete(agentWakeupRequests);
    await db.delete(issueRelations);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  type Scenario = {
    companyId: string;
    cao: string;
    ceo: string;
    coo: string;
    cardIssueId: string;
    convenerIssueId: string;
    voteIssueIds: [string, string];
    cardInteractionId: string;
    record: VoteCollectionRecord;
  };

  async function seed(options: {
    votes?: [string | null, string | null];
    voteStatuses?: [string, string];
    cardStatus?: string;
    recordOverrides?: Partial<VoteCollectionRecord>;
    recordBody?: string;
    linkBlockers?: boolean;
  } = {}): Promise<Scenario> {
    const companyId = randomUUID();
    scenarioCompanyId = companyId;
    const cao = randomUUID();
    const ceo = randomUUID();
    const coo = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Penguins",
      issuePrefix: "PEN",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      { id: cao, companyId, name: "CAO", role: "chief_of_staff", status: "idle" },
      { id: ceo, companyId, name: "CEO", role: "ceo", status: "idle" },
      { id: coo, companyId, name: "COO", role: "coo", status: "idle" },
    ]);

    const insertIssue = async (input: {
      identifier: string;
      title: string;
      status: string;
      assigneeAgentId?: string | null;
    }) => {
      const id = randomUUID();
      await db.insert(issues).values({
        id,
        companyId,
        identifier: input.identifier,
        title: input.title,
        status: input.status,
        priority: "high",
        originKind: "manual",
        originFingerprint: "default",
        assigneeAgentId: input.assigneeAgentId ?? null,
      });
      return id;
    };

    const cardIssueId = await insertIssue({
      identifier: "PEN-694",
      title: "着落率分母口径",
      status: "in_review",
      assigneeAgentId: cao,
    });
    const convenerIssueId = await insertIssue({
      identifier: "PEN-1800",
      title: "3h 规则·超时召集",
      status: "in_progress",
      assigneeAgentId: cao,
    });
    const voteStatuses = options.voteStatuses ?? ["done", "done"];
    const voteCeo = await insertIssue({
      identifier: "PEN-1802",
      title: "CEO 独立投票",
      status: voteStatuses[0],
      assigneeAgentId: ceo,
    });
    const voteCoo = await insertIssue({
      identifier: "PEN-1803",
      title: "COO 独立投票",
      status: voteStatuses[1],
      assigneeAgentId: coo,
    });

    const cardInteractionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: cardInteractionId,
      companyId,
      issueId: cardIssueId,
      kind: "question",
      status: options.cardStatus ?? "pending",
      payload: { questions: [] } as never,
      createdByAgentId: cao,
    });

    const votes = options.votes ?? ["A", "A"];
    const voteBodies: [string, string] = [voteCeo, voteCoo] as never;
    void voteBodies;
    for (const [index, voteIssueId] of [voteCeo, voteCoo].entries()) {
      const conclusion = votes[index];
      if (conclusion === null || conclusion === undefined) continue;
      await db.insert(issueComments).values({
        companyId,
        issueId: voteIssueId,
        authorType: "agent",
        authorAgentId: index === 0 ? ceo : coo,
        body: `票：${conclusion}\n理由：独立判断。`,
      });
      // A platform notice on the same task must not be read as the vote.
      await db.insert(issueComments).values({
        companyId,
        issueId: voteIssueId,
        authorType: "system",
        body: "票：Z（这条是平台通知，不该被当成票）",
      });
    }

    const record: VoteCollectionRecord = {
      schema: VOTE_COLLECTION_RECORD_SCHEMA,
      cardIssueId,
      cardInteractionId,
      convenerIssueId,
      convenerAgentId: cao,
      voteIssueIds: [voteCeo, voteCoo],
      approverAgentId: ceo,
      escalationAgentIds: [cao, ceo],
      ...options.recordOverrides,
    };

    // Shaped like a document written through the API: one revision, and
    // `latestRevisionId` pointing at it, so updates pass the conflict check.
    const documentId = randomUUID();
    const revisionId = randomUUID();
    const body = options.recordBody ?? serializeVoteCollectionRecord(record);
    await db.insert(documents).values({
      id: documentId,
      companyId,
      title: "收票记录",
      format: "markdown",
      latestBody: body,
      latestRevisionId: revisionId,
      latestRevisionNumber: 1,
    });
    await db.insert(documentRevisions).values({
      id: revisionId,
      companyId,
      documentId,
      revisionNumber: 1,
      title: "收票记录",
      format: "markdown",
      body,
      createdByAgentId: cao,
    });
    await db.insert(issueDocuments).values({
      companyId,
      issueId: convenerIssueId,
      documentId,
      key: VOTE_COLLECTION_DOCUMENT_KEY,
    });

    if (options.linkBlockers !== false) {
      await db.insert(issueRelations).values([
        { companyId, issueId: voteCeo, relatedIssueId: convenerIssueId, type: "blocks" as const },
        { companyId, issueId: voteCoo, relatedIssueId: convenerIssueId, type: "blocks" as const },
      ]);
    }

    return {
      companyId,
      cao,
      ceo,
      coo,
      cardIssueId,
      convenerIssueId,
      voteIssueIds: [voteCeo, voteCoo],
      cardInteractionId,
      record,
    };
  }

  const service = () => voteCollectionBackstopService(db, { wakeup: wakeup as never });

  async function commentsOn(issueId: string) {
    return db
      .select({ body: issueComments.body, presentation: issueComments.presentation, authorType: issueComments.authorType })
      .from(issueComments)
      .where(and(eq(issueComments.issueId, issueId), eq(issueComments.authorType, "system")));
  }

  async function savedRecord(convenerIssueId: string) {
    const row = await db
      .select({ latestBody: documents.latestBody })
      .from(issueDocuments)
      .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
      .where(eq(issueDocuments.issueId, convenerIssueId))
      .then((rows) => rows[0]!);
    const parsed = parseVoteCollectionRecord(row.latestBody);
    if (!parsed.ok) throw new Error(`record did not round-trip: ${parsed.errors.join("; ")}`);
    return parsed.record;
  }

  it("loads a declared convening with the voter's own conclusion", async () => {
    const scenario = await seed();
    const snapshots = await loadVoteCollectionSnapshots(db);

    expect(snapshots).toHaveLength(1);
    const snapshot = snapshots[0]!;
    expect(snapshot.companyId).toBe(scenario.companyId);
    expect(snapshot.cardStatus).toBe("pending");
    expect(snapshot.cardIssue?.identifier).toBe("PEN-694");
    expect(snapshot.convener?.name).toBe("CAO");
    expect(snapshot.approver?.name).toBe("CEO");
    expect(snapshot.escalationAgents.map((agent) => agent.name)).toEqual(["CAO", "CEO"]);
    expect([...snapshot.existingBlockerIssueIds].sort()).toEqual([...scenario.voteIssueIds].sort());
    expect(snapshot.votes.map((vote) => vote.identifier)).toEqual(["PEN-1802", "PEN-1803"]);
    // The system comment on the vote task must not leak into the vote body.
    for (const vote of snapshot.votes) {
      expect(vote.latestBody).toContain("票：A");
      expect(vote.latestBody).not.toContain("Z");
    }
    expect(snapshot.voterByVoteIssueId.get(scenario.voteIssueIds[0])?.name).toBe("CEO");
    expect(snapshot.voterByVoteIssueId.get(scenario.voteIssueIds[1])?.name).toBe("COO");
  });

  it("summarizes agreeing votes onto 发卡单, wakes both owners, and stamps the record", async () => {
    const scenario = await seed();
    const result = await service().tick();

    expect(result.failures).toEqual([]);
    expect(result.acted).toBe(1);
    expect(result.steps.post_summary).toBe(1);

    const cardComments = await commentsOn(scenario.cardIssueId);
    expect(cardComments).toHaveLength(1);
    expect(cardComments[0]!.body).toContain("两票已收齐");
    expect(cardComments[0]!.body).toContain(`agent://${scenario.ceo}`);
    expect(cardComments[0]!.presentation?.title).toBe("两票已收齐，可以点卡");
    // Nothing is posted on the convener's task on the happy path.
    expect(await commentsOn(scenario.convenerIssueId)).toHaveLength(0);

    expect(wakes.map((wake) => wake.agentId)).toEqual([scenario.cao, scenario.ceo]);

    const saved = await savedRecord(scenario.convenerIssueId);
    expect(saved.summaryPostedAt).not.toBeNull();
    expect(saved.collectedAt).not.toBeNull();
    expect(saved.summaryCommentId).not.toBeNull();

    // The card is untouched: that is the hard constraint.
    const card = await db
      .select({ status: issueThreadInteractions.status, resolvedAt: issueThreadInteractions.resolvedAt })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, scenario.cardInteractionId))
      .then((rows) => rows[0]!);
    expect(card.status).toBe("pending");
    expect(card.resolvedAt).toBeNull();
  });

  it("is quiet on a second tick", async () => {
    const scenario = await seed();
    await service().tick();
    wakes.length = 0;
    const second = await service().tick();

    expect(second.acted).toBe(0);
    expect(await commentsOn(scenario.cardIssueId)).toHaveLength(1);
    expect(wakes).toHaveLength(0);
  });

  it("records the 票单 → 召集单 blockers when the convener never did", async () => {
    const scenario = await seed({
      linkBlockers: false,
      voteStatuses: ["done", "in_progress"],
      votes: ["A", null],
    });
    const result = await service().tick();

    expect(result.steps.link_blockers).toBe(1);
    const rows = await db
      .select({ blockerIssueId: issueRelations.issueId, blockedIssueId: issueRelations.relatedIssueId })
      .from(issueRelations);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.blockedIssueId).toBe(scenario.convenerIssueId);
      // COO constraint ①: never on 发卡单.
      expect(row.blockedIssueId).not.toBe(scenario.cardIssueId);
      expect(scenario.voteIssueIds).toContain(row.blockerIssueId);
    }
    // Nothing is posted while a vote is still outstanding.
    expect(await commentsOn(scenario.cardIssueId)).toHaveLength(0);
  });

  it("links already completed votes on the first scan, idempotently, before collecting", async () => {
    const scenario = await seed({ linkBlockers: false });
    const now = new Date("2026-12-12T00:00:00.000Z");
    const first = await service().tick(now);
    expect(first.failures).toEqual([]);
    expect(first.steps.link_blockers).toBe(1);
    expect(first.steps.post_summary).toBe(1);
    expect(first.steps.escalate_wake_failure).toBeUndefined();
    const saved = await savedRecord(scenario.convenerIssueId);
    expect(saved.blockersLinkedAt).toBe(now.toISOString());
    expect(saved.summaryPostedAt).toBe(now.toISOString());

    // Exercise the real relation store on done tasks, including a replayed write.
    await voteCollectionEffects(db, { wakeup: null }).linkBlockers({
      companyId: scenario.companyId, convenerIssueId: scenario.convenerIssueId,
      blockerIssueIds: scenario.voteIssueIds,
    });
    const edges = await db.select().from(issueRelations);
    expect(edges).toHaveLength(2);
    expect(edges.map((edge) => edge.issueId).sort()).toEqual([...scenario.voteIssueIds].sort());
    expect(edges.every((edge) => edge.relatedIssueId === scenario.convenerIssueId && edge.type === "blocks")).toBe(true);
    await db.update(agentWakeupRequests).set({ status: "coalesced" });
    const second = await service().tick(new Date(now.getTime() + 60_000));
    expect(second.acted).toBe(0);
    expect(await commentsOn(scenario.cardIssueId)).toHaveLength(1);
    expect(wakes).toHaveLength(2);
    const late = await service().tick(new Date(now.getTime() + 30 * 60_000));
    expect(late.steps.escalate_unclicked).toBe(1);
    expect(late.steps.escalate_wake_failure).toBeUndefined();
    expect(wakes).toHaveLength(4);
    expect((await service().tick(new Date(now.getTime() + 31 * 60_000))).acted).toBe(0);
    const [card] = await db.select().from(issueThreadInteractions);
    expect(card!.status).toBe("pending");
    expect(card!.resolvedAt).toBeNull();
  });

  it.each([false, true])("escalates a deleted completed vote once (edges already present: %s)", async (linkBlockers) => {
    const scenario = await seed({ linkBlockers });
    await db.delete(issues).where(eq(issues.id, scenario.voteIssueIds[1]));
    const first = await service().tick();
    expect(first.failures).toEqual([]);
    expect(first.steps.escalate_votes_unusable).toBe(1);
    expect(first.steps.post_summary).toBeUndefined();
    const edges = await db.select().from(issueRelations);
    expect(edges).toHaveLength(1);
    expect(edges[0]!.issueId).toBe(scenario.voteIssueIds[0]);
    expect(edges[0]!.relatedIssueId).toBe(scenario.convenerIssueId);
    expect(await commentsOn(scenario.convenerIssueId)).toHaveLength(1);
    expect(await commentsOn(scenario.cardIssueId)).toHaveLength(0);
    expect(wakes.map((wake) => wake.agentId)).toEqual([scenario.cao]);
    expect((await savedRecord(scenario.convenerIssueId)).votesUnusableEscalatedAt).not.toBeNull();
    const second = await service().tick();
    expect(second.failures).toEqual([]);
    expect(second.acted).toBe(0);
    expect(await commentsOn(scenario.convenerIssueId)).toHaveLength(1);
    expect(wakes).toHaveLength(1);
  });

  it("still links an existing cancelled vote and escalates once", async () => {
    const scenario = await seed({ linkBlockers: false, voteStatuses: ["done", "cancelled"] });
    const first = await service().tick();
    expect(first.failures).toEqual([]);
    expect(first.steps.link_blockers).toBe(1);
    expect(first.steps.escalate_votes_unusable).toBe(1);
    const edges = await db.select().from(issueRelations);
    expect(edges).toHaveLength(2);
    expect(edges.every((edge) => edge.relatedIssueId === scenario.convenerIssueId)).toBe(true);
    expect((await service().tick()).acted).toBe(0);
    expect(await commentsOn(scenario.convenerIssueId)).toHaveLength(1);
    expect(wakes).toHaveLength(1);
  });

  it("does not repair missing edges after the original card was rejected", async () => {
    const scenario = await seed({ linkBlockers: false, cardStatus: "rejected" });
    expect((await service().tick()).acted).toBe(0);
    expect(await db.select().from(issueRelations)).toHaveLength(0);
    expect(await commentsOn(scenario.cardIssueId)).toHaveLength(0);
    expect(wakes).toHaveLength(0);
    expect((await savedRecord(scenario.convenerIssueId)).blockersLinkedAt).toBeNull();
  });

  it("halts on 发卡单 when the two votes disagree", async () => {
    const scenario = await seed({ votes: ["A", "B"], linkBlockers: false });
    const result = await service().tick();

    expect(result.steps.halt_for_human).toBe(1);
    const cardComments = await commentsOn(scenario.cardIssueId);
    expect(cardComments[0]!.body).toContain("两票**不一致**");
    expect(cardComments[0]!.body).toContain("留给 Kai 本人定");
    expect(cardComments[0]!.body).not.toContain("可以去点卡");
    expect((await savedRecord(scenario.convenerIssueId)).haltedForHumanAt).not.toBeNull();
    expect(wakes.map((wake) => wake.agentId)).toEqual([scenario.cao]);
  });

  // PEN-2079 B, reproduced from PEN-2061: the halt branch woke the convener at
  // 19:38 under the `halted` idempotency key, and five minutes later the next
  // tick posted "票齐了，但唤醒召集人这一步没成（唤醒状态：从未建立）" on 召集单 and
  // escalated it to CAO and CEO — because the observation only read the
  // `collected` key. Every split vote hit this.
  it("does not report a lost wake on the tick after a halt", async () => {
    const scenario = await seed({ votes: ["A", "B"] });
    const halted = new Date("2026-12-13T19:38:00.000Z");
    const first = await service().tick(halted);
    expect(first.failures).toEqual([]);
    expect(first.steps.halt_for_human).toBe(1);
    // The halt wake really went out, and under the `halted` key.
    expect(wakes.map((wake) => wake.idempotencyKey)).toEqual([
      voteCollectionWakeIdempotencyKey({
        step: "halted",
        convenerIssueId: scenario.convenerIssueId,
        cardInteractionId: scenario.cardInteractionId,
        agentId: scenario.cao,
      }),
    ]);

    const second = await service().tick(new Date(halted.getTime() + 5 * 60 * 1000));
    expect(second.failures).toEqual([]);
    expect(second.steps.escalate_wake_failure).toBeUndefined();
    expect(second.acted).toBe(0);
    // The halt notice on 发卡单 stands alone; 召集单 stays clean.
    expect(await commentsOn(scenario.convenerIssueId)).toHaveLength(0);
    expect(await commentsOn(scenario.cardIssueId)).toHaveLength(1);
    expect(wakes).toHaveLength(1);
    expect((await savedRecord(scenario.convenerIssueId)).wakeFailureEscalatedAt).toBeNull();
  });

  // The fix must not close the path COO constraint ③ asks for: on a split vote
  // the convener is the one who has to carry it to Kai.
  it.each(["failed", "cancelled"])("still escalates when the halt wake ended %s", async (status) => {
    const scenario = await seed({ votes: ["A", "B"] });
    const halted = new Date("2026-12-13T19:38:00.000Z");
    await service().tick(halted);
    await db.update(agentWakeupRequests).set({ status });

    const second = await service().tick(new Date(halted.getTime() + 5 * 60 * 1000));
    expect(second.steps.escalate_wake_failure).toBe(1);
    const convenerComments = await commentsOn(scenario.convenerIssueId);
    expect(convenerComments).toHaveLength(1);
    expect(convenerComments[0]!.body).toContain("唤醒召集人这一步没成");
    expect((await savedRecord(scenario.convenerIssueId)).wakeFailureEscalatedAt).not.toBeNull();
  });

  // And a halt whose wake was never requested at all still escalates.
  it("still escalates a halted convening nobody was woken for", async () => {
    const scenario = await seed({
      votes: ["A", "B"],
      recordOverrides: { haltedForHumanAt: new Date("2026-12-13T19:38:00.000Z").toISOString() },
    });
    const result = await service().tick(new Date("2026-12-13T19:43:00.000Z"));
    expect(result.steps.escalate_wake_failure).toBe(1);
    expect((await commentsOn(scenario.convenerIssueId))[0]!.body).toContain("从未建立");
  });

  // PEN-2148, from the PEN-2079 r2 review: one convening can hold a row under
  // *both* convener wake keys. A voter corrects their 票 after the summary went
  // out (the last marker wins), the convening splits, and `halt_for_human`
  // files a second wake — so `collected` and `halted` are both on file and only
  // `readConvenerWake`'s `desc(requestedAt)` decides which one answers "was the
  // convener told?". Reversing that order left all three suites green, while
  // production would either repeat the PEN-2079 B false alarm (stale
  // `collected` = failed) or swallow the real lost wake COO constraint ③ asks
  // for (stale `collected` = completed). Both directions are pinned here.
  it.each([
    { newest: "live", collectedStatus: "failed", haltedStatus: "completed", escalations: 0 },
    { newest: "lost", collectedStatus: "completed", haltedStatus: "failed", escalations: 1 },
  ])(
    "lets the newest of the two wake keys speak, not the older one (newest wake $newest)",
    async ({ collectedStatus, haltedStatus, escalations }) => {
      const scenario = await seed();
      const ownKey = (step: "collected" | "halted") =>
        voteCollectionWakeIdempotencyKey({
          step,
          convenerIssueId: scenario.convenerIssueId,
          cardInteractionId: scenario.cardInteractionId,
          agentId: scenario.cao,
        });

      // Votes agree, so the summary goes out and files the `collected` wake.
      const collectedAt = new Date("2026-12-13T19:38:00.000Z");
      const first = await service().tick(collectedAt);
      expect(first.failures).toEqual([]);
      expect(first.steps.post_summary).toBe(1);
      await db
        .update(agentWakeupRequests)
        .set({ status: collectedStatus, requestedAt: collectedAt })
        .where(eq(agentWakeupRequests.idempotencyKey, ownKey("collected")));

      // The CEO then corrects their vote on their own 票单. The last marker in
      // the voter's own words wins, so the two votes now disagree.
      await db.insert(issueComments).values({
        companyId: scenario.companyId,
        issueId: scenario.voteIssueIds[0],
        authorType: "agent",
        authorAgentId: scenario.ceo,
        body: "票：B\n理由：更正前一票。",
      });

      const haltedAt = new Date(collectedAt.getTime() + 6 * 60 * 1000);
      const second = await service().tick(haltedAt);
      expect(second.failures).toEqual([]);
      expect(second.steps.halt_for_human).toBe(1);
      await db
        .update(agentWakeupRequests)
        .set({ status: haltedStatus, requestedAt: haltedAt })
        .where(eq(agentWakeupRequests.idempotencyKey, ownKey("halted")));

      // Both keys now hold exactly one row for this convening, six minutes
      // apart — the state the ordering has to resolve.
      const ownRows = (
        await db
          .select({
            idempotencyKey: agentWakeupRequests.idempotencyKey,
            status: agentWakeupRequests.status,
            requestedAt: agentWakeupRequests.requestedAt,
          })
          .from(agentWakeupRequests)
      )
        .filter((row) => row.idempotencyKey === ownKey("collected") || row.idempotencyKey === ownKey("halted"))
        .sort((a, b) => b.requestedAt.getTime() - a.requestedAt.getTime());
      expect(ownRows.map((row) => [row.idempotencyKey, row.status])).toEqual([
        [ownKey("halted"), haltedStatus],
        [ownKey("collected"), collectedStatus],
      ]);

      // The newest row — `halted` — is the only one that may answer.
      const third = await service().tick(new Date(haltedAt.getTime() + 5 * 60 * 1000));
      expect(third.failures).toEqual([]);
      expect(third.steps.escalate_wake_failure ?? 0).toBe(escalations);
      const convenerComments = await commentsOn(scenario.convenerIssueId);
      expect(convenerComments).toHaveLength(escalations);
      if (escalations === 1) {
        // And it reports the newest row's status, not the older one's.
        expect(convenerComments[0]!.body).toContain(`唤醒状态：\`${haltedStatus}\``);
        expect(convenerComments[0]!.body).not.toContain(collectedStatus);
      }
      expect((await savedRecord(scenario.convenerIssueId)).wakeFailureEscalatedAt === null).toBe(
        escalations === 0,
      );
    },
  );

  // PEN-2079 A: on PEN-1901 and PEN-2061 the convener had already created the
  // edges, so `link_blockers` never ran and `blockersLinkedAt` stayed null for
  // the whole convening — leaving no way to tell "the platform checked the
  // graph" from "the platform never looked". That is what blocked PEN-1900.
  it.each([
    { linkBlockers: true, blockersLinkedBy: "observed", step: "confirm_blockers" },
    { linkBlockers: false, blockersLinkedBy: "backstop", step: "link_blockers" },
  ])("stamps the blocker check as $blockersLinkedBy when the edges were already there: $linkBlockers", async ({
    linkBlockers,
    blockersLinkedBy,
    step,
  }) => {
    const scenario = await seed({ linkBlockers, voteStatuses: ["done", "in_progress"], votes: ["A", null] });
    const now = new Date("2026-12-12T00:00:00.000Z");
    const result = await service().tick(now);

    expect(result.failures).toEqual([]);
    expect(result.steps[step]).toBe(1);
    const saved = await savedRecord(scenario.convenerIssueId);
    expect(saved.blockersLinkedAt).toBe(now.toISOString());
    expect(saved.blockersLinkedBy).toBe(blockersLinkedBy);
    // Either way the declared graph is on 召集单 and only there.
    const edges = await db.select().from(issueRelations);
    expect(edges).toHaveLength(2);
    expect(edges.every((edge) => edge.relatedIssueId === scenario.convenerIssueId)).toBe(true);
    // The stamp is a record write: no notice, no wake, and not repeated.
    if (step === "confirm_blockers") {
      expect(await commentsOn(scenario.convenerIssueId)).toHaveLength(0);
      expect(await commentsOn(scenario.cardIssueId)).toHaveLength(0);
      expect(wakes).toHaveLength(0);
    }
    expect((await service().tick(new Date(now.getTime() + 60_000))).acted).toBe(0);
  });

  it("escalates a card nobody clicked after the deadline", async () => {
    const summaryPostedAt = new Date("2026-12-12T00:00:00.000Z");
    const scenario = await seed({
      recordOverrides: { summaryPostedAt: summaryPostedAt.toISOString() },
    });
    // The pass that posted the summary also woke the convener, so only the
    // unclicked path is outstanding here.
    await db.insert(agentWakeupRequests).values({
      companyId: scenario.companyId,
      agentId: scenario.cao,
      source: "automation",
      triggerDetail: "system",
      reason: "vote_collection_collected",
      status: "completed",
      idempotencyKey: voteCollectionWakeIdempotencyKey({
        step: "collected",
        convenerIssueId: scenario.convenerIssueId,
        cardInteractionId: scenario.cardInteractionId,
        agentId: scenario.cao,
      }),
    });
    const result = await service().tick(new Date(summaryPostedAt.getTime() + 31 * 60 * 1000));

    expect(result.steps.escalate_unclicked).toBe(1);
    const cardComments = await commentsOn(scenario.cardIssueId);
    expect(cardComments[0]!.body).toContain("31 分钟");
    expect(cardComments[0]!.body).toContain("这是**升级**");
    expect(cardComments[0]!.presentation?.tone).toBe("warning");
    expect(wakes.map((wake) => wake.agentId)).toEqual([scenario.cao, scenario.ceo]);
    expect((await savedRecord(scenario.convenerIssueId)).unclickedEscalatedAt).not.toBeNull();
  });

  it("escalates on 召集单 when the convener was never woken", async () => {
    const scenario = await seed({
      recordOverrides: { summaryPostedAt: new Date("2026-12-12T00:00:00.000Z").toISOString() },
    });
    const result = await service().tick(new Date("2026-12-12T00:05:00.000Z"));

    expect(result.steps.escalate_wake_failure).toBe(1);
    const convenerComments = await commentsOn(scenario.convenerIssueId);
    expect(convenerComments[0]!.body).toContain("唤醒召集人这一步没成");
    expect(convenerComments[0]!.body).toContain("从未建立");
    expect(await commentsOn(scenario.cardIssueId)).toHaveLength(0);
    expect((await savedRecord(scenario.convenerIssueId)).wakeFailureEscalatedAt).not.toBeNull();
  });

  it("counts its own earlier wake as the convener having been woken", async () => {
    const scenario = await seed();
    await service().tick();
    // The first tick summarized and queued the collected wake. A later tick
    // must not then claim the wake was lost.
    const second = await service().tick(new Date(Date.now() + 60 * 1000));
    expect(second.steps.escalate_wake_failure).toBeUndefined();
    expect(await commentsOn(scenario.convenerIssueId)).toHaveLength(0);
  });

  it("escalates an unreadable vote instead of guessing", async () => {
    const scenario = await seed({ votes: ["A", null] });
    // The second voter wrote nothing with a marker, but their task is done.
    const result = await service().tick();

    expect(result.steps.escalate_votes_unusable).toBe(1);
    const convenerComments = await commentsOn(scenario.convenerIssueId);
    expect(convenerComments[0]!.body).toContain("读不出结论");
    expect(await commentsOn(scenario.cardIssueId)).toHaveLength(0);
  });

  it("stops once the card has been clicked", async () => {
    const scenario = await seed({ cardStatus: "accepted" });
    const result = await service().tick();

    expect(result.acted).toBe(0);
    expect(result.steps.settled).toBe(1);
    expect(await commentsOn(scenario.cardIssueId)).toHaveLength(0);
    expect(wakes).toHaveLength(0);
  });

  it("reports an invalid record on 召集单 without taking the convening over", async () => {
    const scenario = await seed({ recordBody: "```json\n{\"schema\":\"wrong\"}\n```" });
    const result = await service().tick();

    expect(result.steps.record_rejected).toBe(1);
    const convenerComments = await commentsOn(scenario.convenerIssueId);
    expect(convenerComments[0]!.body).toContain("没有被平台接管");
    expect(convenerComments[0]!.presentation?.title).toBe("收票记录无效");
    expect(await commentsOn(scenario.cardIssueId)).toHaveLength(0);

    // And not again while the document is unchanged.
    const second = await service().tick();
    expect(second.steps.record_rejected).toBeUndefined();
    expect(await commentsOn(scenario.convenerIssueId)).toHaveLength(1);
  });

  it("ignores tasks that have no convening document", async () => {
    await seed();
    await db.delete(issueDocuments);
    expect(await loadVoteCollectionSnapshots(db)).toEqual([]);
  });
});
