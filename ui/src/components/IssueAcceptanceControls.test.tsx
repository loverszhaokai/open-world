// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueAcceptanceControls } from "./IssueAcceptanceControls";

const mockIssuesApi = vi.hoisted(() => ({
  accept: vi.fn(),
  revokeAcceptance: vi.fn(),
  markSeen: vi.fn(),
  unmarkSeen: vi.fn(),
}));

vi.mock("../api/issues", () => ({ issuesApi: mockIssuesApi }));
vi.mock("../context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const baseIssue = {
  id: "issue-1",
  identifier: "ACME-1",
  companyId: "company-1",
  status: "done" as const,
  acceptedAt: null,
  mySeenAt: null,
};

describe("IssueAcceptanceControls", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    for (const fn of Object.values(mockIssuesApi)) fn.mockReset().mockResolvedValue({});
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
  });

  function render(issue: Partial<typeof baseIssue> & Record<string, unknown> = {}) {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    flushSync(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <IssueAcceptanceControls issue={{ ...baseIssue, ...issue } as never} />
        </QueryClientProvider>,
      ),
    );
  }

  function button(label: string) {
    const match = [...container.querySelectorAll("button")].find((el) => el.textContent?.includes(label));
    if (!match) throw new Error(`button ${label} not found`);
    return match;
  }

  it("accepts a done issue and marks it seen via explicit clicks", async () => {
    render();
    button("接受").click();
    button("看完").click();
    await vi.waitFor(() => {
      expect(mockIssuesApi.accept).toHaveBeenCalledWith("issue-1");
      expect(mockIssuesApi.markSeen).toHaveBeenCalledWith("issue-1");
    });
  });

  it("revokes when already accepted and unmarks when already seen", async () => {
    render({ acceptedAt: "2026-11-24T00:00:00Z", mySeenAt: "2026-11-24T00:00:00Z" } as never);
    button("已接受").click();
    button("已看完").click();
    await vi.waitFor(() => {
      expect(mockIssuesApi.revokeAcceptance).toHaveBeenCalledWith("issue-1");
      expect(mockIssuesApi.unmarkSeen).toHaveBeenCalledWith("issue-1");
    });
  });

  it("hides the accept button for undelivered work", () => {
    render({ status: "in_progress" } as never);
    expect(container.textContent).not.toContain("接受");
    expect(container.textContent).toContain("看完");
  });
});
