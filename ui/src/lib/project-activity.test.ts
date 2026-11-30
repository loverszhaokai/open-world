import { describe, expect, it } from "vitest";
import { projectActiveTaskCount, projectDisplayStatus, projectSubtreeActivityTimes } from "./project-activity";

describe("project activity", () => {
  it("counts in-progress and in-review tasks as active, not blocked ones", () => {
    expect(projectActiveTaskCount({ status: "planned", inProgressCount: 2, inReviewCount: 1, blockedCount: 4 })).toBe(3);
    expect(projectActiveTaskCount({ status: "planned" })).toBe(0);
  });

  it("derives in_progress for planned/backlog projects with active tasks", () => {
    expect(projectDisplayStatus({ status: "planned", inProgressCount: 1 })).toBe("in_progress");
    expect(projectDisplayStatus({ status: "backlog", inReviewCount: 1 })).toBe("in_progress");
  });

  it("keeps the stored status when nothing is active or the stored status is already past planning", () => {
    expect(projectDisplayStatus({ status: "planned", blockedCount: 3 })).toBe("planned");
    expect(projectDisplayStatus({ status: "planned", inProgressCount: 0, inReviewCount: 0 })).toBe("planned");
    expect(projectDisplayStatus({ status: "completed", inProgressCount: 2 })).toBe("completed");
    expect(projectDisplayStatus({ status: "cancelled", inReviewCount: 1 })).toBe("cancelled");
  });
});

describe("projectSubtreeActivityTimes", () => {
  it("rolls the newest descendant activity up to ancestors without touching unrelated projects", () => {
    const times = projectSubtreeActivityTimes([
      { id: "container", parentProjectId: null, lastActivityAt: null },
      { id: "child", parentProjectId: "container", lastActivityAt: new Date("2026-11-20T00:00:00Z") },
      { id: "grandchild", parentProjectId: "child", lastActivityAt: new Date("2026-11-22T00:00:00Z") },
      { id: "other", parentProjectId: null, lastActivityAt: new Date("2026-11-21T00:00:00Z") },
      { id: "idle", parentProjectId: null, lastActivityAt: null },
    ]);
    const nov22 = Date.parse("2026-11-22T00:00:00Z");
    expect(times.get("container")).toBe(nov22);
    expect(times.get("child")).toBe(nov22);
    expect(times.get("grandchild")).toBe(nov22);
    expect(times.get("other")).toBe(Date.parse("2026-11-21T00:00:00Z"));
    expect(times.get("idle")).toBeNull();
  });

  it("terminates on a parent cycle", () => {
    const times = projectSubtreeActivityTimes([
      { id: "a", parentProjectId: "b", lastActivityAt: new Date("2026-11-22T00:00:00Z") },
      { id: "b", parentProjectId: "a", lastActivityAt: null },
    ]);
    expect(times.get("b")).toBe(Date.parse("2026-11-22T00:00:00Z"));
  });
});
