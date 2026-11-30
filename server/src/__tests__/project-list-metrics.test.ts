import { describe, expect, it } from "vitest";
import { buildProjectListMetricMaps } from "../services/projects.ts";

describe("buildProjectListMetricMaps", () => {
  it("maps task counts by project, coercing string counts to numbers", () => {
    const { taskCountByProjectId } = buildProjectListMetricMaps(
      [
        { projectId: "p1", count: 24 },
        { projectId: "p2", count: 11 as unknown as number },
      ],
      [],
    );

    expect(taskCountByProjectId.get("p1")).toBe(24);
    expect(taskCountByProjectId.get("p2")).toBe(11);
  });

  it("ignores task-count rows with a null project id", () => {
    const { taskCountByProjectId } = buildProjectListMetricMaps(
      [{ projectId: null, count: 5 }],
      [],
    );

    expect(taskCountByProjectId.size).toBe(0);
  });

  it("rolls up in-progress, in-review and blocked counts plus the latest task activity", () => {
    const { activityByProjectId } = buildProjectListMetricMaps(
      [
        {
          projectId: "p1",
          count: 30,
          inProgressCount: 3,
          inReviewCount: "2" as unknown as number,
          blockedCount: 1,
          lastActivityAt: "2026-11-22T10:00:00.000Z",
        },
        { projectId: "p2", count: 4, inProgressCount: 0, inReviewCount: 0, blockedCount: 0, lastActivityAt: new Date("2026-10-01T00:00:00.000Z") },
      ],
      [],
    );

    expect(activityByProjectId.get("p1")).toEqual({
      inProgressCount: 3,
      inReviewCount: 2,
      blockedCount: 1,
      lastActivityAt: new Date("2026-11-22T10:00:00.000Z"),
    });
    expect(activityByProjectId.get("p2")?.lastActivityAt?.toISOString()).toBe("2026-10-01T00:00:00.000Z");
  });

  it("defaults missing or unparseable activity fields to zero / null", () => {
    const { activityByProjectId } = buildProjectListMetricMaps(
      [{ projectId: "p1", count: 2, lastActivityAt: "not-a-date" }],
      [],
    );

    expect(activityByProjectId.get("p1")).toEqual({
      inProgressCount: 0,
      inReviewCount: 0,
      blockedCount: 0,
      lastActivityAt: null,
    });
  });

  it("maps positive budgets with their window kind", () => {
    const { budgetByProjectId } = buildProjectListMetricMaps(
      [],
      [
        { scopeId: "p1", amount: 120_000, windowKind: "calendar_month_utc" },
        { scopeId: "p2", amount: 50_000, windowKind: "lifetime" },
      ],
    );

    expect(budgetByProjectId.get("p1")).toEqual({ amountCents: 120_000, windowKind: "calendar_month_utc" });
    expect(budgetByProjectId.get("p2")).toEqual({ amountCents: 50_000, windowKind: "lifetime" });
  });

  it("omits zero/negative budgets so they do not surface as 'set'", () => {
    const { budgetByProjectId } = buildProjectListMetricMaps(
      [],
      [
        { scopeId: "p1", amount: 0, windowKind: "lifetime" },
        { scopeId: "p2", amount: -10, windowKind: "lifetime" },
      ],
    );

    expect(budgetByProjectId.size).toBe(0);
  });
});
