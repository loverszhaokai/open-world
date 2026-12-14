import { describe, expect, it } from "vitest";
import {
  DEFAULT_VOTE_COLLECTION_CLICK_DEADLINE_MS,
  VOTE_COLLECTION_DECISION_KINDS,
  VOTE_COLLECTION_RECORD_SCHEMA,
  convenerWakeFailed,
  decideVoteCollection,
  extractVoteConclusion,
  parseVoteCollectionRecord,
  serializeVoteCollectionRecord,
  type VoteCollectionObservation,
  type VoteCollectionRecord,
  type VoteObservation,
} from "./vote-collection.js";

const CARD_ISSUE = "11111111-1111-4111-8111-111111111111";
const CONVENER_ISSUE = "22222222-2222-4222-8222-222222222222";
const VOTE_A = "33333333-3333-4333-8333-333333333333";
const VOTE_B = "44444444-4444-4444-8444-444444444444";
const CARD_INTERACTION = "55555555-5555-4555-8555-555555555555";
const CONVENER_AGENT = "66666666-6666-4666-8666-666666666666";
const APPROVER_AGENT = "77777777-7777-4777-8777-777777777777";

/** A convening past the blocker step, so each test below is about its own step. */
const BLOCKERS_LINKED_AT = "2026-12-11T00:00:00.000Z";

function record(overrides: Partial<VoteCollectionRecord> = {}): VoteCollectionRecord {
  return {
    schema: VOTE_COLLECTION_RECORD_SCHEMA,
    cardIssueId: CARD_ISSUE,
    cardInteractionId: CARD_INTERACTION,
    convenerIssueId: CONVENER_ISSUE,
    convenerAgentId: CONVENER_AGENT,
    voteIssueIds: [VOTE_A, VOTE_B],
    approverAgentId: APPROVER_AGENT,
    escalationAgentIds: [CONVENER_AGENT, APPROVER_AGENT],
    blockersLinkedAt: BLOCKERS_LINKED_AT,
    blockersLinkedBy: "backstop",
    ...overrides,
  };
}

function vote(issueId: string, conclusion: string | null, overrides: Partial<VoteObservation> = {}): VoteObservation {
  return {
    issueId,
    exists: true,
    identifier: issueId === VOTE_A ? "PEN-1802" : "PEN-1803",
    status: "done",
    latestBody: conclusion === null ? null : `票：${conclusion}\n理由：对齐口径。`,
    ...overrides,
  };
}

function observe(overrides: Partial<VoteCollectionObservation> = {}): VoteCollectionObservation {
  return {
    record: record(),
    votes: [vote(VOTE_A, "A"), vote(VOTE_B, "A")],
    cardStatus: "pending",
    existingBlockerIssueIds: [VOTE_A, VOTE_B],
    convenerWake: { exists: true, status: "completed" },
    now: new Date("2026-12-12T00:00:00.000Z"),
    ...overrides,
  };
}

describe("decideVoteCollection", () => {
  it("records the 票单 → 召集单 blocker edges while a vote can still land", () => {
    const decision = decideVoteCollection(
      observe({
        existingBlockerIssueIds: [],
        votes: [vote(VOTE_A, "A"), vote(VOTE_B, null, { status: "in_progress" })],
      }),
    );
    expect(decision).toEqual({ kind: "link_blockers", blockerIssueIds: [VOTE_A, VOTE_B] });
  });

  it.each([{ existingBlockerIssueIds: [] }, { existingBlockerIssueIds: [VOTE_A] }])("links missing edges even when both votes finished before the first scan: $existingBlockerIssueIds", ({ existingBlockerIssueIds }) => {
    expect(decideVoteCollection(observe({ existingBlockerIssueIds }))).toEqual({
      kind: "link_blockers",
      blockerIssueIds: [VOTE_A, VOTE_B].filter((id) => !existingBlockerIssueIds.includes(id)),
    });
  });

  it.each(["accepted", "rejected", "withdrawn", "expired"])("leaves a %s card alone even when completed votes lack edges", (cardStatus) => {
    expect(decideVoteCollection(observe({ cardStatus, existingBlockerIssueIds: [] }))).toEqual({
      kind: "settled", reason: "card_not_pending", cardStatus,
    });
  });

  it("links only existing votes, without confusing cancelled with missing", () => {
    const missing = vote(VOTE_B, null, { exists: false, status: "cancelled" });
    expect(decideVoteCollection(observe({
      existingBlockerIssueIds: [], votes: [vote(VOTE_A, "A"), missing],
    }))).toEqual({ kind: "link_blockers", blockerIssueIds: [VOTE_A] });
    expect(decideVoteCollection(observe({
      existingBlockerIssueIds: [VOTE_A], votes: [vote(VOTE_A, "A"), missing],
    }))).toEqual({ kind: "escalate_votes_unusable", problems: [
      { issueId: VOTE_B, identifier: "PEN-1803", reason: "abandoned" },
    ] });
    expect(decideVoteCollection(observe({
      existingBlockerIssueIds: [],
      votes: [vote(VOTE_A, "A"), vote(VOTE_B, null, { status: "cancelled" })],
    }))).toEqual({ kind: "link_blockers", blockerIssueIds: [VOTE_A, VOTE_B] });
  });

  // PEN-2079 A: `blockersLinkedAt` has to mean "the dependency graph is in
  // place", not "I am the one who built it", or a convening whose edges were
  // created by the convener can never be accepted.
  describe("已有的边（PEN-2079 A）", () => {
    it("stamps the check when every declared edge already exists", () => {
      expect(decideVoteCollection(observe({
        record: record({ blockersLinkedAt: null, blockersLinkedBy: null }),
        votes: [vote(VOTE_A, "A"), vote(VOTE_B, null, { status: "in_progress" })],
      }))).toEqual({ kind: "confirm_blockers", blockerIssueIds: [VOTE_A, VOTE_B] });
    });

    it("stamps before collecting, so a fast convening still gets summarized", () => {
      expect(decideVoteCollection(observe({
        record: record({ blockersLinkedAt: null, blockersLinkedBy: null }),
      }))).toEqual({ kind: "confirm_blockers", blockerIssueIds: [VOTE_A, VOTE_B] });
      // With the stamp in place the same observation moves on.
      expect(decideVoteCollection(observe()).kind).toBe("post_summary");
    });

    it("confirms only the edges of vote tasks that still exist", () => {
      expect(decideVoteCollection(observe({
        record: record({ blockersLinkedAt: null, blockersLinkedBy: null }),
        existingBlockerIssueIds: [VOTE_A],
        votes: [vote(VOTE_A, "A"), vote(VOTE_B, null, { exists: false, status: "cancelled" })],
      }))).toEqual({ kind: "confirm_blockers", blockerIssueIds: [VOTE_A] });
    });

    // Nothing was checked, so nothing is stamped: the deleted-task path keeps
    // going straight to the unusable-vote escalation.
    it("stamps nothing when no declared vote task is left to check", () => {
      expect(decideVoteCollection(observe({
        record: record({ blockersLinkedAt: null, blockersLinkedBy: null }),
        existingBlockerIssueIds: [],
        votes: [
          vote(VOTE_A, null, { exists: false, status: "cancelled" }),
          vote(VOTE_B, null, { exists: false, status: "cancelled" }),
        ],
      }))).toEqual({ kind: "escalate_votes_unusable", problems: [
        { issueId: VOTE_A, identifier: "PEN-1802", reason: "abandoned" },
        { issueId: VOTE_B, identifier: "PEN-1803", reason: "abandoned" },
      ] });
    });

    it("prefers creating a missing edge over confirming the rest", () => {
      expect(decideVoteCollection(observe({
        record: record({ blockersLinkedAt: null, blockersLinkedBy: null }),
        existingBlockerIssueIds: [VOTE_A],
      }))).toEqual({ kind: "link_blockers", blockerIssueIds: [VOTE_B] });
    });

    it("confirms once and then stays out of the way", () => {
      expect(decideVoteCollection(observe({
        record: record({ blockersLinkedAt: BLOCKERS_LINKED_AT, blockersLinkedBy: "observed" }),
        votes: [vote(VOTE_A, "A"), vote(VOTE_B, null, { status: "in_progress" })],
      }))).toEqual({ kind: "wait", reason: "votes_outstanding" });
    });

    // An edge deleted after the stamp is still repaired: the stamp records that
    // the graph was checked, it does not stop checking it.
    it("still repairs an edge that disappeared after the stamp", () => {
      expect(decideVoteCollection(observe({ existingBlockerIssueIds: [VOTE_A] }))).toEqual({
        kind: "link_blockers",
        blockerIssueIds: [VOTE_B],
      });
    });
  });

  it("waits on the blocker graph while a vote is outstanding", () => {
    const decision = decideVoteCollection(
      observe({ votes: [vote(VOTE_A, "A"), vote(VOTE_B, null, { status: "in_progress" })] }),
    );
    expect(decision).toEqual({ kind: "wait", reason: "votes_outstanding" });
  });

  it("summarizes agreeing votes back onto the card's task without resolving the card", () => {
    const decision = decideVoteCollection(observe());
    expect(decision.kind).toBe("post_summary");
    if (decision.kind !== "post_summary") throw new Error("expected post_summary");
    expect(decision.conclusion).toBe("A");
    expect(decision.conclusions.map((entry) => entry.identifier)).toEqual(["PEN-1802", "PEN-1803"]);
    expect(decision.conclusions[0]!.rationale).toEqual(["理由：对齐口径。"]);
  });

  it("treats differently written but equivalent conclusions as agreement", () => {
    const decision = decideVoteCollection(
      observe({
        votes: [
          vote(VOTE_A, "A"),
          { ...vote(VOTE_B, null), latestBody: "vote: a.\n同意。" },
        ],
      }),
    );
    expect(decision.kind).toBe("post_summary");
  });

  // PEN-1856 hard constraint: two matching votes are never a release, so no
  // decision may resolve the card. Freezing the kind list keeps a later change
  // from quietly adding one.
  it("exposes no decision that can resolve the card", () => {
    expect([...VOTE_COLLECTION_DECISION_KINDS]).toEqual([
      "link_blockers",
      "confirm_blockers",
      "wait",
      "escalate_votes_unusable",
      "halt_for_human",
      "post_summary",
      "escalate_wake_failure",
      "escalate_unclicked",
      "settled",
    ]);
    for (const kind of VOTE_COLLECTION_DECISION_KINDS) {
      expect(kind).not.toMatch(/resolve|accept|answer|approve|click_card|release/);
    }
  });

  describe("票不一致", () => {
    it("halts once and leaves the decision to the human", () => {
      const decision = decideVoteCollection(
        observe({ votes: [vote(VOTE_A, "A"), vote(VOTE_B, "B")] }),
      );
      expect(decision.kind).toBe("halt_for_human");
      if (decision.kind !== "halt_for_human") throw new Error("expected halt_for_human");
      expect(decision.conclusions.map((entry) => entry.conclusion)).toEqual(["A", "B"]);
    });

    it("never escalates a halted convening for a click, however long the card sits", () => {
      const decision = decideVoteCollection(
        observe({
          record: record({
            haltedForHumanAt: "2026-12-11T00:00:00.000Z",
            summaryPostedAt: "2026-12-11T00:00:00.000Z",
          }),
          votes: [vote(VOTE_A, "A"), vote(VOTE_B, "B")],
          now: new Date("2026-12-12T00:00:00.000Z"),
        }),
      );
      expect(decision).toEqual({
        kind: "settled",
        reason: "halted_for_human",
        cardStatus: "pending",
      });
    });

    it("still reports a lost convener wake on a split vote", () => {
      const decision = decideVoteCollection(
        observe({
          record: record({ haltedForHumanAt: "2026-12-11T00:00:00.000Z" }),
          votes: [vote(VOTE_A, "A"), vote(VOTE_B, "B")],
          convenerWake: { exists: false, status: null },
        }),
      );
      expect(decision).toEqual({ kind: "escalate_wake_failure", wakeStatus: null });
    });

    // PEN-2079 B regression 1. The halt branch wakes the convener under the
    // `halted` key; once the observation reads that key, a halted convening
    // whose wake went out must settle quietly instead of telling CAO and CEO
    // that collection has no owner.
    it.each(["queued", "deferred_issue_execution", "claimed", "completed", "coalesced"])(
      "settles a halted convening whose wake is %s, without reporting a lost wake",
      (status) => {
        expect(decideVoteCollection(observe({
          record: record({ haltedForHumanAt: "2026-12-11T00:00:00.000Z" }),
          votes: [vote(VOTE_A, "A"), vote(VOTE_B, "B")],
          convenerWake: { exists: true, status },
        }))).toEqual({ kind: "settled", reason: "halted_for_human", cardStatus: "pending" });
      },
    );

    // PEN-2079 B regression 2. The fix must not close this path: on a split
    // vote the convener is the one who has to carry it to the human.
    it.each([
      { exists: true, status: "failed" },
      { exists: true, status: "cancelled" },
      { exists: false, status: null },
    ])("still escalates a halted convening whose wake is $status", (convenerWake) => {
      expect(decideVoteCollection(observe({
        record: record({ haltedForHumanAt: "2026-12-11T00:00:00.000Z" }),
        votes: [vote(VOTE_A, "A"), vote(VOTE_B, "B")],
        convenerWake,
      }))).toEqual({ kind: "escalate_wake_failure", wakeStatus: convenerWake.status });
    });
  });

  describe("唤醒失败", () => {
    it("escalates when the votes landed but no convener wake was ever requested", () => {
      const decision = decideVoteCollection(
        observe({
          record: record({ summaryPostedAt: "2026-12-12T00:00:00.000Z" }),
          convenerWake: { exists: false, status: null },
        }),
      );
      expect(decision).toEqual({ kind: "escalate_wake_failure", wakeStatus: null });
    });

    it("escalates when the convener wake failed", () => {
      const decision = decideVoteCollection(
        observe({
          record: record({ summaryPostedAt: "2026-12-12T00:00:00.000Z" }),
          convenerWake: { exists: true, status: "failed" },
        }),
      );
      expect(decision).toEqual({ kind: "escalate_wake_failure", wakeStatus: "failed" });
    });

    it("escalates a lost wake only once", () => {
      const decision = decideVoteCollection(
        observe({
          record: record({
            summaryPostedAt: "2026-12-12T00:00:00.000Z",
            wakeFailureEscalatedAt: "2026-12-12T00:00:01.000Z",
          }),
          convenerWake: { exists: true, status: "failed" },
        }),
      );
      expect(decision).toEqual({ kind: "wait", reason: "click_deadline_pending" });
    });

    it("counts an in-flight wake as delivered", () => {
      expect(convenerWakeFailed({ exists: true, status: "queued" })).toBe(false);
      expect(convenerWakeFailed({ exists: true, status: "claimed" })).toBe(false);
      expect(convenerWakeFailed({ exists: true, status: "completed" })).toBe(false);
      expect(convenerWakeFailed({ exists: true, status: "coalesced" })).toBe(false);
      expect(convenerWakeFailed({ exists: true, status: "cancelled" })).toBe(true);
      expect(convenerWakeFailed({ exists: false, status: null })).toBe(true);
    });

    it("waits after a coalesced wake but still escalates an unclicked card at the deadline", () => {
      const summaryPostedAt = "2026-12-12T00:00:00.000Z";
      const observation = observe({
        record: record({ summaryPostedAt }),
        convenerWake: { exists: true, status: "coalesced" },
        now: new Date(Date.parse(summaryPostedAt) + DEFAULT_VOTE_COLLECTION_CLICK_DEADLINE_MS - 1),
      });
      expect(decideVoteCollection(observation)).toEqual({ kind: "wait", reason: "click_deadline_pending" });
      expect(decideVoteCollection({
        ...observation,
        now: new Date(Date.parse(summaryPostedAt) + DEFAULT_VOTE_COLLECTION_CLICK_DEADLINE_MS),
      })).toEqual({ kind: "escalate_unclicked", waitedMs: DEFAULT_VOTE_COLLECTION_CLICK_DEADLINE_MS });
    });

    // The summary is the step that actually moves the convening along, so a
    // lost wake must not pre-empt it.
    it("posts the summary before reporting the lost wake", () => {
      const decision = decideVoteCollection(
        observe({ convenerWake: { exists: false, status: null } }),
      );
      expect(decision.kind).toBe("post_summary");
    });
  });

  describe("30 分钟未点卡", () => {
    const summaryPostedAt = "2026-12-12T00:00:00.000Z";

    it("holds until the deadline passes", () => {
      const decision = decideVoteCollection(
        observe({
          record: record({ summaryPostedAt }),
          now: new Date(Date.parse(summaryPostedAt) + DEFAULT_VOTE_COLLECTION_CLICK_DEADLINE_MS - 1),
        }),
      );
      expect(decision).toEqual({ kind: "wait", reason: "click_deadline_pending" });
    });

    it("escalates once the card has sat unclicked for 30 minutes", () => {
      const decision = decideVoteCollection(
        observe({
          record: record({ summaryPostedAt }),
          now: new Date(Date.parse(summaryPostedAt) + DEFAULT_VOTE_COLLECTION_CLICK_DEADLINE_MS),
        }),
      );
      expect(decision).toEqual({
        kind: "escalate_unclicked",
        waitedMs: DEFAULT_VOTE_COLLECTION_CLICK_DEADLINE_MS,
      });
    });

    it("escalates an unclicked card only once", () => {
      const decision = decideVoteCollection(
        observe({
          record: record({
            summaryPostedAt,
            unclickedEscalatedAt: "2026-12-12T00:30:00.000Z",
          }),
          now: new Date("2026-12-12T20:00:00.000Z"),
        }),
      );
      expect(decision).toEqual({ kind: "wait", reason: "click_deadline_pending" });
    });

    it("honours a configured deadline", () => {
      const decision = decideVoteCollection(
        observe({
          record: record({ summaryPostedAt, clickDeadlineMs: 60_000 }),
          now: new Date(Date.parse(summaryPostedAt) + 60_000),
        }),
      );
      expect(decision.kind).toBe("escalate_unclicked");
    });

    it("stops as soon as the card leaves pending", () => {
      const decision = decideVoteCollection(
        observe({
          record: record({ summaryPostedAt }),
          cardStatus: "accepted",
          now: new Date("2026-12-13T00:00:00.000Z"),
        }),
      );
      expect(decision).toEqual({
        kind: "settled",
        reason: "card_not_pending",
        cardStatus: "accepted",
      });
    });
  });

  describe("unusable votes", () => {
    it("escalates rather than guessing when a conclusion cannot be read", () => {
      const decision = decideVoteCollection(
        observe({
          votes: [
            vote(VOTE_A, "A"),
            { ...vote(VOTE_B, null), latestBody: "我觉得 A 更好，但也看 B。" },
          ],
        }),
      );
      expect(decision).toEqual({
        kind: "escalate_votes_unusable",
        problems: [{ issueId: VOTE_B, identifier: "PEN-1803", reason: "conclusion_unreadable" }],
      });
    });

    it("escalates a cancelled vote task instead of waiting forever", () => {
      const decision = decideVoteCollection(
        observe({
          votes: [vote(VOTE_A, "A"), vote(VOTE_B, null, { status: "cancelled" })],
        }),
      );
      expect(decision).toEqual({
        kind: "escalate_votes_unusable",
        problems: [{ issueId: VOTE_B, identifier: "PEN-1803", reason: "abandoned" }],
      });
    });

    it("settles after reporting unusable votes once", () => {
      const decision = decideVoteCollection(
        observe({
          record: record({ votesUnusableEscalatedAt: "2026-12-12T00:00:00.000Z" }),
          votes: [vote(VOTE_A, "A"), vote(VOTE_B, null, { status: "cancelled" })],
        }),
      );
      expect(decision).toEqual({ kind: "settled", reason: "escalated", cardStatus: "pending" });
    });
  });
});

describe("extractVoteConclusion", () => {
  it("reads the documented markers", () => {
    for (const body of ["票：A", "票: A", "结论：A", "投票: A", "vote: A", "Conclusion: A"]) {
      expect(extractVoteConclusion(body)?.normalized, body).toBe("a");
    }
  });

  it("reads a marker inside formatted prose", () => {
    const parsed = extractVoteConclusion("## 我的判断\n\n> **票：B**\n\n理由：成本更低。");
    expect(parsed?.conclusion).toBe("B");
    expect(parsed?.rationale).toEqual(["理由：成本更低。"]);
  });

  it("lets a later marker supersede an earlier one", () => {
    expect(extractVoteConclusion("票：A\n\n更正\n\n票：C")?.conclusion).toBe("C");
  });

  it("keeps at most three rationale lines", () => {
    const parsed = extractVoteConclusion("票：A\n一\n二\n三\n四");
    expect(parsed?.rationale).toEqual(["一", "二", "三"]);
  });

  it("returns null when there is no marker", () => {
    expect(extractVoteConclusion("我同意 A")).toBeNull();
    expect(extractVoteConclusion("票：")).toBeNull();
    expect(extractVoteConclusion(null)).toBeNull();
    expect(extractVoteConclusion("")).toBeNull();
  });

  it("ignores an over-long marker value", () => {
    expect(extractVoteConclusion(`票：${"A".repeat(121)}`)).toBeNull();
  });
});

describe("vote-collection record", () => {
  it("round-trips through the document body", () => {
    const original = record({ summaryPostedAt: "2026-12-12T00:00:00.000Z" });
    const parsed = parseVoteCollectionRecord(serializeVoteCollectionRecord(original));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("expected a parsed record");
    expect(parsed.record.summaryPostedAt).toBe("2026-12-12T00:00:00.000Z");
    expect(parsed.record.voteIssueIds).toEqual([VOTE_A, VOTE_B]);
  });

  it.each(["backstop", "observed"] as const)("round-trips blockersLinkedBy: %s", (blockersLinkedBy) => {
    const parsed = parseVoteCollectionRecord(
      serializeVoteCollectionRecord(record({ blockersLinkedBy })),
    );
    if (!parsed.ok) throw new Error("expected a parsed record");
    expect(parsed.record.blockersLinkedBy).toBe(blockersLinkedBy);
  });

  it("rejects a blocker source it did not stamp itself", () => {
    expect(parseVoteCollectionRecord(
      JSON.stringify({ ...record(), blockersLinkedBy: "convener" }),
    ).ok).toBe(false);
  });

  it("reads a record written before the blocker source existed", () => {
    const { blockersLinkedBy: _omitted, ...legacy } = record();
    const parsed = parseVoteCollectionRecord(JSON.stringify(legacy));
    if (!parsed.ok) throw new Error("expected a parsed record");
    expect(parsed.record.blockersLinkedBy ?? null).toBeNull();
  });

  it("accepts a bare JSON body", () => {
    const parsed = parseVoteCollectionRecord(JSON.stringify(record()));
    expect(parsed.ok).toBe(true);
  });

  it("reports why a record was rejected", () => {
    const parsed = parseVoteCollectionRecord(
      JSON.stringify({ ...record(), voteIssueIds: [VOTE_A] }),
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected a rejected record");
    expect(parsed.errors.join(" ")).toContain("voteIssueIds");
  });

  // COO constraint ①: the blocker edges must never reach 发卡单.
  it("rejects a record that would hang blockers on the card's own task", () => {
    const parsed = parseVoteCollectionRecord(
      JSON.stringify(record({ convenerIssueId: CARD_ISSUE })),
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected a rejected record");
    expect(parsed.errors.join(" ")).toContain("blockers never hang");
  });

  it("rejects a vote task that is also the card's task", () => {
    const parsed = parseVoteCollectionRecord(
      JSON.stringify(record({ voteIssueIds: [VOTE_A, CARD_ISSUE] })),
    );
    expect(parsed.ok).toBe(false);
  });

  it("rejects a repeated vote task", () => {
    const parsed = parseVoteCollectionRecord(
      JSON.stringify(record({ voteIssueIds: [VOTE_A, VOTE_A] })),
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) throw new Error("expected a rejected record");
    expect(parsed.errors.join(" ")).toContain("repeat");
  });

  it("reports an empty document", () => {
    const parsed = parseVoteCollectionRecord("   ");
    expect(parsed.ok).toBe(false);
  });
});
