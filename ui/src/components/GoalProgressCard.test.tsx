// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type {
  OkrProgressReport,
  TeamUtilizationDay,
  TeamUtilizationGoalTeam,
  TeamUtilizationReport,
} from "@paperclipai/shared";
import {
  GoalProgressCard,
  goalCompletionParts,
  goalProgressHeadline,
  goalTag,
  kaiRequestsSummary,
  okrReadAtLabel,
  pickColumns,
} from "./GoalProgressCard";
import { queryKeys } from "@/lib/queryKeys";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", companies: [], selectedCompany: null }),
}));

const source = (identifier: string, documentKey: string) => ({
  issueId: `id-${identifier}`, identifier, issueTitle: identifier, documentKey,
  href: `/issues/${identifier}#document-${documentKey}`,
});

const report: OkrProgressReport = {
  generatedAt: "2026-11-29T20:00:00.000Z",
  staleAfterHours: 36,
  o2: {
    state: "ok",
    source: source("PEN-415", "report"),
    readAt: "2026-11-29T07:00:00.000Z",
    stale: false,
    note: null,
    main: {
      headers: ["#", "指标", "本期", "plan 基线", "对比", "12-22 目标"],
      rows: [["KR1.2", "代码就绪 → 上线中位时长", "61.2h（2 个样本）", "> 23h", "↑🔴", "≤ 8h"]],
    },
    auxiliary: { headers: ["#", "指标", "本期", "11-23 基线"], rows: [["D1", "近 24h done issue", "59", "11"]] },
    suggestion: "本期相对 plan 基线变差的只剩 KR1.2。",
  },
  o1: {
    state: "missing",
    source: source("PEN-445", "o1-daily"),
    readAt: null,
    stale: true,
    note: "o1-daily 文档还没交",
    table: null,
  },
  kaiRequests: {
    state: "ok",
    source: source("PEN-528", "kai-requests"),
    readAt: "2026-11-30T23:55:00.000Z",
    stale: false,
    note: null,
    staleAfterHours: 26,
    openCount: 1,
    medianDays: 1,
    items: [
      { identifier: "PEN-529", summary: "首页看到我提的需求办到哪了", proposedOn: "11-30", status: "在做", shippedOn: null, days: null },
      { identifier: "PEN-140", summary: "名人顾问蒸馏成 agent", proposedOn: "11-22", status: "已上线", shippedOn: "11-22", days: 0 },
      { identifier: "PEN-135 / 153", summary: "双层报告", proposedOn: "11-22", status: "已上线", shippedOn: "11-29", days: 7 },
    ],
  },
  goalCompletion: {
    state: "ok",
    source: source("PEN-415", "report"),
    readAt: "2026-11-29T07:00:00.000Z",
    stale: false,
    note: null,
    rows: [
      {
        goal: "26Q4 O1", key: "O1", metrics: null,
        issues: { done: 53, total: 63 }, nonRoutine: { done: 52, total: 62 }, routine: { done: 1, total: 1 },
        done7d: 65, shipped7d: 0, milestones: null,
      },
      {
        goal: "26Q4 O2", key: "O2", metrics: { done: 8, total: 18 },
        issues: { done: 81, total: 101 }, nonRoutine: { done: 57, total: 77 }, routine: { done: 24, total: 24 },
        done7d: 97, shipped7d: 18, milestones: "W1（11-30）9 / 12；W2（12-07）2 / 4",
      },
    ],
  },
  objectives: [
    {
      key: "O1", id: "g-o1", title: "26Q4 O1 · Q4 买量增长", status: "active", ownerAgentId: "hopg", ownerName: "HoPG",
      keyResults: [{ id: "g-kr2", title: "KR2 · 预算调整", status: "active", ownerAgentId: "a-1", ownerName: "HoPG" }],
    },
    {
      key: "O2", id: "g-o2", title: "26Q4 O2 · 打造业界领先的 agent 系统", status: "active", ownerAgentId: "cao", ownerName: "CAO",
      keyResults: [{ id: "g-o2-kr5", title: "KR5 · 利用率和堵塞一眼可见", status: "active", ownerAgentId: "cao", ownerName: "CAO" }],
    },
  ],
};

function day(date: string, activeAgents: number, rosterAgents: number, partial = false): TeamUtilizationDay {
  const ratePercent = Math.round((activeAgents / rosterAgents) * 1000) / 10;
  return {
    date, since: `${date}T02:00:00.000Z`, until: `${date}T02:00:00.000Z`, partial,
    activeAgents, rosterAgents, ratePercent, activeRatePass: ratePercent >= 30,
  };
}

const stuck170 = { id: "i-170", identifier: "PEN-170", title: "Retry budget exhausted", blockedHours: 66, assigneeAgentId: "dev" };

function team(goalId: string, goalTitle: string, ownerName: string, active: number, roster: number, extra: Partial<TeamUtilizationGoalTeam> = {}): TeamUtilizationGoalTeam {
  return {
    goalId, goalTitle, ownerAgentId: ownerName.toLowerCase(), ownerName,
    days: [day("2026-11-28", active, roster), day("2026-11-29", active, roster, true)],
    stuck: [], pass: true, gaps: [], ...extra,
  };
}

const utilization: TeamUtilizationReport = {
  generatedAt: "2026-11-29T20:00:00.000Z",
  thresholds: { activeRatePercent: 30, stuckBlockedHours: 24, dayStartHourUtc: 2 },
  today: day("2026-11-29", 32, 59, true),
  days: [day("2026-11-28", 32, 59), day("2026-11-29", 32, 59, true)],
  stuck: [stuck170],
  agentsWithOpenWork: 21,
  rosterAgents: 59,
  goalTeams: [
    team("g-o1", "26Q4 O1 · Q4 买量增长", "Head of Growth", 14, 19),
    team("g-o2", "26Q4 O2 · 打造业界领先的 agent 系统", "CAO", 13, 16, {
      stuck: [stuck170], pass: false, gaps: ["B 有 1 张卡死单"],
    }),
  ],
  unassigned: [
    { key: "staff", label: "管理 / 幕僚", activeAgents: 5, rosterAgents: 13 },
    { key: "mirror", label: "同事镜像", activeAgents: 0, rosterAgents: 11 },
  ],
  stuckOutsideGoals: [],
  pass: false,
  gaps: ["B 有 1 张卡死单"],
};

function render(data: OkrProgressReport, teams: TeamUtilizationReport = utilization) {
  const client = new QueryClient();
  client.setQueryData(queryKeys.teamUtilization("company-1"), teams);
  client.setQueryData(queryKeys.okrProgress("company-1"), data);
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <GoalProgressCard companyId="company-1" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  client.clear();
  return markup;
}

/** Markup of the n-th goal block. */
function goalBlock(markup: string, index: number): string {
  return markup.split('data-testid="goal-block"')[index + 1]!.split('data-testid="goal-unassigned"')[0]!;
}

describe("GoalProgressCard", () => {
  it("leads with one verdict per goal", () => {
    expect(goalTag("26Q4 O2 · 打造业界领先的 agent 系统")).toBe("O2");
    expect(goalProgressHeadline(utilization)).toBe("今天：O1 及格 · O2 不及格（差在：B 有 1 张卡死单）");
    expect(goalProgressHeadline({ ...utilization, goalTeams: [] })).toBe("今天：没有带负责人的顶层目标");
  });

  it("puts each goal's team utilization in the same block as its OKR reading", () => {
    const markup = render(report);
    expect(markup).toContain('id="team-utilization"');
    expect(markup).toContain('id="okr-progress"');
    const o1 = goalBlock(markup, 0);
    expect(o1).toContain("26Q4 O1 · Q4 买量增长");
    expect(o1).toContain("Head of Growth 团队 · 及格");
    expect(o1).toContain("14/19");
    expect(o1).toContain("暂无读数：o1-daily 文档还没交");
    expect(o1).toContain("KR2 · 预算调整");
    expect(o1).not.toContain("61.2h");
    const o2 = goalBlock(markup, 1);
    expect(o2).toContain("CAO 团队 · 不及格（差在：B 有 1 张卡死单）");
    expect(o2).toContain("13/16");
    expect(o2).toContain('href="/issues/PEN-170"');
    expect(o2).toContain("61.2h（2 个样本）");
    expect(o2).toContain("KR5 · 利用率和堵塞一眼可见");
  });

  it("ends with the unassigned agents and the company-wide row", () => {
    const markup = render(report);
    expect(markup).toContain("不挂目标 24 个（不设及格线，不进任何目标的分母）");
    expect(markup).toMatch(/管理 \/ 幕僚<\/td><td[^>]*>13 人<\/td><td[^>]*>5 有活/);
    expect(markup).toMatch(/同事镜像<\/td><td[^>]*>11 人<\/td><td[^>]*>0 有活/);
    expect(markup).toContain("全队（口径 v0，和 11-23 以来的日报对比用）");
    expect(markup).toContain("A 54.2%（32/59）");
    expect(markup).toContain("手上有未完成单的 agent 21/59");
  });

  it("still shows utilization when the OKR reading is missing for a goal", () => {
    const markup = render({ ...report, objectives: [] });
    expect(goalBlock(markup, 0)).toContain("这个目标没有 OKR 读数");
    expect(goalBlock(markup, 0)).toContain("14/19");
  });

  it("formats the reading time and keeps only the dashboard columns", () => {
    expect(okrReadAtLabel("2026-11-29T07:00:00.000Z")).toBe("11-29 07:00 UTC");
    expect(okrReadAtLabel(null)).toBe("读数日期未知");
    expect(pickColumns(report.o2.main!, ["#", "指标", "本期", "对比"]).headers)
      .toEqual(["#", "指标", "本期", "对比", "12-22 目标"]);
  });

  it("shows O2 numbers with their reading date and a link for the missing O1 doc", () => {
    const markup = render(report);
    expect(markup).toContain("读数 11-29 07:00 UTC");
    expect(markup).toContain("61.2h（2 个样本）");
    expect(markup).not.toContain("&gt; 23h");
    expect(markup).toContain("本期相对 plan 基线变差的只剩 KR1.2。");
    expect(markup).toContain("近 24h done issue");
    expect(markup).toContain("暂无读数：o1-daily 文档还没交");
    expect(markup).toContain('href="/issues/PEN-445#document-o1-daily"');
    expect(markup).toContain("KR2 · 预算调整");
    expect(markup).toContain("HoPG");
    expect(markup).not.toContain("过期");
  });

  it("marks a block older than 36h as stale", () => {
    const markup = render({ ...report, o2: { ...report.o2, stale: true, readAt: "2026-11-27T07:00:00.000Z" } });
    expect(markup).toContain("过期（超过 36h）");
    expect(markup).toContain("bg-amber-500/10");
  });

  it("links the original document when parsing failed", () => {
    const markup = render({
      ...report,
      o2: { ...report.o2, state: "unparsed", main: null, auxiliary: null, suggestion: null, note: "第一张表的表头和约定不一致" },
    });
    expect(markup).toContain("解析失败：第一张表的表头和约定不一致");
    expect(markup).toContain('href="/issues/PEN-415#document-report"');
  });

  it("adds Kai's requests to the O2 block only, rows behind a disclosure", () => {
    const markup = render(report);
    expect(goalBlock(markup, 0)).not.toContain("Kai 的需求");
    const o2 = goalBlock(markup, 1);
    expect(o2).toContain("Kai 的需求");
    expect(o2).toContain("还没上线 1 条 · 提出→上线中位 1 天");
    expect(o2).toContain("更新 11-30 23:55 UTC");
    expect(o2).toContain('href="/issues/PEN-528#document-kai-requests"');
    expect(o2).toContain("看每一条（3）");
    expect(o2).toContain('href="/issues/PEN-529"');
    expect(o2).toContain("PEN-135 / 153");
    expect(o2).not.toContain('href="/issues/PEN-135 / 153"');
    expect(o2).toContain("11-29");
  });

  it("turns Kai's requests yellow when stale or unreadable, without numbers when unreadable", () => {
    const stale = render({ ...report, kaiRequests: { ...report.kaiRequests, stale: true, readAt: "2026-11-29T05:00:00.000Z" } });
    expect(stale).toContain("过期（超过 26h）");
    expect(stale).toContain("还没上线 1 条");
    expect(stale).toMatch(/class="[^"]*bg-amber-500\/10[^"]*" data-testid="okr-kai-requests"/);
    expect(render(report)).not.toMatch(/class="[^"]*bg-amber-500\/10[^"]*" data-testid="okr-kai-requests"/);
    const broken = { ...report.kaiRequests, state: "unparsed" as const, openCount: null, medianDays: null, items: [], note: "第一张表的表头和约定不一致" };
    expect(kaiRequestsSummary(broken)).toBe("数据不可用");
    const markup = render({ ...report, kaiRequests: broken });
    const o2 = goalBlock(markup, 1);
    expect(o2).toContain("数据不可用");
    expect(o2).toContain("第一张表的表头和约定不一致");
    expect(o2).not.toContain("看每一条");
    expect(o2).toMatch(/class="[^"]*bg-amber-500\/10[^"]*" data-testid="okr-kai-requests"/);
    expect(kaiRequestsSummary({ ...report.kaiRequests, medianDays: 2.5 })).toBe("还没上线 1 条 · 提出→上线中位 2.5 天");
  });

  it("opens each goal block with how much is done, before the utilization", () => {
    const markup = render(report);
    const o2 = goalBlock(markup, 1);
    expect(o2).toContain("完成了多少");
    expect(o2.indexOf('data-testid="goal-completion"')).toBeLessThan(o2.indexOf('data-testid="goal-team-utilization"'));
    expect(goalCompletionParts(report.goalCompletion.rows[1]!)).toEqual([
      { label: "指标", value: "到线 8 / 18" },
      { label: "单", value: "做完 / 接 81 / 101（非例行 57 / 77，例行 24 / 24）" },
      { label: "近 7 天", value: "做完 97、上线 18" },
      { label: "里程碑", value: "W1（11-30）9 / 12；W2（12-07）2 / 4" },
    ]);
    // O1 isn't measured by this dashboard and has no milestone list: both parts are left out.
    const o1 = goalBlock(markup, 0);
    expect(goalCompletionParts(report.goalCompletion.rows[0]!).map((part) => part.label)).toEqual(["单", "近 7 天"]);
    expect(o1).toContain("做完 / 接 53 / 63（非例行 52 / 62，例行 1 / 1）");
    expect(o1).not.toContain("到线");
    expect(o1).not.toContain("里程碑");
    expect(o1).not.toMatch(/class="[^"]*bg-amber-500\/10[^"]*" data-testid="goal-completion"/);
  });

  it("turns the done line yellow when stale, unreadable or missing the goal", () => {
    const stale = render({ ...report, goalCompletion: { ...report.goalCompletion, stale: true } });
    expect(goalBlock(stale, 1)).toContain("过期（超过 36h）");
    expect(goalBlock(stale, 1)).toContain("到线 8 / 18");
    expect(goalBlock(stale, 1)).toMatch(/class="[^"]*bg-amber-500\/10[^"]*" data-testid="goal-completion"/);

    const missing = render({
      ...report,
      goalCompletion: { ...report.goalCompletion, state: "missing", rows: [], note: "report 里还没有「目标完成度」块" },
    });
    expect(goalBlock(missing, 1)).toContain("数据不可用：report 里还没有「目标完成度」块");
    expect(goalBlock(missing, 1)).not.toContain("到线");
    expect(goalBlock(missing, 1)).toMatch(/class="[^"]*bg-amber-500\/10[^"]*" data-testid="goal-completion"/);

    const onlyO2 = render({ ...report, goalCompletion: { ...report.goalCompletion, rows: [report.goalCompletion.rows[1]!] } });
    expect(goalBlock(onlyO2, 0)).toContain("数据不可用：report 里没有这个目标");
    expect(goalBlock(onlyO2, 1)).toContain("到线 8 / 18");
  });

  it("leaves the line out when the server doesn't send it yet", () => {
    const { goalCompletion: _omitted, ...older } = report;
    const markup = render(older as OkrProgressReport);
    expect(markup).not.toContain("完成了多少");
    expect(goalBlock(markup, 1)).toContain("13/16");
  });
});
