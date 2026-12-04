// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issuesApi } from "../api/issues";
import { useIssueFacetList } from "./useIssueFacetList";
import type { IssueFacetFilters } from "../lib/issue-facet-filters";

vi.mock("../api/issues", () => ({ issuesApi: { listCompact: vi.fn() } }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await act(() => root.unmount()); vi.resetAllMocks(); });

async function mount(facets: IssueFacetFilters, company = "company-a") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(document.createElement("div")); roots.push(root);
  let latest!: ReturnType<typeof useIssueFacetList>;
  function Harness({ value, companyId }: { value: IssueFacetFilters; companyId: string }) {
    latest = useIssueFacetList(companyId, value, { includeAgentCreatedTasks: true, q: "needle" }, !!(value.labels.length || value.projects.length));
    return null;
  }
  const render = async (value = facets, companyId = company) => act(async () => {
    root.render(<QueryClientProvider client={client}><Harness value={value} companyId={companyId} /></QueryClientProvider>);
  });
  await render();
  const settled = async () => { await act(async () => { await vi.waitFor(() => expect(latest.isFetching).toBe(false)); }); };
  return { get: () => latest, render, settled };
}

describe("remote task facets", () => {
  it("paginates every match, unions labels without duplicates, intersects project and preserves search", async () => {
    vi.mocked(issuesApi.listCompact).mockImplementation(async (_company, filters) => {
      if (filters?.labelId === "b") return [{ id: "match-0" }] as never;
      if (filters?.offset === 100) return [{ id: "older-match" }] as never;
      return Array.from({ length: 100 }, (_, index) => ({ id: `match-${index}` })) as never;
    });
    const hook = await mount({ labels: ["a", "b"], projects: ["project"] });
    await hook.settled();
    expect(hook.get().issues).toHaveLength(100);
    expect(hook.get().hasNextPage).toBe(true);
    await act(async () => { await hook.get().fetchNextPage(); });
    await act(async () => { await vi.waitFor(() => expect(hook.get().issues).toHaveLength(101)); });
    expect(hook.get().issues.at(-1)?.id).toBe("older-match");
    expect(hook.get().hasNextPage).toBe(false);
    expect(issuesApi.listCompact).toHaveBeenCalledTimes(3);
    for (const [company, filters, options] of vi.mocked(issuesApi.listCompact).mock.calls) {
      expect(company).toBe("company-a");
      expect(filters).toMatchObject({ projectId: "project", q: "needle", includeAgentCreatedTasks: true });
      expect(options?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("changes query on navigation/company switch and disables fetching when cleared", async () => {
    vi.mocked(issuesApi.listCompact).mockImplementation(async (company, filters) => [{ id: `${company}:${filters?.labelId}` }] as never);
    const hook = await mount({ labels: ["a"], projects: [] }); await hook.settled();
    expect(hook.get().issues[0].id).toBe("company-a:a");
    await hook.render({ labels: ["b"], projects: [] }); await hook.settled();
    expect(hook.get().issues[0].id).toBe("company-a:b");
    await hook.render({ labels: ["b"], projects: [] }, "company-b"); await hook.settled();
    expect(hook.get().issues[0].id).toBe("company-b:b");
    await hook.render({ labels: [], projects: [] });
    expect(hook.get().issues).toEqual([]);
    expect(issuesApi.listCompact).toHaveBeenCalledTimes(3);
  });

  it("surfaces a failed facet instead of presenting partial results as complete", async () => {
    vi.mocked(issuesApi.listCompact).mockRejectedValue(new Error("Could not load tasks"));
    const hook = await mount({ labels: ["a"], projects: [] }); await hook.settled();
    expect(hook.get().error?.message).toBe("Could not load tasks");
    expect(hook.get().issues).toEqual([]);
  });
});
