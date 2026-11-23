import { describe, expect, it } from "vitest";
import { projectActiveTaskCount, projectDisplayStatus } from "./project-activity";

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
