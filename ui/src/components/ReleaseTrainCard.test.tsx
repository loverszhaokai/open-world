// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { ReleaseTrainReport, ReleaseTrainTicket } from "@paperclipai/shared";
import { ReleaseTrainCard, ReleaseTrainView, departsInLabel, sortTickets, trainLabel } from "./ReleaseTrainCard";
import { queryKeys } from "@/lib/queryKeys";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", companies: [], selectedCompany: null }),
}));

const ticket = (identifier: string, overrides: Partial<ReleaseTrainTicket> = {}): ReleaseTrainTicket => ({
  identifier, issueId: `id-${identifier}`, title: `title ${identifier}`, status: "in_review",
  head: "abcdef0123", redline: [], queueSlot: null, needs: [], state: "scheduled",
  version: null, departsAt: null, note: null, unverified: false, ...overrides,
});

const report: ReleaseTrainReport = {
  available: true,
  generatedAt: "2026-11-30T00:40:00.000Z",
  maxPerSlot: 2,
  horizonSlots: 9,
  rollCallFrom: "pc-2026.11.30-00",
  nextTrain: {
    version: "pc-2026.11.30-08", departsAt: "2026-11-30T08:00:00.000Z", running: false, redline: false,
    tickets: ["ACME-256", "ACME-162"],
  },
  upcoming: [
    { version: "pc-2026.11.30-08", departsAt: "2026-11-30T08:00:00.000Z", running: false, redline: false, tickets: ["ACME-256", "ACME-162"] },
    { version: "pc-2026.11.30-17", departsAt: "2026-11-30T17:00:00.000Z", running: false, redline: true, tickets: ["ACME-183"] },
    { version: "pc-2026.12.01-00", departsAt: "2026-12-01T00:00:00.000Z", running: false, redline: false, tickets: [] },
  ],
  tickets: [
    ticket("ACME-247", { state: "blocked", note: "缺 APPROVED df306ff09a", redline: ["auth", "migration"] }),
    ticket("ACME-183", { version: "pc-2026.11.30-17", redline: ["auth"] }),
    ticket("ACME-256", { version: "pc-2026.11.30-08" }),
  ],
  recentTrains: [
    { version: "pc-2026.11.30-00", departsAt: "2026-11-30T00:00:00.000Z", outcome: "shipped", tickets: ["ACME-246"], deployedAt: "2026-11-30T00:24:00.000Z", commit: "0175aa608e", reason: null, deferred: [] },
    { version: "pc-2026.11.28-08", departsAt: "2026-11-28T08:00:00.000Z", outcome: "empty", tickets: [], deployedAt: null, commit: null, reason: "候选都被顺延：ACME-246: 红线 migration，08 班不带", deferred: [{ issue: "ACME-246", reason: "红线 migration，08 班不带" }] },
  ],
};

describe("release train helpers", () => {
  it("labels trains and departures", () => {
    expect(trainLabel("pc-2026.12.01-08")).toBe("12-01 08");
    const now = new Date("2026-11-30T04:40:00Z");
    expect(departsInLabel("2026-11-30T08:00:00Z", now)).toBe("3h20m 后");
    expect(departsInLabel("2026-11-30T04:28:00Z", now)).toBe("12m 前");
    expect(departsInLabel("2026-11-30T00:00:00Z", now, true)).toBe("进行中");
  });

  it("lists scheduled tickets by train before the stuck ones", () => {
    expect(sortTickets(report.tickets).map((t) => t.identifier)).toEqual(["ACME-256", "ACME-183", "ACME-247"]);
  });
});

describe("ReleaseTrainView", () => {
  it("shows the next train, the forecast per ticket and why recent trains ran empty", () => {
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ReleaseTrainView report={report} now={new Date("2026-11-30T00:40:00Z")} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(markup).toContain("下一班 <span class=\"font-mono\">pc-2026.11.30-08</span>");
    expect(markup).toContain("7h20m 后");
    expect(markup).toContain("已满 2 张");
    expect(markup).toContain('href="/issues/ACME-256"');
    expect(markup).toContain("红线 auth");
    expect(markup).toContain("缺 APPROVED df306ff09a");
    expect(markup).toContain("已审未上线 3 张");
    expect(markup).toContain("候选都被顺延：ACME-246: 红线 migration，08 班不带");
    expect(markup).toContain("0175aa608e");
    expect(markup).toContain("审批状态取自 pc-2026.11.30-00 点名");
    expect(markup).toContain("17 UTC 红线专班，一班一张");
  });

  it("renders nothing when the company has no release train", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.releaseTrain("company-1"), { ...report, available: false });
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ReleaseTrainCard companyId="company-1" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(markup).toBe("");
  });
});
