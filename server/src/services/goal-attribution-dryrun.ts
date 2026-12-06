import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { ISSUE_GOAL_ANCESTOR_MAX_DEPTH } from "./issue-goal-fallback.js";

// Read-only goal attribution report (PEN-806 P0-0-C). Issues store only the
// resolved goal_id, not where it came from, so the source is inferred by
// replaying resolveIssueGoalId's priority against today's data:
// explicit -> ancestor -> project goal -> company default.
// Nothing here writes; the loader runs inside a READ ONLY transaction.

type MaybeId = string | null | undefined;

export type GoalAttributionSource =
  | "explicit"
  | "ancestor"
  | "project_single"
  | "fallback"
  | "unattributed";

export type GoalAttributionFallbackKind = "project_first_of_many" | "company_default";

export interface GoalAttributionClassification {
  source: GoalAttributionSource;
  fallbackKind: GoalAttributionFallbackKind | null;
}

/**
 * Infer how a stored issue goal was reached. Mirrors resolveIssueGoalId:
 * a goal that matches the value the fallback chain would produce is counted
 * as inherited, anything else must have been set explicitly. An explicit
 * pick that happens to equal the inherited value is indistinguishable and is
 * counted as inherited, so `explicit` is a lower bound.
 */
export function classifyIssueGoalAttribution(input: {
  goalId: MaybeId;
  projectId: MaybeId;
  ancestorGoalId?: MaybeId;
  /** Same-company project's legacy goal_id (first project_goals entry). */
  projectGoalId?: MaybeId;
  /** Number of goals linked to the project via project_goals. */
  projectGoalCount?: number;
  defaultGoalId: MaybeId;
}): GoalAttributionClassification {
  const goalId = input.goalId ?? null;
  if (!goalId) return { source: "unattributed", fallbackKind: null };
  if (input.ancestorGoalId) {
    return goalId === input.ancestorGoalId
      ? { source: "ancestor", fallbackKind: null }
      : { source: "explicit", fallbackKind: null };
  }
  if (input.projectId) {
    if (!input.projectGoalId || goalId !== input.projectGoalId) {
      return { source: "explicit", fallbackKind: null };
    }
    return (input.projectGoalCount ?? 0) > 1
      ? { source: "fallback", fallbackKind: "project_first_of_many" }
      : { source: "project_single", fallbackKind: null };
  }
  if (input.defaultGoalId && goalId === input.defaultGoalId) {
    return { source: "fallback", fallbackKind: "company_default" };
  }
  return { source: "explicit", fallbackKind: null };
}

export interface AttributionIssueRow {
  id: string;
  companyId: string;
  identifier: string | null;
  title: string;
  goalId: string | null;
  projectId: string | null;
  parentId: string | null;
}

export interface AttributionGoalRow {
  id: string;
  companyId: string;
  title: string;
  level: string;
  status: string;
  parentId: string | null;
  createdAt: Date | string;
}

export interface AttributionProjectRow {
  id: string;
  companyId: string;
  name: string;
  goalId: string | null;
}

export interface AttributionProjectGoalRow {
  projectId: string;
  goalId: string;
}

export interface AttributionCompanyRow {
  id: string;
  name: string;
  issuePrefix: string | null;
}

export interface GoalAttributionSnapshot {
  companies: AttributionCompanyRow[];
  issues: AttributionIssueRow[];
  goals: AttributionGoalRow[];
  projects: AttributionProjectRow[];
  projectGoals: AttributionProjectGoalRow[];
}

/** Same choice as getDefaultCompanyGoal, over in-memory rows. */
export function pickDefaultCompanyGoalId(
  goals: AttributionGoalRow[],
  companyId: string,
): string | null {
  const companyLevel = goals
    .filter((goal) => goal.companyId === companyId && goal.level === "company")
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  const roots = companyLevel.filter((goal) => !goal.parentId);
  return (
    roots.find((goal) => goal.status === "active")?.id
    ?? roots[0]?.id
    ?? companyLevel[0]?.id
    ?? null
  );
}

/** Same walk as findNearestAncestorGoalId: same company, bounded depth. */
export function findAncestorGoalIdInMemory(
  issuesById: Map<string, AttributionIssueRow>,
  companyId: string,
  parentId: MaybeId,
): string | null {
  let currentId = parentId ?? null;
  for (let depth = 0; currentId && depth < ISSUE_GOAL_ANCESTOR_MAX_DEPTH; depth += 1) {
    const current = issuesById.get(currentId);
    if (!current || current.companyId !== companyId) return null;
    if (current.goalId) return current.goalId;
    currentId = current.parentId;
  }
  return null;
}

export type CrossCompanyField = "goalId" | "projectId" | "parentId";

export interface CrossCompanyLink {
  issueId: string;
  identifier: string | null;
  companyId: string;
  field: CrossCompanyField;
  targetId: string;
  targetCompanyId: string;
}

export interface FallbackIssue {
  issueId: string;
  identifier: string | null;
  title: string;
  goalId: string;
  projectId: string | null;
  fallbackKind: GoalAttributionFallbackKind;
}

export interface MultiGoalProject {
  projectId: string;
  companyId: string;
  name: string;
  firstGoalId: string | null;
  goalIds: string[];
  fallbackIssueCount: number;
}

export interface CompanyAttributionSummary {
  companyId: string;
  companyName: string;
  issuePrefix: string | null;
  defaultGoalId: string | null;
  totalIssues: number;
  bySource: Record<GoalAttributionSource, number>;
  fallbackByKind: Record<GoalAttributionFallbackKind, number>;
  /** explicit + ancestor + project_single; fallback is never counted here. */
  attributedExcludingFallback: number;
  fallbackIssues: FallbackIssue[];
  crossCompanyLinks: CrossCompanyLink[];
  multiGoalProjects: MultiGoalProject[];
}

export interface GoalAttributionReport {
  generatedAt: string;
  readOnly: true;
  totals: {
    companies: number;
    issues: number;
    bySource: Record<GoalAttributionSource, number>;
    fallbackByKind: Record<GoalAttributionFallbackKind, number>;
    attributedExcludingFallback: number;
    crossCompanyLinks: number;
    multiGoalProjects: number;
  };
  companies: CompanyAttributionSummary[];
}

function emptySourceCounts(): Record<GoalAttributionSource, number> {
  return { explicit: 0, ancestor: 0, project_single: 0, fallback: 0, unattributed: 0 };
}

function emptyFallbackCounts(): Record<GoalAttributionFallbackKind, number> {
  return { project_first_of_many: 0, company_default: 0 };
}

export function buildGoalAttributionReport(
  snapshot: GoalAttributionSnapshot,
  options: { companyId?: string; now?: Date } = {},
): GoalAttributionReport {
  const issuesById = new Map(snapshot.issues.map((issue) => [issue.id, issue]));
  const goalsById = new Map(snapshot.goals.map((goal) => [goal.id, goal]));
  const projectsById = new Map(snapshot.projects.map((project) => [project.id, project]));
  const goalIdsByProject = new Map<string, string[]>();
  for (const link of snapshot.projectGoals) {
    const list = goalIdsByProject.get(link.projectId) ?? [];
    list.push(link.goalId);
    goalIdsByProject.set(link.projectId, list);
  }

  const companyIds = new Set<string>();
  for (const company of snapshot.companies) companyIds.add(company.id);
  for (const issue of snapshot.issues) companyIds.add(issue.companyId);
  const companiesById = new Map(snapshot.companies.map((company) => [company.id, company]));

  const summaries = new Map<string, CompanyAttributionSummary>();
  for (const companyId of companyIds) {
    if (options.companyId && companyId !== options.companyId) continue;
    const company = companiesById.get(companyId);
    summaries.set(companyId, {
      companyId,
      companyName: company?.name ?? "(unknown company)",
      issuePrefix: company?.issuePrefix ?? null,
      defaultGoalId: pickDefaultCompanyGoalId(snapshot.goals, companyId),
      totalIssues: 0,
      bySource: emptySourceCounts(),
      fallbackByKind: emptyFallbackCounts(),
      attributedExcludingFallback: 0,
      fallbackIssues: [],
      crossCompanyLinks: [],
      multiGoalProjects: [],
    });
  }

  const fallbackCountByProject = new Map<string, number>();
  for (const issue of snapshot.issues) {
    const summary = summaries.get(issue.companyId);
    if (!summary) continue;
    // The live resolver only reads a same-company project.
    const project = issue.projectId ? projectsById.get(issue.projectId) : undefined;
    const sameCompanyProject = project && project.companyId === issue.companyId ? project : undefined;
    const classification = classifyIssueGoalAttribution({
      goalId: issue.goalId,
      projectId: issue.projectId,
      ancestorGoalId: findAncestorGoalIdInMemory(issuesById, issue.companyId, issue.parentId),
      projectGoalId: sameCompanyProject?.goalId ?? null,
      projectGoalCount: sameCompanyProject ? (goalIdsByProject.get(sameCompanyProject.id)?.length ?? 0) : 0,
      defaultGoalId: summary.defaultGoalId,
    });
    summary.totalIssues += 1;
    summary.bySource[classification.source] += 1;
    if (classification.source === "fallback" && classification.fallbackKind && issue.goalId) {
      summary.fallbackByKind[classification.fallbackKind] += 1;
      summary.fallbackIssues.push({
        issueId: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        goalId: issue.goalId,
        projectId: issue.projectId,
        fallbackKind: classification.fallbackKind,
      });
      if (classification.fallbackKind === "project_first_of_many" && issue.projectId) {
        fallbackCountByProject.set(issue.projectId, (fallbackCountByProject.get(issue.projectId) ?? 0) + 1);
      }
    }

    const targets: Array<[CrossCompanyField, string | null, string | undefined]> = [
      ["goalId", issue.goalId, issue.goalId ? goalsById.get(issue.goalId)?.companyId : undefined],
      ["projectId", issue.projectId, project?.companyId],
      ["parentId", issue.parentId, issue.parentId ? issuesById.get(issue.parentId)?.companyId : undefined],
    ];
    for (const [field, targetId, targetCompanyId] of targets) {
      if (targetId && targetCompanyId && targetCompanyId !== issue.companyId) {
        summary.crossCompanyLinks.push({
          issueId: issue.id,
          identifier: issue.identifier,
          companyId: issue.companyId,
          field,
          targetId,
          targetCompanyId,
        });
      }
    }
  }

  for (const project of snapshot.projects) {
    const summary = summaries.get(project.companyId);
    const goalIds = goalIdsByProject.get(project.id) ?? [];
    if (!summary || goalIds.length < 2) continue;
    summary.multiGoalProjects.push({
      projectId: project.id,
      companyId: project.companyId,
      name: project.name,
      firstGoalId: project.goalId,
      goalIds,
      fallbackIssueCount: fallbackCountByProject.get(project.id) ?? 0,
    });
  }

  const companies = [...summaries.values()].sort((a, b) => b.totalIssues - a.totalIssues);
  for (const summary of companies) {
    summary.attributedExcludingFallback =
      summary.bySource.explicit + summary.bySource.ancestor + summary.bySource.project_single;
  }
  const totals = {
    companies: companies.length,
    issues: 0,
    bySource: emptySourceCounts(),
    fallbackByKind: emptyFallbackCounts(),
    attributedExcludingFallback: 0,
    crossCompanyLinks: 0,
    multiGoalProjects: 0,
  };
  for (const summary of companies) {
    totals.issues += summary.totalIssues;
    for (const key of Object.keys(totals.bySource) as GoalAttributionSource[]) {
      totals.bySource[key] += summary.bySource[key];
    }
    for (const key of Object.keys(totals.fallbackByKind) as GoalAttributionFallbackKind[]) {
      totals.fallbackByKind[key] += summary.fallbackByKind[key];
    }
    totals.attributedExcludingFallback += summary.attributedExcludingFallback;
    totals.crossCompanyLinks += summary.crossCompanyLinks.length;
    totals.multiGoalProjects += summary.multiGoalProjects.length;
  }

  return {
    generatedAt: (options.now ?? new Date()).toISOString(),
    readOnly: true,
    totals,
    companies,
  };
}

function rowsOf(result: unknown): Record<string, unknown>[] {
  return (Array.isArray(result) ? result : []) as Record<string, unknown>[];
}

const str = (value: unknown) => (typeof value === "string" ? value : null);

/** Loads everything inside a READ ONLY transaction; Postgres rejects any write. */
export async function loadGoalAttributionSnapshot(db: Db): Promise<GoalAttributionSnapshot> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    const companies = rowsOf(await tx.execute(sql`SELECT id, name, issue_prefix FROM companies`));
    const issues = rowsOf(await tx.execute(
      sql`SELECT id, company_id, identifier, title, goal_id, project_id, parent_id FROM issues`,
    ));
    const goals = rowsOf(await tx.execute(
      sql`SELECT id, company_id, title, level, status, parent_id, created_at FROM goals`,
    ));
    const projects = rowsOf(await tx.execute(sql`SELECT id, company_id, name, goal_id FROM projects`));
    const projectGoals = rowsOf(await tx.execute(
      sql`SELECT project_id, goal_id FROM project_goals ORDER BY project_id, created_at, goal_id`,
    ));
    return {
      companies: companies.map((row) => ({
        id: String(row.id),
        name: String(row.name),
        issuePrefix: str(row.issue_prefix),
      })),
      issues: issues.map((row) => ({
        id: String(row.id),
        companyId: String(row.company_id),
        identifier: str(row.identifier),
        title: String(row.title ?? ""),
        goalId: str(row.goal_id),
        projectId: str(row.project_id),
        parentId: str(row.parent_id),
      })),
      goals: goals.map((row) => ({
        id: String(row.id),
        companyId: String(row.company_id),
        title: String(row.title ?? ""),
        level: String(row.level),
        status: String(row.status),
        parentId: str(row.parent_id),
        createdAt: row.created_at instanceof Date ? row.created_at : String(row.created_at),
      })),
      projects: projects.map((row) => ({
        id: String(row.id),
        companyId: String(row.company_id),
        name: String(row.name ?? ""),
        goalId: str(row.goal_id),
      })),
      projectGoals: projectGoals.map((row) => ({
        projectId: String(row.project_id),
        goalId: String(row.goal_id),
      })),
    };
  });
}

const SOURCE_LABELS: Array<[GoalAttributionSource, string]> = [
  ["explicit", "explicit 显式"],
  ["ancestor", "ancestor 祖先继承"],
  ["project_single", "project_single 单 Goal 项目"],
  ["fallback", "fallback 兜底（不计入 KR 归因）"],
  ["unattributed", "unattributed 无 Goal"],
];

function pct(part: number, total: number) {
  return total === 0 ? "0%" : `${((part / total) * 100).toFixed(1)}%`;
}

function cell(value: string | null | undefined) {
  return (value ?? "—").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function renderGoalAttributionMarkdown(
  report: GoalAttributionReport,
  options: { listLimit?: number } = {},
): string {
  const limit = options.listLimit ?? 50;
  const lines: string[] = [];
  const t = report.totals;
  lines.push("# Goal 归属 dry-run 报告（只读）", "");
  lines.push(`生成时间：${report.generatedAt} · 只读事务，未写库，无 --apply。`, "");
  lines.push(
    "来源按 resolveIssueGoalId 的优先级反推：显式 → 祖先 → 项目 goal → 公司默认。"
      + "历史 Issue 不记录来源，显式选的值若恰好等于继承值，会计为继承，所以 explicit 是下限。"
      + "祖先、项目首项、公司默认都取当前数据，不是建单当时的。",
    "",
  );
  lines.push("## 总览", "");
  lines.push(`公司 ${t.companies} 个 · Issue ${t.issues} 条 · 跨公司关联 ${t.crossCompanyLinks} 条 · 多 Goal 项目 ${t.multiGoalProjects} 个`, "");
  lines.push("| 来源 | 数量 | 占比 |", "|---|---:|---:|");
  for (const [key, label] of SOURCE_LABELS) {
    lines.push(`| ${label} | ${t.bySource[key]} | ${pct(t.bySource[key], t.issues)} |`);
  }
  lines.push("");
  lines.push(
    `**不含兜底的归属（explicit + ancestor + project_single）：${t.attributedExcludingFallback}**；`
      + `兜底 ${t.bySource.fallback} 条单列（多 Goal 项目首项 ${t.fallbackByKind.project_first_of_many}，`
      + `公司默认 ${t.fallbackByKind.company_default}），不计作核验过的 KR 归因。`,
    "",
  );

  lines.push("## 逐公司", "");
  lines.push(
    "| 公司 | Issue | explicit | ancestor | project_single | fallback（首项/默认） | 无 Goal | 跨公司 | 多 Goal 项目 |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const c of report.companies) {
    lines.push(
      `| ${cell(c.issuePrefix ? `${c.issuePrefix} ${c.companyName}` : c.companyName)} | ${c.totalIssues} | `
        + `${c.bySource.explicit} | ${c.bySource.ancestor} | ${c.bySource.project_single} | `
        + `${c.bySource.fallback}（${c.fallbackByKind.project_first_of_many}/${c.fallbackByKind.company_default}） | `
        + `${c.bySource.unattributed} | ${c.crossCompanyLinks.length} | ${c.multiGoalProjects.length} |`,
    );
  }
  lines.push("");

  const crossLinks = report.companies.flatMap((c) => c.crossCompanyLinks);
  lines.push("## 跨公司关联清单", "");
  if (crossLinks.length === 0) {
    lines.push("无。", "");
  } else {
    lines.push("| Issue | 字段 | 指向 | 指向的公司 |", "|---|---|---|---|");
    for (const link of crossLinks.slice(0, limit)) {
      lines.push(`| ${cell(link.identifier ?? link.issueId)} | ${link.field} | ${link.targetId} | ${link.targetCompanyId} |`);
    }
    if (crossLinks.length > limit) lines.push("", `……另有 ${crossLinks.length - limit} 条，见 JSON。`);
    lines.push("");
  }

  const multi = report.companies.flatMap((c) => c.multiGoalProjects);
  lines.push("## 多 Goal 项目清单", "");
  if (multi.length === 0) {
    lines.push("无。", "");
  } else {
    lines.push("| 项目 | Goal 数 | 首项（兜底用） | 兜底到首项的 Issue |", "|---|---:|---|---:|");
    for (const project of multi.slice(0, limit)) {
      lines.push(`| ${cell(project.name)} | ${project.goalIds.length} | ${cell(project.firstGoalId)} | ${project.fallbackIssueCount} |`);
    }
    if (multi.length > limit) lines.push("", `……另有 ${multi.length - limit} 个，见 JSON。`);
    lines.push("");
  }

  const fallback = report.companies.flatMap((c) => c.fallbackIssues);
  lines.push("## 兜底 Issue 清单（单列，不计入 KR 归因）", "");
  if (fallback.length === 0) {
    lines.push("无。", "");
  } else {
    lines.push("| Issue | 兜底类型 | Goal | 标题 |", "|---|---|---|---|");
    for (const issue of fallback.slice(0, limit)) {
      lines.push(`| ${cell(issue.identifier ?? issue.issueId)} | ${issue.fallbackKind} | ${issue.goalId} | ${cell(issue.title.slice(0, 60))} |`);
    }
    if (fallback.length > limit) lines.push("", `……另有 ${fallback.length - limit} 条，见 JSON。`);
    lines.push("");
  }
  return lines.join("\n");
}
