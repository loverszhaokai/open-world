import { describe, expect, it } from "vitest";
import { deriveIssueUserContext } from "../services/issues.ts";

function makeIssue(overrides?: Partial<{
  createdByAgentId: string | null;
  originKind: string | null;
  createdByUserId: string | null;
  assigneeUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}>) {
  return {
    createdByUserId: null,
    assigneeUserId: null,
    createdAt: new Date("2026-03-06T10:00:00.000Z"),
    updatedAt: new Date("2026-03-06T11:00:00.000Z"),
    ...overrides,
  };
}

describe("deriveIssueUserContext", () => {
  it("marks issue unread when external comments are newer than my latest comment", () => {
    const context = deriveIssueUserContext(
      makeIssue({ createdByUserId: "user-1" }),
      "user-1",
      {
        myLastCommentAt: new Date("2026-03-06T12:00:00.000Z"),
        myLastReadAt: null,
        lastExternalCommentAt: new Date("2026-03-06T13:00:00.000Z"),
      },
    );

    expect(context.myLastTouchAt?.toISOString()).toBe("2026-03-06T12:00:00.000Z");
    expect(context.lastExternalCommentAt?.toISOString()).toBe("2026-03-06T13:00:00.000Z");
    expect(context.isUnreadForMe).toBe(true);
  });

  it("marks issue read when my latest comment is newest", () => {
    const context = deriveIssueUserContext(
      makeIssue({ createdByUserId: "user-1" }),
      "user-1",
      {
        myLastCommentAt: new Date("2026-03-06T14:00:00.000Z"),
        myLastReadAt: null,
        lastExternalCommentAt: new Date("2026-03-06T13:00:00.000Z"),
      },
    );

    expect(context.isUnreadForMe).toBe(false);
  });

  it("uses issue creation time as fallback touch point for creator", () => {
    const context = deriveIssueUserContext(
      makeIssue({ createdByUserId: "user-1", createdAt: new Date("2026-03-06T09:00:00.000Z") }),
      "user-1",
      {
        myLastCommentAt: null,
        myLastReadAt: null,
        lastExternalCommentAt: new Date("2026-03-06T10:00:00.000Z"),
      },
    );

    expect(context.myLastTouchAt?.toISOString()).toBe("2026-03-06T09:00:00.000Z");
    expect(context.isUnreadForMe).toBe(true);
  });

  it("excludes automatic creator attribution from the personal touch time", () => {
    for (const originKind of ["chat_channel", "routine_execution"]) {
      const context = deriveIssueUserContext(
        makeIssue({ originKind, createdByUserId: "user-1" }),
        "user-1",
        { myLastCommentAt: null, myLastReadAt: null, lastExternalCommentAt: null },
      );
      expect(context.myLastTouchAt).toBeNull();
      expect(context.isUnreadForMe).toBe(false);
    }
  });

  it("does not treat being the assignee as a read: a hand-back comment stays unread", () => {
    // A comment bumps issues.updatedAt just after its own createdAt.
    const context = deriveIssueUserContext(
      makeIssue({ assigneeUserId: "user-1", updatedAt: new Date("2026-03-06T15:00:00.002Z") }),
      "user-1",
      {
        myLastCommentAt: null,
        myLastReadAt: new Date("2026-03-06T14:00:00.000Z"),
        lastExternalCommentAt: new Date("2026-03-06T15:00:00.000Z"),
      },
    );

    expect(context.myLastTouchAt?.toISOString()).toBe("2026-03-06T14:00:00.000Z");
    expect(context.isUnreadForMe).toBe(true);
  });

  it("uses latest read timestamp to clear unread without requiring a comment", () => {
    const context = deriveIssueUserContext(
      makeIssue({ createdByUserId: "user-1", createdAt: new Date("2026-03-06T09:00:00.000Z") }),
      "user-1",
      {
        myLastCommentAt: null,
        myLastReadAt: new Date("2026-03-06T11:30:00.000Z"),
        lastExternalCommentAt: new Date("2026-03-06T11:00:00.000Z"),
      },
    );

    expect(context.myLastTouchAt?.toISOString()).toBe("2026-03-06T11:30:00.000Z");
    expect(context.isUnreadForMe).toBe(false);
  });

  it("handles SQL timestamp strings without throwing", () => {
    const context = deriveIssueUserContext(
      makeIssue({
        createdByUserId: "user-1",
        createdAt: new Date("2026-03-06T09:00:00.000Z"),
      }),
      "user-1",
      {
        myLastCommentAt: "2026-03-06T10:00:00.000Z",
        myLastReadAt: null,
        lastExternalCommentAt: "2026-03-06T11:00:00.000Z",
      },
    );

    expect(context.myLastTouchAt?.toISOString()).toBe("2026-03-06T10:00:00.000Z");
    expect(context.lastExternalCommentAt?.toISOString()).toBe("2026-03-06T11:00:00.000Z");
    expect(context.isUnreadForMe).toBe(true);
  });

  it("holds the fallback unread signal while a run started within the cap is live", () => {
    const stats = {
      myLastCommentAt: new Date("2026-03-06T12:00:00.000Z"),
      myLastReadAt: null,
      lastExternalCommentAt: new Date("2026-03-06T13:00:00.000Z"),
    };
    const issue = makeIssue({ createdByUserId: "user-1" });
    const now = new Date("2026-03-06T13:05:00.000Z");

    expect(deriveIssueUserContext(issue, "user-1", { ...stats, liveRunStartedAt: "2026-03-06T12:30:00.000Z" }, now)
      .isUnreadForMe).toBe(false);
    expect(deriveIssueUserContext(issue, "user-1", { ...stats, liveRunStartedAt: null }, now)
      .isUnreadForMe).toBe(true);
    // A run older than the cap is treated as stuck and no longer holds unread.
    expect(deriveIssueUserContext(issue, "user-1", { ...stats, liveRunStartedAt: "2026-03-06T10:00:00.000Z" }, now)
      .isUnreadForMe).toBe(true);
    // A comment from before the run started already lit the task and stays lit (#33).
    expect(deriveIssueUserContext(issue, "user-1", { ...stats, liveRunStartedAt: "2026-03-06T13:01:00.000Z" }, now)
      .isUnreadForMe).toBe(true);
  });

  it("keeps an explicit server unread result over the fallback", () => {
    const context = deriveIssueUserContext(
      makeIssue({ createdByUserId: "user-1" }),
      "user-1",
      {
        isUnreadForMe: true,
        myLastCommentAt: new Date("2026-03-06T12:00:00.000Z"),
        myLastReadAt: null,
        lastExternalCommentAt: new Date("2026-03-06T13:00:00.000Z"),
        liveRunStartedAt: "2026-03-06T12:30:00.000Z",
      },
      new Date("2026-03-06T13:05:00.000Z"),
    );

    expect(context.isUnreadForMe).toBe(true);
  });
});
