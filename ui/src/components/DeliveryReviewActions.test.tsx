// @vitest-environment jsdom

import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { AnchorHTMLAttributes, ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttentionDeliveryDetail } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";
import { ToastProvider, useToastState } from "../context/ToastContext";
import { DeliveryReviewActions } from "./DeliveryReviewActions";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

vi.mock("../api/issues", () => ({
  issuesApi: {
    update: vi.fn(() => Promise.resolve({})),
    addComment: vi.fn(() => Promise.resolve({})),
  },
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

function ToastTitles() {
  const toasts = useToastState();
  return <ul data-testid="toasts">{toasts.map((toast) => <li key={toast.id}>{toast.title}</li>)}</ul>;
}

function render(element: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root?.render(
      <ToastProvider>
        <QueryClientProvider client={client}>{element}</QueryClientProvider>
        <ToastTitles />
      </ToastProvider>,
    ),
  );
  return container;
}

function detail(overrides: Partial<AttentionDeliveryDetail> = {}): AttentionDeliveryDetail {
  return {
    kind: "delivery",
    conclusionLines: ["方案 B 更好。"],
    keyNumbers: ["CTR +12%"],
    document: {
      key: "report",
      title: "Report",
      href: "/PEN/issues/PEN-1#document-report",
      source: "linked_in_comment",
      documentCount: 2,
    },
    missing: [],
    deliveredByAgentId: "agent-1",
    deliveredByAgentName: "Worker",
    reviewerAgentId: null,
    reviewerAgentName: null,
    inReviewSince: "2026-07-01T00:00:00Z",
    waitingSince: "2026-07-01T00:00:00Z",
    overdue: true,
    images: [],
    ...overrides,
  };
}

function button(el: HTMLElement, testId: string) {
  return el.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
}

function typeNote(el: HTMLElement, value: string) {
  const textarea = el.querySelector<HTMLTextAreaElement>('[data-testid="delivery-note"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("DeliveryReviewActions", () => {
  it("shows the summary, the overdue flag, and the document link", () => {
    const el = render(<DeliveryReviewActions issueId="i1" companyId="c1" detail={detail()} />);
    const summary = el.querySelector('[data-testid="delivery-summary"]')!;
    expect(summary.textContent).toContain("方案 B 更好。");
    expect(summary.textContent).toContain("CTR +12%");
    expect(summary.querySelector("a")?.getAttribute("href")).toBe("/PEN/issues/PEN-1#document-report");
    // The pick is explained, so a multi-document issue never silently opens another one (PEN-1297).
    expect(summary.querySelector('[data-testid="delivery-document"]')?.textContent).toContain("交付评论指定 · 共 2 份文档");
    expect(el.querySelector('[data-testid="delivery-overdue"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="delivery-missing"]')).toBeNull();
  });

  it("flags a missing summary without blocking acceptance", async () => {
    const el = render(
      <DeliveryReviewActions
        issueId="i1"
        companyId="c1"
        detail={detail({ conclusionLines: [], keyNumbers: [], document: null, missing: ["conclusion", "numbers", "document"] })}
      />,
    );
    expect(el.querySelector('[data-testid="delivery-missing"]')?.textContent).toBe("缺交付摘要：结论、关键数字、文档链接");
    expect(button(el, "delivery-accept").disabled).toBe(false);
    act(() => button(el, "delivery-accept").click());
    await flush();
    expect(issuesApi.update).toHaveBeenCalledWith("i1", { status: "done" });
  });

  it("requires a note to follow up, then posts it as a comment", async () => {
    const el = render(<DeliveryReviewActions issueId="i1" companyId="c1" detail={detail()} />);
    expect(button(el, "delivery-follow-up").disabled).toBe(true);
    typeNote(el, "  这个 +12% 是哪天的？ ");
    expect(button(el, "delivery-follow-up").disabled).toBe(false);
    act(() => button(el, "delivery-follow-up").click());
    await flush();
    expect(issuesApi.addComment).toHaveBeenCalledWith("i1", "这个 +12% 是哪天的？");
    expect(issuesApi.update).not.toHaveBeenCalled();
  });

  it("words the 通过 toast from the status the server returned", async () => {
    vi.mocked(issuesApi.update).mockResolvedValueOnce({ status: "in_review" } as never);
    const el = render(<DeliveryReviewActions issueId="i1" companyId="c1" detail={detail()} />);
    act(() => button(el, "delivery-accept").click());
    await flush();
    await flush();
    const toasts = el.querySelector('[data-testid="toasts"]')!.textContent;
    expect(toasts).toContain("已进入审查阶段");
    expect(toasts).not.toContain("marked done");
  });

  it("says marked done only when the issue is done", async () => {
    vi.mocked(issuesApi.update).mockResolvedValueOnce({ status: "done" } as never);
    const el = render(<DeliveryReviewActions issueId="i1" companyId="c1" detail={detail()} />);
    act(() => button(el, "delivery-accept").click());
    await flush();
    await flush();
    expect(el.querySelector('[data-testid="toasts"]')!.textContent).toContain("marked done");
  });

  it("disables 通过 while an agent reviewer owns the execution stage", () => {
    const el = render(
      <DeliveryReviewActions
        issueId="i1"
        companyId="c1"
        detail={detail({ reviewerAgentId: "agent-2", reviewerAgentName: "Reviewer" })}
      />,
    );
    expect(button(el, "delivery-accept").disabled).toBe(true);
    expect(button(el, "delivery-accept").title).toContain("Reviewer");
  });
});
