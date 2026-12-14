// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { ReleaseTrainIssueStatus } from "@paperclipai/shared";
import { IssueReleaseTrainLine, IssueReleaseTrainLineView, issueTrainHeadline, utcLabel } from "./IssueReleaseTrainLine";
import { queryKeys } from "@/lib/queryKeys";

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", companies: [], selectedCompany: null }),
}));

const now = new Date("2026-11-30T03:00:00Z");
const status = (overrides: Partial<ReleaseTrainIssueStatus> = {}): ReleaseTrainIssueStatus => ({
  available: true, generatedAt: now.toISOString(), identifier: "PEN-256", state: "none",
  version: null, departsAt: null, deployedAt: null, commit: null, head: "de018e9972", redline: [],
  queueSlot: null, needs: [], note: null, unverified: false, lastDeferred: null, rollCallFrom: "pc-2026.11.30-00",
  ...overrides,
});

function render(node: React.ReactNode, client = new QueryClient()) {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("issueTrainHeadline", () => {
  it.each(["shipped", "scheduled"] as const)("labels recovery for %s", (state) => {
    const headline = issueTrainHeadline(status({ state, kind: "recovery", version: "pc-2026.12.04-04", departsAt: "2026-12-04T04:00:00Z" }), now);
    expect(headline).toContain("（恢复班）");
    expect(headline).not.toContain("加开班");
  });
  it("says which train it shipped on, which one it is expected on, or that it isn't on one", () => {
    expect(utcLabel("2026-12-01T08:00:00.000Z")).toBe("12-01 08:00 UTC");
    expect(issueTrainHeadline(status({
      state: "shipped", version: "pc-2026.11.30-00", departsAt: "2026-11-30T00:00:00.000Z", deployedAt: "2026-11-30T00:24:00.000Z",
    }), now)).toBe("已上线：pc-2026.11.30-00（11-30 00:24 UTC）");
    expect(issueTrainHeadline(status({ state: "shipped" }), now)).toBe("已上线");
    expect(issueTrainHeadline(status({
      state: "scheduled", version: "pc-2026.11.30-08", departsAt: "2026-11-30T08:00:00.000Z",
    }), now)).toBe("预计上 pc-2026.11.30-08（11-30 08:00 UTC，5h 后）");
    expect(issueTrainHeadline(status({ state: "blocked" }), now)).toBe("没排上");
    // PEN-1881：加开班（PEN-473）标出来，固定班不标。
    expect(issueTrainHeadline(status({
      state: "shipped", version: "pc-2026.12.11-20", departsAt: "2026-12-11T20:00:00.000Z", deployedAt: "2026-12-11T20:23:00.000Z",
    }), now)).toBe("已上线：pc-2026.12.11-20（加开班）（12-11 20:23 UTC）");
    expect(issueTrainHeadline(status({
      state: "shipped", version: "pc-2026.12.11-17", departsAt: "2026-12-11T17:00:00.000Z", deployedAt: "2026-12-11T17:21:00.000Z",
    }), now)).toBe("已上线：pc-2026.12.11-17（12-11 17:21 UTC）");
    expect(issueTrainHeadline(status({ state: "not_queued" }), now)).toBe("没排车");
    expect(issueTrainHeadline(status({ state: "waiting" }), now)).toBe("排队中");
    expect(issueTrainHeadline(status(), now)).toBeNull();
  });
});

describe("IssueReleaseTrainLineView", () => {
  it("shows the forecast with the reason it was moved and the last deferral", () => {
    const markup = render(
      <IssueReleaseTrainLineView
        now={now}
        status={status({
          state: "scheduled", version: "pc-2026.11.30-08", departsAt: "2026-11-30T08:00:00.000Z",
          queueSlot: "pc-2026.11.29-16", note: "QUEUE 写的是 pc-2026.11.29-16，那班已过或排满，顺延",
          lastDeferred: { version: "pc-2026.11.29-16", departsAt: "2026-11-29T16:00:00.000Z", reason: "本班是红线项 PEN-154 单独一班" },
        })}
      />,
    );
    expect(markup).toContain("预计上 pc-2026.11.30-08（11-30 08:00 UTC，5h 后）");
    expect(markup).toContain("那班已过或排满，顺延");
    expect(markup).toContain("顺延：本班是红线项 PEN-154 单独一班");
    expect(markup).toContain('href="/dashboard#release-train"');
  });

  it("shows why it isn't on a train, in train_lib's words", () => {
    const markup = render(
      <IssueReleaseTrainLineView now={now} status={status({ state: "blocked", redline: ["auth", "migration"], note: "缺 APPROVED df306ff09a" })} />,
    );
    expect(markup).toContain("没排上");
    expect(markup).toContain("红线 auth/migration");
    expect(markup).toContain("缺 APPROVED df306ff09a");
  });

  it("shows the commit once shipped and drops the old deferral", () => {
    const markup = render(
      <IssueReleaseTrainLineView
        now={now}
        status={status({
          state: "shipped", version: "pc-2026.11.30-00", departsAt: "2026-11-30T00:00:00.000Z",
          deployedAt: "2026-11-30T00:24:00.000Z", commit: "0175aa608e",
          lastDeferred: { version: "pc-2026.11.29-16", departsAt: "2026-11-29T16:00:00.000Z", reason: "x" },
        })}
      />,
    );
    expect(markup).toContain("0175aa608e");
    expect(markup).not.toContain("顺延");
  });

  it("renders nothing for a ticket the train hasn't seen or another company's", () => {
    expect(render(<IssueReleaseTrainLineView now={now} status={status()} />)).toBe("");
    expect(render(<IssueReleaseTrainLineView now={now} status={status({ available: false, state: "scheduled" })} />)).toBe("");
    const client = new QueryClient();
    client.setQueryData(queryKeys.releaseTrainIssue("company-1", "PEN-1"), status({ identifier: "PEN-1" }));
    expect(render(<IssueReleaseTrainLine companyId="company-1" identifier="PEN-1" />, client)).toBe("");
  });
});
