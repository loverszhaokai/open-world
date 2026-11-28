// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { TeamUtilizationDay, TeamUtilizationReport } from "@paperclipai/shared";
import { TeamUtilizationCard, teamUtilizationHeadline } from "./TeamUtilizationCard";
import { queryKeys } from "@/lib/queryKeys";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", companies: [], selectedCompany: null }),
}));

function day(date: string, activeAgents: number, partial = false): TeamUtilizationDay {
  const ratePercent = Math.round((activeAgents / 59) * 1000) / 10;
  return {
    date, since: `${date}T02:00:00.000Z`, until: `${date}T02:00:00.000Z`, partial,
    activeAgents, rosterAgents: 59, ratePercent, activeRatePass: ratePercent >= 30,
  };
}

const failing: TeamUtilizationReport = {
  generatedAt: "2026-11-25T12:00:00.000Z",
  thresholds: { activeRatePercent: 30, stuckBlockedHours: 24, dayStartHourUtc: 2 },
  today: day("2026-11-25", 8, true),
  days: [day("2026-11-24", 21), day("2026-11-25", 8, true)],
  stuck: [{ id: "i-170", identifier: "PEN-170", title: "Retry budget exhausted", blockedHours: 66 }],
  agentsWithOpenWork: 21,
  rosterAgents: 59,
  lines: [{ headAgentId: "coo", headName: "COO", activeAgents: 3, rosterAgents: 33, ratePercent: 9.1 }],
  pass: false,
  gaps: ["A 差 10 个 agent", "B 有 1 张卡死单"],
};

function render(report: TeamUtilizationReport) {
  const client = new QueryClient();
  client.setQueryData(queryKeys.teamUtilization("company-1"), report);
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <TeamUtilizationCard companyId="company-1" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  client.clear();
  return markup;
}

describe("TeamUtilizationCard", () => {
  it("leads with the verdict and what's missing", () => {
    expect(teamUtilizationHeadline(failing)).toBe("今天：不及格 · 差在：A 差 10 个 agent；B 有 1 张卡死单");
    expect(teamUtilizationHeadline({ ...failing, pass: true, gaps: [] })).toBe("今天：及格");
  });

  it("shows all four numbers and links each stuck ticket", () => {
    const markup = render(failing);
    expect(markup).toContain('id="team-utilization"');
    expect(markup).toContain("13.6%");
    expect(markup).toContain("8/59");
    expect(markup).toContain('href="/issues/PEN-170"');
    expect(markup).toContain("21");
    expect(markup).toContain("COO");
    expect(markup).toContain("3/33");
  });
});
