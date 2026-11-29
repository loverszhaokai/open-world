// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { OkrProgressReport } from "@paperclipai/shared";
import { OkrProgressCard, okrReadAtLabel, pickColumns } from "./OkrProgressCard";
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
  objectives: [{
    key: "O1", id: "g-o1", title: "26Q4 O1 · Q4 买量增长", status: "active", ownerAgentId: null, ownerName: null,
    keyResults: [{ id: "g-kr2", title: "KR2 · 预算调整", status: "active", ownerAgentId: "a-1", ownerName: "HoPG" }],
  }],
};

function render(data: OkrProgressReport) {
  const client = new QueryClient();
  client.setQueryData(queryKeys.okrProgress("company-1"), data);
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <OkrProgressCard companyId="company-1" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  client.clear();
  return markup;
}

describe("OkrProgressCard", () => {
  it("formats the reading time and keeps only the dashboard columns", () => {
    expect(okrReadAtLabel("2026-11-29T07:00:00.000Z")).toBe("11-29 07:00 UTC");
    expect(okrReadAtLabel(null)).toBe("读数日期未知");
    expect(pickColumns(report.o2.main!, ["#", "指标", "本期", "对比"]).headers)
      .toEqual(["#", "指标", "本期", "对比", "12-22 目标"]);
  });

  it("shows O2 numbers with their reading date, a link for the missing O1 doc, and the goal tree", () => {
    const markup = render(report);
    expect(markup).toContain('id="okr-progress"');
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
