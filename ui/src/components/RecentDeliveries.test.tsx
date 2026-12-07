// @vitest-environment jsdom

import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { AnchorHTMLAttributes, ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttentionRecentDeliveriesPage, AttentionRecentDelivery } from "@paperclipai/shared";
import { attentionApi } from "../api/attention";
import { RecentDeliveries, RECENT_DELIVERIES_PAGE_SIZE } from "./RecentDeliveries";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

vi.mock("../api/attention", () => ({
  attentionApi: { recentDeliveries: vi.fn() },
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function act<T>(cb: () => T): T {
  let result: T | undefined;
  flushSync(() => {
    result = cb();
  });
  return result as T;
}

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

function render(element: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => root?.render(<QueryClientProvider client={client}>{element}</QueryClientProvider>));
  return container;
}

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function delivery(n: number): AttentionRecentDelivery {
  return {
    issueId: `issue-${n}`,
    identifier: `PEN-${n}`,
    title: `Delivery ${n}`,
    href: `/PEN/issues/PEN-${n}`,
    completedAt: "2026-12-06T10:00:00.000Z",
    deliveredByAgentId: "agent-1",
    deliveredByAgentName: "Worker",
    assigneeUserId: null,
    document: {
      key: "report",
      title: "Report",
      href: `/PEN/issues/PEN-${n}#document-report`,
      source: "linked_in_comment",
      documentCount: 1,
    },
  };
}

function page(items: AttentionRecentDelivery[], nextCursor: string | null): AttentionRecentDeliveriesPage {
  return { companyId: "c1", items, nextCursor };
}

describe("RecentDeliveries (PEN-1297)", () => {
  it("lists done deliveries with a direct document link and no decision verbs", async () => {
    vi.mocked(attentionApi.recentDeliveries).mockResolvedValueOnce(page([delivery(834), delivery(912)], null));
    const el = render(<RecentDeliveries companyId="c1" />);
    await settle();

    expect(attentionApi.recentDeliveries).toHaveBeenCalledWith("c1", {
      q: undefined,
      cursor: undefined,
      limit: RECENT_DELIVERIES_PAGE_SIZE,
    });
    expect(el.textContent).toContain("最近交付 (2)");
    const rows = el.querySelectorAll('[data-testid="recent-delivery"]');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector('[data-testid="delivery-document"] a')?.getAttribute("href"))
      .toBe("/PEN/issues/PEN-834#document-report");
    // History only: no 通过 / Approve anywhere in the section.
    const buttons = [...el.querySelectorAll('[data-testid="recent-deliveries"] button')].map((b) => b.textContent);
    expect(buttons).toEqual([]);
  });

  it("pages with 查看更多 and keeps earlier rows", async () => {
    vi.mocked(attentionApi.recentDeliveries)
      .mockResolvedValueOnce(page([delivery(1)], "cursor-1"))
      .mockResolvedValueOnce(page([delivery(2)], null));
    const el = render(<RecentDeliveries companyId="c1" />);
    await settle();
    expect(el.textContent).toContain("最近交付 (1+)");

    const more = el.querySelector<HTMLButtonElement>('[data-testid="recent-deliveries-more"]')!;
    act(() => more.click());
    await settle();

    expect(attentionApi.recentDeliveries).toHaveBeenLastCalledWith("c1", {
      q: undefined,
      cursor: "cursor-1",
      limit: RECENT_DELIVERIES_PAGE_SIZE,
    });
    expect(el.querySelectorAll('[data-testid="recent-delivery"]')).toHaveLength(2);
    expect(el.querySelector('[data-testid="recent-deliveries-more"]')).toBeNull();
  });

  it("searches history beyond the loaded window", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(attentionApi.recentDeliveries)
        .mockResolvedValueOnce(page([delivery(1)], "cursor-1"))
        .mockResolvedValueOnce(page([delivery(131)], null));
      const el = render(<RecentDeliveries companyId="c1" />);
      await settle();

      const input = el.querySelector<HTMLInputElement>('input[aria-label="搜索历史交付"]')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      act(() => {
        setter.call(input, " PEN-131 ");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        vi.advanceTimersByTime(400);
      });
      await settle();

      expect(attentionApi.recentDeliveries).toHaveBeenLastCalledWith("c1", {
        q: "PEN-131",
        cursor: undefined,
        limit: RECENT_DELIVERIES_PAGE_SIZE,
      });
      expect(el.querySelector('[data-testid="recent-delivery"]')?.getAttribute("data-issue-id")).toBe("issue-131");
    } finally {
      vi.useRealTimers();
    }
  });
});
