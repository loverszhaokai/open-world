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
import { GoalProgressCard, goalProgressHeadline, goalTag, okrReadAtLabel, pickColumns } from "./GoalProgressCard";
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
});
