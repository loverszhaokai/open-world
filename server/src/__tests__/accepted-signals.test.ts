import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activityLog, companies, createDb, issueComments, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  acceptedSignalsService,
  classifyAcceptedSignal,
  summarizeAcceptedSignals,
} from "../services/accepted-signals.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const t0 = new Date("2026-11-20T00:00:00.000Z");
const h = (hours: number) => new Date(t0.getTime() + hours * 3_600_000);

describe("classifyAcceptedSignal", () => {
  it("accepts a done issue with no creator follow-up once the 48h window passes", () => {
    const signal = classifyAcceptedSignal({
      statusEvents: [
        { status: "todo", at: h(0) },
        { status: "in_progress", at: h(1) },
        { status: "done", at: h(2) },
      ],
      creatorCommentTimes: [],
      now: h(51),
    });
    expect(signal).toMatchObject({
      accepted: true,
      zeroCommentAccepted: true,
      creatorCommentsBeforeDone: 0,
      doneCount: 1,
      reopenCount: 0,
      rejectReason: null,
    });
    expect(signal.decidesAt?.toISOString()).toBe(h(50).toISOString());
  });

  it("stays pending inside the window and counts pre-done comments", () => {
    const signal = classifyAcceptedSignal({
      statusEvents: [{ status: "done", at: h(2) }],
      creatorCommentTimes: [h(1)],
      now: h(10),
    });
    expect(signal.accepted).toBeNull();
    expect(signal.zeroCommentAccepted).toBeNull();
    expect(signal.creatorCommentsBeforeDone).toBe(1);
  });

  it("accepted with pre-done comments is not a zero-comment acceptance", () => {
    const signal = classifyAcceptedSignal({
      statusEvents: [{ status: "done", at: h(2) }],
      creatorCommentTimes: [h(0.5), h(1)],
      now: h(100),
    });
    expect(signal.accepted).toBe(true);
    expect(signal.zeroCommentAccepted).toBe(false);
  });

  it("rejects a reopen inside the window and counts done/todo flips", () => {
    const signal = classifyAcceptedSignal({
      statusEvents: [
        { status: "done", at: h(2) },
        { status: "todo", at: h(20) },
        { status: "in_progress", at: h(21) },
        { status: "done", at: h(30) },
      ],
      creatorCommentTimes: [],
      now: h(10),
    });
    expect(signal).toMatchObject({ accepted: false, rejectReason: "reopened", doneCount: 2, reopenCount: 1 });
  });

  it("rejects a creator comment after done, but not one after the window", () => {
    const within = classifyAcceptedSignal({
      statusEvents: [{ status: "done", at: h(2) }],
      creatorCommentTimes: [h(30)],
      now: h(30),
    });
    expect(within).toMatchObject({ accepted: false, rejectReason: "creator_comment", creatorCommentsAfterDone: 1 });

    const after = classifyAcceptedSignal({
      statusEvents: [{ status: "done", at: h(2) }, { status: "todo", at: h(80) }],
      creatorCommentTimes: [h(70)],
      now: h(90),
    });
    expect(after).toMatchObject({ accepted: true, creatorCommentsAfterDone: 0, reopenCount: 1 });
  });

  it("treats done → cancelled inside the window as rejected but not a reopen", () => {
    const signal = classifyAcceptedSignal({
      statusEvents: [{ status: "done", at: h(2) }, { status: "cancelled", at: h(3) }],
      creatorCommentTimes: [],
      now: h(100),
    });
    expect(signal).toMatchObject({ accepted: false, rejectReason: "cancelled", reopenCount: 0 });
  });

  it("ignores repeated identical status events", () => {
    const signal = classifyAcceptedSignal({
      statusEvents: [{ status: "done", at: h(2) }, { status: "done", at: h(3) }],
      creatorCommentTimes: [],
      now: h(100),
    });
    expect(signal.doneCount).toBe(1);
  });

  it("returns no decision for issues that never reached done", () => {
    const signal = classifyAcceptedSignal({
      statusEvents: [{ status: "todo", at: h(0) }],
      creatorCommentTimes: [h(1)],
      now: h(100),
    });
    expect(signal.firstDoneAt).toBeNull();
    expect(signal.accepted).toBeNull();
  });
});

describe("summarizeAcceptedSignals", () => {
  it("uses decided issues as the denominator", () => {
    const base = {
      issueId: "x",
      identifier: null,
      title: "t",
      status: "done",
      creatorUserId: "u",
      createdAt: "",
      firstDoneAt: "",
      decidesAt: "",
      creatorCommentsAfterDone: 0,
      doneCount: 1,
      rejectReason: null,
    };
    const summary = summarizeAcceptedSignals([
      { ...base, creatorCommentsBeforeDone: 0, reopenCount: 0, accepted: true, zeroCommentAccepted: true },
      { ...base, creatorCommentsBeforeDone: 2, reopenCount: 0, accepted: true, zeroCommentAccepted: false },
      { ...base, creatorCommentsBeforeDone: 1, reopenCount: 1, accepted: false, zeroCommentAccepted: false },
      { ...base, creatorCommentsBeforeDone: 0, reopenCount: 0, accepted: null, zeroCommentAccepted: null },
    ]);
    expect(summary).toMatchObject({
      total: 4,
      decided: 3,
      pending: 1,
      accepted: 2,
      zeroCommentAccepted: 1,
      acceptedRatePercent: 66.7,
      zeroCommentAcceptedRatePercent: 33.3,
      meanCreatorCommentsBeforeDone: 0.75,
      reopenedIssues: 1,
    });
  });

  it("returns null rates with no decided issues", () => {
    expect(summarizeAcceptedSignals([]).zeroCommentAcceptedRatePercent).toBeNull();
  });
});

describeEmbeddedPostgres("accepted signals report", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-accepted-signals-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("derives per-issue signals from status activity and creator comments", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const boardUser = "user-board";
    const accepted = randomUUID();
    const reopened = randomUUID();
    const agentCreated = randomUUID();
    await db.insert(issues).values([
      { id: accepted, companyId, title: "A", status: "done", priority: "medium", createdByUserId: boardUser, issueNumber: 1, identifier: "T-1" },
      { id: reopened, companyId, title: "B", status: "done", priority: "medium", createdByUserId: boardUser, issueNumber: 2, identifier: "T-2" },
      { id: agentCreated, companyId, title: "C", status: "done", priority: "medium", issueNumber: 3, identifier: "T-3" },
    ]);
    const status = (entityId: string, value: string, at: Date) => ({
      companyId,
      actorType: "user",
      actorId: boardUser,
      action: "issue.updated",
      entityType: "issue",
      entityId,
      details: { status: value },
      createdAt: at,
    });
    await db.insert(activityLog).values([
      status(accepted, "done", h(2)),
      status(reopened, "done", h(2)),
      status(reopened, "todo", h(5)),
      status(reopened, "done", h(8)),
      status(agentCreated, "done", h(2)),
    ]);
    await db.insert(issueComments).values([
      { companyId, issueId: reopened, authorUserId: boardUser, body: "fix the metric", createdAt: h(1) },
      { companyId, issueId: accepted, authorUserId: "someone-else", body: "fyi", createdAt: h(1) },
      { companyId, issueId: accepted, authorUserId: boardUser, body: "deleted", createdAt: h(1), deletedAt: h(1) },
    ]);

    const report = await acceptedSignalsService(db).report(companyId, { creatorUserId: boardUser, now: h(100) });
    expect(report.issues.map((row) => row.identifier).sort()).toEqual(["T-1", "T-2"]);
    const byId = Object.fromEntries(report.issues.map((row) => [row.identifier, row]));
    expect(byId["T-1"]).toMatchObject({ accepted: true, zeroCommentAccepted: true, creatorCommentsBeforeDone: 0 });
    expect(byId["T-2"]).toMatchObject({
      accepted: false,
      rejectReason: "reopened",
      creatorCommentsBeforeDone: 1,
      doneCount: 2,
      reopenCount: 1,
    });
    expect(report.summary).toMatchObject({ decided: 2, zeroCommentAccepted: 1, zeroCommentAcceptedRatePercent: 50 });

    const later = await acceptedSignalsService(db).report(companyId, { doneSince: h(3), now: h(100) });
    expect(later.issues).toHaveLength(0);
  });
});
