import { describe, expect, it } from "vitest";
import {
  VOTE_COLLECTION_WAKE_REASONS,
  applyVoteCollectionPass,
  type VoteCollectionEffects,
  type VoteCollectionSnapshot,
} from "./vote-collection-backstop.js";
import {
  DEFAULT_VOTE_COLLECTION_CLICK_DEADLINE_MS,
  VOTE_COLLECTION_DOCUMENT_KEY,
  VOTE_COLLECTION_RECORD_SCHEMA,
  parseVoteCollectionRecord,
  type VoteCollectionRecord,
  type VoteObservation,
} from "./vote-collection.js";

const COMPANY = "00000000-0000-4000-8000-00000000c0c0";
const CARD_ISSUE = "11111111-1111-4111-8111-111111111111";
const CONVENER_ISSUE = "22222222-2222-4222-8222-222222222222";
const VOTE_A = "33333333-3333-4333-8333-333333333333";
const VOTE_B = "44444444-4444-4444-8444-444444444444";
const CARD_INTERACTION = "55555555-5555-4555-8555-555555555555";
const CAO = "66666666-6666-4666-8666-666666666666";
const CEO = "77777777-7777-4777-8777-777777777777";
const COO = "88888888-8888-4888-8888-888888888888";

const convener = { id: CAO, name: "CAO" };
const approver = { id: CEO, name: "CEO" };
const cooAgent = { id: COO, name: "COO" };

type Recorder = {
  effects: VoteCollectionEffects;
  comments: { issueId: string; body: string; title: string | null | undefined }[];
  wakes: { agentId: string; reason: string }[];
  blockerLinks: { convenerIssueId: string; blockerIssueIds: string[] }[];
  saved: { body: string }[];
};

function recorder(overrides: Partial<VoteCollectionEffects> = {}): Recorder {
  const comments: Recorder["comments"] = [];
  const wakes: Recorder["wakes"] = [];
  const blockerLinks: Recorder["blockerLinks"] = [];
  const saved: Recorder["saved"] = [];
  let nextCommentId = 0;
  const effects: VoteCollectionEffects = {
    linkBlockers: async (input) => {
      blockerLinks.push({ convenerIssueId: input.convenerIssueId, blockerIssueIds: input.blockerIssueIds });
    },
    postComment: async (input) => {
      comments.push({ issueId: input.issueId, body: input.body, title: input.presentation.title });
      nextCommentId += 1;
      return { id: `aaaaaaaa-0000-4000-8000-00000000000${nextCommentId}` };
    },
    saveRecord: async (input) => {
      saved.push({ body: input.body });
    },
    wakeAgent: async (input) => {
      wakes.push({ agentId: input.agentId, reason: input.reason });
    },
    ...overrides,
  };
  return { effects, comments, wakes, blockerLinks, saved };
}

function record(overrides: Partial<VoteCollectionRecord> = {}): VoteCollectionRecord {
  return {
    schema: VOTE_COLLECTION_RECORD_SCHEMA,
    cardIssueId: CARD_ISSUE,
    cardInteractionId: CARD_INTERACTION,
    convenerIssueId: CONVENER_ISSUE,
    convenerAgentId: CAO,
    voteIssueIds: [VOTE_A, VOTE_B],
    approverAgentId: CEO,
    escalationAgentIds: [CAO, CEO],
    ...overrides,
  };
}

function vote(issueId: string, conclusion: string | null, overrides: Partial<VoteObservation> = {}): VoteObservation {
  return {
    issueId,
    exists: true,
    identifier: issueId === VOTE_A ? "PEN-1802" : "PEN-1803",
    status: "done",
    latestBody: conclusion === null ? null : `票：${conclusion}\n理由：口径一致。`,
    ...overrides,
  };
}

function snapshot(overrides: Partial<VoteCollectionSnapshot> = {}): VoteCollectionSnapshot {
  return {
    companyId: COMPANY,
    convenerIssue: { id: CONVENER_ISSUE, identifier: "PEN-1800", title: "超时召集" },
    record: record(),
    recordErrors: [],
    documentUpdatedAt: new Date("2026-12-11T00:00:00.000Z"),
    lastRecordRejectionNoticeAt: null,
    cardIssue: { id: CARD_ISSUE, identifier: "PEN-694", title: "着落率分母口径" },
    cardStatus: "pending",
    votes: [vote(VOTE_A, "A"), vote(VOTE_B, "A")],
    existingBlockerIssueIds: [VOTE_A, VOTE_B],
    convenerWake: { exists: true, status: "completed" },
    convener,
    approver,
    escalationAgents: [convener, approver],
    voterByVoteIssueId: new Map([
      [VOTE_A, approver],
      [VOTE_B, cooAgent],
    ]),
    ...overrides,
  };
}

const NOW = new Date("2026-12-12T00:00:00.000Z");

describe("applyVoteCollectionPass", () => {
  it("links the 票单 → 召集单 blockers and never hangs them on 发卡单", async () => {
    const rec = recorder();
    await applyVoteCollectionPass(
      snapshot({
        existingBlockerIssueIds: [],
        votes: [vote(VOTE_A, "A"), vote(VOTE_B, null, { status: "in_progress" })],
      }),
      rec.effects,
      NOW,
    );
    expect(rec.blockerLinks).toEqual([
      { convenerIssueId: CONVENER_ISSUE, blockerIssueIds: [VOTE_A, VOTE_B] },
    ]);
    expect(rec.blockerLinks.flatMap((link) => link.blockerIssueIds)).not.toContain(CARD_ISSUE);
    expect(rec.blockerLinks.map((link) => link.convenerIssueId)).not.toContain(CARD_ISSUE);
  });

  it("links fast votes before summarizing in the same pass and stays quiet on replay", async () => {
    const rec = recorder();
    const result = await applyVoteCollectionPass(snapshot({
      existingBlockerIssueIds: [],
      convenerWake: { exists: false, status: null },
    }), rec.effects, NOW);
    expect(result.steps.map((step) => step.kind)).toEqual(["link_blockers", "post_summary", "wait"]);
    expect(rec.blockerLinks).toEqual([
      { convenerIssueId: CONVENER_ISSUE, blockerIssueIds: [VOTE_A, VOTE_B] },
    ]);
    const persisted = parseVoteCollectionRecord(rec.saved.at(-1)!.body);
    if (!persisted.ok) throw new Error("expected a saved record");
    expect(persisted.record.blockersLinkedAt).toBe(NOW.toISOString());
    await applyVoteCollectionPass(snapshot({ record: persisted.record,
      convenerWake: { exists: true, status: "coalesced" },
    }), rec.effects, new Date(NOW.getTime() + 60_000));
    expect(rec.blockerLinks).toHaveLength(1);
    expect(rec.comments).toHaveLength(1);
    expect(rec.wakes).toHaveLength(2);
  });

  it("links the surviving vote and escalates a deleted vote in the same pass, once", async () => {
    const rec = recorder();
    const votes = [vote(VOTE_A, "A"), vote(VOTE_B, null, { exists: false, status: "cancelled" })];
    const result = await applyVoteCollectionPass(snapshot({ votes, existingBlockerIssueIds: [] }), rec.effects, NOW);
    expect(result.steps.map((step) => step.kind)).toEqual(["link_blockers", "escalate_votes_unusable", "settled"]);
    expect(rec.blockerLinks).toEqual([{ convenerIssueId: CONVENER_ISSUE, blockerIssueIds: [VOTE_A] }]);
    const persisted = parseVoteCollectionRecord(rec.saved.at(-1)!.body);
    if (!persisted.ok) throw new Error("expected a saved record");
    await applyVoteCollectionPass(snapshot({ votes, record: persisted.record,
      existingBlockerIssueIds: [VOTE_A],
    }), rec.effects, NOW);
    expect(rec.comments).toHaveLength(1);
    expect(rec.comments[0]!.issueId).toBe(CONVENER_ISSUE);
    expect(rec.wakes).toEqual([{ agentId: CAO, reason: VOTE_COLLECTION_WAKE_REASONS.unusable }]);
    expect(rec.blockerLinks).toHaveLength(1);
  });

  it("summarizes agreeing votes onto 发卡单 and wakes the convener and approver", async () => {
    const rec = recorder();
    const result = await applyVoteCollectionPass(snapshot(), rec.effects, NOW);

    expect(result.steps.map((step) => step.kind)).toEqual(["post_summary", "wait"]);
    expect(rec.comments).toHaveLength(1);
    // Back onto the card's task, where the card is.
    expect(rec.comments[0]!.issueId).toBe(CARD_ISSUE);
    expect(rec.comments[0]!.body).toContain("两票已收齐");
    expect(rec.comments[0]!.body).toContain("可以去点卡");
    expect(rec.comments[0]!.body).toContain(`agent://${CEO}`);
    expect(rec.comments[0]!.body).toContain("没有、也不会动这张卡");
    // A mention does not wake anyone, so both owners get a real wake.
    expect(rec.wakes).toEqual([
      { agentId: CAO, reason: VOTE_COLLECTION_WAKE_REASONS.collected },
      { agentId: CEO, reason: VOTE_COLLECTION_WAKE_REASONS.collected },
    ]);

    const persisted = parseVoteCollectionRecord(rec.saved.at(-1)!.body);
    expect(persisted.ok).toBe(true);
    if (!persisted.ok) throw new Error("expected a saved record");
    expect(persisted.record.summaryPostedAt).toBe(NOW.toISOString());
    expect(persisted.record.collectedAt).toBe(NOW.toISOString());
  });

  it("posts the summary once across repeated passes", async () => {
    const rec = recorder();
    const first = snapshot();
    await applyVoteCollectionPass(first, rec.effects, NOW);
    const persisted = parseVoteCollectionRecord(rec.saved.at(-1)!.body);
    if (!persisted.ok) throw new Error("expected a saved record");

    await applyVoteCollectionPass(snapshot({ record: persisted.record }), rec.effects, NOW);
    expect(rec.comments).toHaveLength(1);
  });

  describe("票不一致", () => {
    it("halts on 发卡单, wakes only the convener, and never asks for a click", async () => {
      const rec = recorder();
      const result = await applyVoteCollectionPass(
        snapshot({ votes: [vote(VOTE_A, "A"), vote(VOTE_B, "B")] }),
        rec.effects,
        NOW,
      );

      expect(result.steps.map((step) => step.kind)).toEqual(["halt_for_human", "settled"]);
      expect(rec.comments).toHaveLength(1);
      expect(rec.comments[0]!.issueId).toBe(CARD_ISSUE);
      expect(rec.comments[0]!.body).toContain("两票**不一致**");
      expect(rec.comments[0]!.body).toContain("留给 Kai 本人定");
      expect(rec.comments[0]!.body).not.toContain("可以去点卡");
      expect(rec.wakes).toEqual([{ agentId: CAO, reason: VOTE_COLLECTION_WAKE_REASONS.halted }]);
    });

    it("stays quiet afterwards even once the click deadline is long past", async () => {
      const rec = recorder();
      await applyVoteCollectionPass(
        snapshot({ votes: [vote(VOTE_A, "A"), vote(VOTE_B, "B")] }),
        rec.effects,
        NOW,
      );
      const persisted = parseVoteCollectionRecord(rec.saved.at(-1)!.body);
      if (!persisted.ok) throw new Error("expected a saved record");
      expect(persisted.record.haltedForHumanAt).toBe(NOW.toISOString());
      expect(persisted.record.summaryPostedAt).toBeNull();

      const later = await applyVoteCollectionPass(
        snapshot({ record: persisted.record, votes: [vote(VOTE_A, "A"), vote(VOTE_B, "B")] }),
        rec.effects,
        new Date("2026-12-13T00:00:00.000Z"),
      );
      expect(later.steps.map((step) => step.kind)).toEqual(["settled"]);
      expect(rec.comments).toHaveLength(1);
    });
  });

  describe("30 分钟未点卡", () => {
    const summaryPostedAt = "2026-12-12T00:00:00.000Z";

    it("escalates on 发卡单 to the convener and the approver", async () => {
      const rec = recorder();
      const result = await applyVoteCollectionPass(
        snapshot({ record: record({ summaryPostedAt }) }),
        rec.effects,
        new Date(Date.parse(summaryPostedAt) + DEFAULT_VOTE_COLLECTION_CLICK_DEADLINE_MS),
      );

      expect(result.steps.map((step) => step.kind)).toEqual(["escalate_unclicked", "wait"]);
      expect(rec.comments[0]!.issueId).toBe(CARD_ISSUE);
      expect(rec.comments[0]!.body).toContain("30 分钟");
      expect(rec.comments[0]!.body).toContain("这是**升级**");
      expect(rec.comments[0]!.body).toContain("不走任何对外通道");
      expect(rec.wakes).toEqual([
        { agentId: CAO, reason: VOTE_COLLECTION_WAKE_REASONS.unclicked },
        { agentId: CEO, reason: VOTE_COLLECTION_WAKE_REASONS.unclicked },
      ]);
    });

    it("escalates once, not on every pass", async () => {
      const rec = recorder();
      const late = new Date(Date.parse(summaryPostedAt) + 20 * 60 * 60 * 1000);
      await applyVoteCollectionPass(snapshot({ record: record({ summaryPostedAt }) }), rec.effects, late);
      const persisted = parseVoteCollectionRecord(rec.saved.at(-1)!.body);
      if (!persisted.ok) throw new Error("expected a saved record");

      await applyVoteCollectionPass(snapshot({ record: persisted.record }), rec.effects, late);
      expect(rec.comments).toHaveLength(1);
      expect(rec.wakes).toHaveLength(2);
    });

    it("stops as soon as the card is clicked", async () => {
      const rec = recorder();
      const result = await applyVoteCollectionPass(
        snapshot({ record: record({ summaryPostedAt }), cardStatus: "accepted" }),
        rec.effects,
        new Date("2026-12-13T00:00:00.000Z"),
      );
      expect(result.steps).toEqual([
        { kind: "settled", detail: "card_not_pending" },
      ]);
      expect(rec.comments).toHaveLength(0);
      expect(rec.wakes).toHaveLength(0);
    });
  });

  describe("唤醒失败", () => {
    it("escalates on 召集单 when the convener wake never happened", async () => {
      const rec = recorder();
      const result = await applyVoteCollectionPass(
        snapshot({
          record: record({ summaryPostedAt: "2026-12-12T00:00:00.000Z" }),
          convenerWake: { exists: false, status: null },
        }),
        rec.effects,
        NOW,
      );

      expect(result.steps.map((step) => step.kind)).toEqual(["escalate_wake_failure", "wait"]);
      // On the convener's task: collection is what lost its owner, not the card.
      expect(rec.comments[0]!.issueId).toBe(CONVENER_ISSUE);
      expect(rec.comments[0]!.body).toContain("唤醒召集人这一步没成");
      expect(rec.comments[0]!.body).toContain("从未建立");
      expect(rec.wakes.map((wake) => wake.agentId)).toEqual([CAO, CEO]);
      expect(rec.wakes.every((wake) => wake.reason === VOTE_COLLECTION_WAKE_REASONS.wakeFailure)).toBe(true);
    });

    // Summarizing wakes the convener itself, so an earlier dependency wake that
    // failed is no longer a stall and must not be reported as one.
    it("does not report a lost wake when its own wake to the convener goes out", async () => {
      const rec = recorder();
      const result = await applyVoteCollectionPass(
        snapshot({ convenerWake: { exists: true, status: "failed" } }),
        rec.effects,
        NOW,
      );
      expect(result.steps.map((step) => step.kind)).toEqual(["post_summary", "wait"]);
      expect(rec.comments.map((comment) => comment.issueId)).toEqual([CARD_ISSUE]);
    });

    it("summarizes and then escalates in the same pass when its own wake fails", async () => {
      const rec = recorder({
        wakeAgent: async (input) => {
          if (input.agentId === CAO) throw new Error("wake queue unavailable");
        },
      });
      const result = await applyVoteCollectionPass(
        snapshot({ convenerWake: { exists: false, status: null } }),
        rec.effects,
        NOW,
      );
      expect(result.steps.map((step) => step.kind)).toEqual([
        "post_summary",
        "escalate_wake_failure",
        "wait",
      ]);
      expect(rec.comments.map((comment) => comment.issueId)).toEqual([CARD_ISSUE, CONVENER_ISSUE]);
    });

    it("keys each wake to the convening and the step", async () => {
      const keys: string[] = [];
      const rec = recorder({
        wakeAgent: async (input) => {
          keys.push(input.idempotencyKey);
        },
      });
      await applyVoteCollectionPass(snapshot(), rec.effects, NOW);
      expect(keys).toEqual([
        `vote_collection:collected:${CONVENER_ISSUE}:${CARD_INTERACTION}:${CAO}`,
        `vote_collection:collected:${CONVENER_ISSUE}:${CARD_INTERACTION}:${CEO}`,
      ]);
    });

    // The escalation itself must survive a broken wake path, or the backstop
    // would fail exactly where it is needed.
    it("still posts and records the escalation when waking throws", async () => {
      const rec = recorder({
        wakeAgent: async () => {
          throw new Error("wake queue unavailable");
        },
      });
      const result = await applyVoteCollectionPass(
        snapshot({
          record: record({ summaryPostedAt: "2026-12-12T00:00:00.000Z" }),
          convenerWake: { exists: true, status: "cancelled" },
        }),
        rec.effects,
        NOW,
      );
      expect(result.steps.map((step) => step.kind)).toContain("escalate_wake_failure");
      expect(rec.comments).toHaveLength(1);
      expect(rec.saved).toHaveLength(1);
    });
  });

  describe("unusable votes", () => {
    it("asks the convener for a readable vote instead of guessing", async () => {
      const rec = recorder();
      const result = await applyVoteCollectionPass(
        snapshot({
          votes: [vote(VOTE_A, "A"), { ...vote(VOTE_B, null), latestBody: "我倾向 A，不过 B 也行。" }],
        }),
        rec.effects,
        NOW,
      );
      expect(result.steps.map((step) => step.kind)).toEqual(["escalate_votes_unusable", "settled"]);
      expect(rec.comments[0]!.issueId).toBe(CONVENER_ISSUE);
      expect(rec.comments[0]!.body).toContain("读不出结论");
      expect(rec.comments[0]!.body).toContain("票：<选项>");
      expect(rec.wakes).toEqual([{ agentId: CAO, reason: VOTE_COLLECTION_WAKE_REASONS.unusable }]);
    });
  });

  describe("invalid record", () => {
    it("reports why the record was rejected, on 召集单", async () => {
      const rec = recorder();
      const result = await applyVoteCollectionPass(
        snapshot({ record: null, recordErrors: ["voteIssueIds: must not repeat a task"] }),
        rec.effects,
        NOW,
      );
      expect(result.steps.map((step) => step.kind)).toEqual(["record_rejected"]);
      expect(rec.comments[0]!.issueId).toBe(CONVENER_ISSUE);
      expect(rec.comments[0]!.body).toContain(VOTE_COLLECTION_DOCUMENT_KEY);
      expect(rec.comments[0]!.body).toContain("没有被平台接管");
      expect(rec.saved).toHaveLength(0);
    });

    it("does not repeat the rejection until the document changes", async () => {
      const rec = recorder();
      const base = {
        record: null,
        recordErrors: ["(root): bad"],
        documentUpdatedAt: new Date("2026-12-11T00:00:00.000Z"),
      } satisfies Partial<VoteCollectionSnapshot>;

      await applyVoteCollectionPass(
        snapshot({ ...base, lastRecordRejectionNoticeAt: new Date("2026-12-11T00:00:01.000Z") }),
        rec.effects,
        NOW,
      );
      expect(rec.comments).toHaveLength(0);

      await applyVoteCollectionPass(
        snapshot({
          ...base,
          documentUpdatedAt: new Date("2026-12-11T02:00:00.000Z"),
          lastRecordRejectionNoticeAt: new Date("2026-12-11T00:00:01.000Z"),
        }),
        rec.effects,
        NOW,
      );
      expect(rec.comments).toHaveLength(1);
    });
  });

  it("never posts to any issue other than 发卡单 and 召集单", async () => {
    const rec = recorder();
    const cases: Partial<VoteCollectionSnapshot>[] = [
      {},
      { votes: [vote(VOTE_A, "A"), vote(VOTE_B, "B")] },
      { record: record({ summaryPostedAt: "2026-12-12T00:00:00.000Z" }), convenerWake: { exists: false, status: null } },
      { votes: [vote(VOTE_A, "A"), vote(VOTE_B, null, { status: "cancelled" })] },
    ];
    for (const override of cases) {
      await applyVoteCollectionPass(
        snapshot(override),
        rec.effects,
        new Date(Date.parse("2026-12-12T00:00:00.000Z") + DEFAULT_VOTE_COLLECTION_CLICK_DEADLINE_MS),
      );
    }
    expect(rec.comments.length).toBeGreaterThan(0);
    for (const comment of rec.comments) {
      expect([CARD_ISSUE, CONVENER_ISSUE]).toContain(comment.issueId);
    }
  });
});
