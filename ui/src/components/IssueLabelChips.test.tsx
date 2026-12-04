// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IssueLabel } from "@paperclipai/shared";
import { IssueLabelChips } from "./IssueLabelChips";
import { IssueFacetSummary } from "./IssueFacetSummary";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: ReactNode } & ComponentProps<"a">) => <a href={to} {...props}>{children}</a>,
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
afterEach(async () => { await act(() => root?.unmount()); });
const labels = [{ id: "label-a", name: "Dialog", color: "var(--foreground)" }] as IssueLabel[];

describe("clickable task labels", () => {
  it("links detail labels to All tasks and stops the enclosing row click", async () => {
    const rowClick = vi.fn(); root = createRoot(container);
    await act(() => root.render(<div onClick={rowClick}><IssueLabelChips labels={labels} /></div>));
    const link = container.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("/issues?view=all&labelId=label-a");
    expect(link.textContent).toBe("Dialog");
    await act(() => link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
    expect(rowClick).not.toHaveBeenCalled();
  });
  it("updates an existing collection without navigating to the task", async () => {
    const select = vi.fn(); root = createRoot(container);
    await act(() => root.render(<IssueLabelChips labels={labels} onSelect={select} />));
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(() => container.querySelector("a")!.dispatchEvent(click));
    expect(click.defaultPrevented).toBe(true);
    expect(select).toHaveBeenCalledWith("label-a");
  });
  it("bounds detail labels and reveals the remaining filter links", async () => {
    root = createRoot(container);
    const manyLabels = Array.from({ length: 6 }, (_, index) => ({ ...labels[0], id: `label-${index}`, name: `Label ${index}` }));
    await act(() => root.render(<IssueLabelChips labels={manyLabels} maxVisible={4} />));
    expect(container.querySelectorAll("a")).toHaveLength(4);
    await act(() => container.querySelector<HTMLButtonElement>('[aria-label="Show 2 more labels"]')!.click());
    expect(container.querySelectorAll("a")).toHaveLength(6);
    expect(container.querySelector("button")).toBeNull();
  });
  it("removes one active facet or clears both", async () => {
    const change = vi.fn(); root = createRoot(container);
    await act(() => root.render(<IssueFacetSummary filters={{ labels: ["label-a"], projects: ["p"] }} labels={labels} projects={[{ id: "p", name: "Project" }]} onChange={change} />));
    await act(() => container.querySelector<HTMLButtonElement>('[aria-label="Remove filter Label: Dialog"]')!.click());
    expect(change).toHaveBeenLastCalledWith({ labels: [] });
    await act(() => Array.from(container.querySelectorAll("button")).at(-1)!.click());
    expect(change).toHaveBeenLastCalledWith({ labels: [], projects: [] });
  });
});
