// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { MyPending } from "./MyPending";
import { ThemeProvider } from "../context/ThemeContext";
import { TooltipProvider } from "../components/ui/tooltip";
import { pendingRequestConfirmationInteraction } from "../fixtures/issueThreadInteractionFixtures";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  accept: vi.fn(),
  reject: vi.fn(),
  dismiss: vi.fn(),
  listInteractions: vi.fn(),
}));
vi.mock("../api/client", () => ({ api: { get: mocks.get }, ApiError: class extends Error {} }));
vi.mock("../api/issues", () => ({
  issuesApi: {
    listInteractions: mocks.listInteractions,
    acceptInteraction: mocks.accept,
    rejectInteraction: mocks.reject,
    dismissInteraction: mocks.dismiss,
    respondToInteraction: vi.fn(),
    submitInteractionVerdicts: vi.fn(),
  },
}));
vi.mock("../context/CompanyContext", async (orig) => ({
  ...(await orig<typeof import("../context/CompanyContext")>()),
  useCompany: () => ({ selectedCompanyId: "c1" }),
  useOptionalCompany: () => null,
}));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));

const card = { ...pendingRequestConfirmationInteraction, id: "i1" };
const rows = [
  { id: "i1", kind: "request_confirmation", title: "t1", summary: null, waitingHours: 80, issue: { id: "iss1", identifier: "PEN-1", title: "one", status: "todo" } },
  { id: "i2", kind: "connection_intent", title: "t2", summary: null, waitingHours: 5, issue: { id: "iss2", identifier: "PEN-2", title: "two", status: "todo" } },
  { id: "i3", kind: "request_confirmation", title: "t3", summary: null, waitingHours: 10, issue: { id: "iss1", identifier: "PEN-1", title: "one", status: "todo" } },
];

let container: HTMLDivElement | null = null;
afterEach(() => { container?.remove(); container = null; vi.clearAllMocks(); });

async function mount(ui: ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    createRoot(container!).render(
      <QueryClientProvider client={qc}><ThemeProvider><TooltipProvider><MemoryRouter>{ui}</MemoryRouter></TooltipProvider></ThemeProvider></QueryClientProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };

describe("MyPending", () => {
  it("lists all cards oldest-first, stages ignore, submits once, keeps failures", async () => {
    mocks.get.mockResolvedValue({ total: 3, items: rows });
    mocks.listInteractions.mockImplementation(async (id: string) =>
      id === "iss1" ? [card, { ...card, id: "i3" }] : [],
    );
    mocks.dismiss.mockResolvedValue({});
    mocks.reject.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("boom"));
    await mount(<MyPending />);

    const cards = [...container!.querySelectorAll('[data-testid="my-pending-card"]')];
    expect(cards.length).toBe(3);
    expect(cards[0].textContent).toContain("已等 80h（>72h）");
    expect(cards[1].textContent).toContain("已等 10h"); // sorted by wait desc
    expect(cards[2].textContent).toContain("去单里处理");

    const submit = container!.querySelector('[data-testid="submit-all"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    for (const idx of [0, 1]) {
      const ignore = [...cards[idx].querySelectorAll("button")].find((b) => b.textContent?.includes("忽略"))!;
      await click(ignore);
    }
    expect(submit.textContent).toBe("提交 2 张");
    await click(submit);
    expect(mocks.reject).toHaveBeenCalledTimes(2);
    expect(mocks.reject.mock.calls[0].slice(0, 2)).toEqual(["iss1", "i1"]);
    // first succeeded -> gone; second failed -> stays with error, still staged
    expect(container!.querySelectorAll('[data-testid="my-pending-card"]').length).toBe(2);
    expect(container!.querySelector('[data-testid="card-error"]')?.textContent).toContain("boom");
    expect(submit.textContent).toBe("提交 1 张");
  });
});
