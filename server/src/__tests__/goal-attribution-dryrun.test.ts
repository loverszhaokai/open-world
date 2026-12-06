import { describe, expect, it } from "vitest";
import {
  buildGoalAttributionReport,
  classifyIssueGoalAttribution,
  findAncestorGoalIdInMemory,
  pickDefaultCompanyGoalId,
  renderGoalAttributionMarkdown,
  type AttributionGoalRow,
  type AttributionIssueRow,
  type GoalAttributionSnapshot,
} from "../services/goal-attribution-dryrun.ts";
import { ISSUE_GOAL_ANCESTOR_MAX_DEPTH } from "../services/issue-goal-fallback.ts";

describe("classifyIssueGoalAttribution", () => {
  it("reports issues without a goal as unattributed", () => {
    expect(classifyIssueGoalAttribution({ goalId: null, projectId: null, defaultGoalId: "g-default" }))
      .toEqual({ source: "unattributed", fallbackKind: null });
  });

  it("counts a goal matching the nearest ancestor as ancestor, even when project and default also match", () => {
    expect(classifyIssueGoalAttribution({
      goalId: "g1",
      projectId: "p1",
      ancestorGoalId: "g1",
      projectGoalId: "g1",
      projectGoalCount: 3,
      defaultGoalId: "g1",
    })).toEqual({ source: "ancestor", fallbackKind: null });
  });

  it("treats a goal that differs from the ancestor goal as explicit, because ancestors outrank project and default", () => {
    expect(classifyIssueGoalAttribution({
      goalId: "g-project",
      projectId: "p1",
      ancestorGoalId: "g-parent",
      projectGoalId: "g-project",
      projectGoalCount: 1,
      defaultGoalId: "g-default",
    })).toEqual({ source: "explicit", fallbackKind: null });
  });

  it("counts the goal of a single-goal project as project_single", () => {
    expect(classifyIssueGoalAttribution({
      goalId: "g-project",
      projectId: "p1",
      projectGoalId: "g-project",
      projectGoalCount: 1,
      defaultGoalId: "g-default",
    })).toEqual({ source: "project_single", fallbackKind: null });
  });

  it("treats a legacy project goal without project_goals rows as project_single", () => {
    expect(classifyIssueGoalAttribution({
      goalId: "g-project",
      projectId: "p1",
      projectGoalId: "g-project",
      projectGoalCount: 0,
      defaultGoalId: null,
    }).source).toBe("project_single");
  });

  it("marks the first goal of a multi-goal project as fallback", () => {
    expect(classifyIssueGoalAttribution({
      goalId: "g-first",
      projectId: "p1",
      projectGoalId: "g-first",
      projectGoalCount: 2,
      defaultGoalId: "g-default",
    })).toEqual({ source: "fallback", fallbackKind: "project_first_of_many" });
  });

  it("does not fall back to the company default for issues in a project", () => {
    expect(classifyIssueGoalAttribution({
      goalId: "g-default",
      projectId: "p1",
      projectGoalId: null,
      defaultGoalId: "g-default",
    })).toEqual({ source: "explicit", fallbackKind: null });
  });

  it("marks the company default goal on a project-less issue as fallback", () => {
    expect(classifyIssueGoalAttribution({ goalId: "g-default", projectId: null, defaultGoalId: "g-default" }))
      .toEqual({ source: "fallback", fallbackKind: "company_default" });
  });

  it("treats any other goal on a project-less issue as explicit", () => {
    expect(classifyIssueGoalAttribution({ goalId: "g-kr", projectId: null, defaultGoalId: "g-default" }))
      .toEqual({ source: "explicit", fallbackKind: null });
  });
});

function issue(overrides: Partial<AttributionIssueRow> & { id: string }): AttributionIssueRow {
  return {
    companyId: "c1",
    identifier: overrides.id.toUpperCase(),
    title: `Issue ${overrides.id}`,
    goalId: null,
    projectId: null,
    parentId: null,
    ...overrides,
  };
}

function goal(overrides: Partial<AttributionGoalRow> & { id: string }): AttributionGoalRow {
  return {
    companyId: "c1",
    title: overrides.id,
    level: "team",
    status: "active",
    parentId: null,
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("pickDefaultCompanyGoalId", () => {
  it("prefers the oldest active root company goal, then any root, then any company-level goal", () => {
    const goals = [
      goal({ id: "planned-root", level: "company", status: "planned", createdAt: "2026-01-01T00:00:00Z" }),
      goal({ id: "active-root", level: "company", createdAt: "2026-02-01T00:00:00Z" }),
      goal({ id: "child", level: "company", parentId: "x", createdAt: "2025-01-01T00:00:00Z" }),
    ];
    expect(pickDefaultCompanyGoalId(goals, "c1")).toBe("active-root");
    expect(pickDefaultCompanyGoalId(goals.filter((g) => g.id !== "active-root"), "c1")).toBe("planned-root");
    expect(pickDefaultCompanyGoalId([goals[2]!], "c1")).toBe("child");
    expect(pickDefaultCompanyGoalId(goals, "c2")).toBeNull();
  });
});

describe("findAncestorGoalIdInMemory", () => {
  it("walks to the nearest ancestor goal and stops at other companies", () => {
    const rows = [
      issue({ id: "root", goalId: "g-root" }),
      issue({ id: "mid", parentId: "root" }),
      issue({ id: "foreign", companyId: "c2", goalId: "g-foreign" }),
    ];
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(findAncestorGoalIdInMemory(byId, "c1", "mid")).toBe("g-root");
    expect(findAncestorGoalIdInMemory(byId, "c1", "foreign")).toBeNull();
    expect(findAncestorGoalIdInMemory(byId, "c1", null)).toBeNull();
  });

  it("terminates on parent cycles", () => {
    const rows = [issue({ id: "a", parentId: "b" }), issue({ id: "b", parentId: "a" })];
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(findAncestorGoalIdInMemory(byId, "c1", "a")).toBeNull();
  });

  it("gives up beyond the resolver's maximum depth", () => {
    const rows: AttributionIssueRow[] = [issue({ id: "n0", goalId: "g-deep" })];
    for (let i = 1; i <= ISSUE_GOAL_ANCESTOR_MAX_DEPTH; i += 1) {
      rows.push(issue({ id: `n${i}`, parentId: `n${i - 1}` }));
    }
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(findAncestorGoalIdInMemory(byId, "c1", `n${ISSUE_GOAL_ANCESTOR_MAX_DEPTH - 1}`)).toBe("g-deep");
    expect(findAncestorGoalIdInMemory(byId, "c1", `n${ISSUE_GOAL_ANCESTOR_MAX_DEPTH}`)).toBeNull();
  });
});

describe("buildGoalAttributionReport", () => {
  const snapshot: GoalAttributionSnapshot = {
    companies: [
      { id: "c1", name: "Penguins", issuePrefix: "PEN" },
      { id: "c2", name: "Other", issuePrefix: "OTH" },
    ],
    goals: [
      goal({ id: "g-default", level: "company" }),
      goal({ id: "g-kr" }),
      goal({ id: "g-a" }),
      goal({ id: "g-b" }),
      goal({ id: "g-solo" }),
      goal({ id: "g-foreign", companyId: "c2", level: "company" }),
    ],
    projects: [
      { id: "p-multi", companyId: "c1", name: "Multi", goalId: "g-a" },
      { id: "p-solo", companyId: "c1", name: "Solo", goalId: "g-solo" },
      { id: "p-foreign", companyId: "c2", name: "Foreign", goalId: "g-foreign" },
    ],
    projectGoals: [
      { projectId: "p-multi", goalId: "g-a" },
      { projectId: "p-multi", goalId: "g-b" },
      { projectId: "p-solo", goalId: "g-solo" },
    ],
    issues: [
      issue({ id: "explicit", goalId: "g-kr" }),
      issue({ id: "default", goalId: "g-default" }),
      issue({ id: "child", goalId: "g-kr", parentId: "explicit" }),
      issue({ id: "multi", goalId: "g-a", projectId: "p-multi" }),
      issue({ id: "multi-picked", goalId: "g-b", projectId: "p-multi" }),
      issue({ id: "solo", goalId: "g-solo", projectId: "p-solo" }),
      issue({ id: "none" }),
      issue({ id: "cross-goal", goalId: "g-foreign" }),
      issue({ id: "cross-project", projectId: "p-foreign", goalId: "g-foreign" }),
      issue({ id: "cross-parent", parentId: "other-root" }),
      issue({ id: "other-root", companyId: "c2", goalId: "g-foreign" }),
    ],
  };

  it("counts each source per company and keeps fallback separate from attributed totals", () => {
    const report = buildGoalAttributionReport(snapshot, { now: new Date("2026-12-06T00:00:00Z") });
    const pen = report.companies.find((c) => c.companyId === "c1")!;
    expect(pen.totalIssues).toBe(10);
    expect(pen.bySource).toEqual({
      explicit: 4, // explicit, multi-picked, cross-goal, cross-project
      ancestor: 1,
      project_single: 1,
      fallback: 2,
      unattributed: 2, // none, cross-parent (foreign parent is never inherited)
    });
    expect(pen.fallbackByKind).toEqual({ project_first_of_many: 1, company_default: 1 });
    expect(pen.attributedExcludingFallback).toBe(6);
    expect(pen.fallbackIssues.map((i) => i.issueId).sort()).toEqual(["default", "multi"]);
    expect(report.totals.issues).toBe(11);
    expect(report.totals.attributedExcludingFallback).toBe(6); // c2's only issue is a company_default fallback
    expect(report.readOnly).toBe(true);
    expect(report.generatedAt).toBe("2026-12-06T00:00:00.000Z");
  });

  it("lists cross-company goal, project and parent links", () => {
    const report = buildGoalAttributionReport(snapshot);
    const links = report.companies.find((c) => c.companyId === "c1")!.crossCompanyLinks;
    expect(links.map((l) => `${l.issueId}:${l.field}->${l.targetCompanyId}`).sort()).toEqual([
      "cross-goal:goalId->c2",
      "cross-parent:parentId->c2",
      "cross-project:goalId->c2",
      "cross-project:projectId->c2",
    ]);
  });

  it("lists multi-goal projects with their first goal and fallback count", () => {
    const report = buildGoalAttributionReport(snapshot);
    expect(report.totals.multiGoalProjects).toBe(1);
    expect(report.companies.find((c) => c.companyId === "c1")!.multiGoalProjects).toEqual([
      {
        projectId: "p-multi",
        companyId: "c1",
        name: "Multi",
        firstGoalId: "g-a",
        goalIds: ["g-a", "g-b"],
        fallbackIssueCount: 1,
      },
    ]);
  });

  it("can scope the report to one company", () => {
    const report = buildGoalAttributionReport(snapshot, { companyId: "c2" });
    expect(report.companies.map((c) => c.companyId)).toEqual(["c2"]);
    expect(report.totals.issues).toBe(1);
  });

  it("renders the fallback section separately in Markdown", () => {
    const markdown = renderGoalAttributionMarkdown(buildGoalAttributionReport(snapshot), { listLimit: 1 });
    expect(markdown).toContain("## 兜底 Issue 清单（单列，不计入 KR 归因）");
    expect(markdown).toContain("不含兜底的归属（explicit + ancestor + project_single）：6");
    expect(markdown).toContain("另有 2 条，见 JSON");
  });
});
