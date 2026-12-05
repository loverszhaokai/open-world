import { describe, expect, it } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { includeIssueHierarchyContext, planIssueHierarchyChunks, withholdUnplacedSubtasks } from "./issue-hierarchy-context";

const task = (id: string, parentId: string | null = null) => ({ id, parentId, companyId: "company" } as Issue);

describe("task hierarchy context", () => {
  it("retains ancestors and descendants without promoting siblings or orphans", () => {
    const match = task("human", "agent-parent");
    const context = [task("agent-parent", "grandparent"), task("grandparent"), task("agent-child", "human"), task("grandchild", "agent-child"), task("unrelated"), task("orphan", "missing"), task("sibling", "agent-parent")];
    expect(includeIssueHierarchyContext([match], context).map((issue) => issue.id)).toEqual([
      "human", "agent-parent", "grandparent", "agent-child", "grandchild",
    ]);
    expect(includeIssueHierarchyContext([], context)).toEqual([]);
  });
  it("can keep ancestors only, so filtered-out sub-tasks are not re-added", () => {
    const match = task("human", "parent");
    const context = [task("parent", "grandparent"), task("grandparent"), task("hidden-child", "human")];
    expect(includeIssueHierarchyContext([match], context, { descendants: false }).map((issue) => issue.id)).toEqual([
      "human", "parent", "grandparent",
    ]);
  });
  it("deduplicates matches and terminates cycles", () => {
    const match = task("human", "parent");
    expect(includeIssueHierarchyContext([match], [match, task("parent", "human")]).map((issue) => issue.id)).toEqual(["human", "parent"]);
  });
});

describe("withholding unplaced sub-tasks", () => {
  const ids = (issues: Issue[]) => issues.map((issue) => issue.id);
  it("holds back a sub-task whose parent is missing until its context is covered", () => {
    const items = [task("root"), task("orphan", "missing"), task("orphan-child", "orphan"), task("placed", "root")];
    expect(ids(withholdUnplacedSubtasks(items, new Set()))).toEqual(["root", "placed"]);
    expect(ids(withholdUnplacedSubtasks(items, new Set(["orphan"])))).toEqual(["root", "orphan", "orphan-child", "placed"]);
  });
  it("terminates on a parent cycle among loaded rows", () => {
    expect(ids(withholdUnplacedSubtasks([task("a", "b"), task("b", "a")], new Set()))).toEqual(["a", "b"]);
  });
});

describe("planIssueHierarchyChunks", () => {
  const present = (...ids: string[]) => new Set(ids);
  const ids = (prefix: string, count: number, from = 0) =>
    Array.from({ length: count }, (_, index) => `${prefix}${String(from + index).padStart(4, "0")}`);

  it("asks only about the window and leaves full chunks alone as it grows", () => {
    const window1 = ids("r", 250);
    const window2 = ids("r", 400);
    const all = new Set(ids("r", 1000));
    const first = planIssueHierarchyChunks([], window1, all, 1000);
    expect(first).toEqual([window1]);
    expect(planIssueHierarchyChunks(first, window1, all, 1000)).toBe(first);
    const second = planIssueHierarchyChunks(first, window2, all, 1000);
    // Only the new roots form a chunk; the first one keeps its key.
    expect(second[0]).toBe(first[0]);
    expect(second.slice(1)).toEqual([ids("r", 150, 250)]);
  });

  it("puts new roots into a small trailing chunk instead of adding one per root", () => {
    const first = planIssueHierarchyChunks([], ["a", "b"], present("a", "b", "c"), 1000);
    expect(planIssueHierarchyChunks(first, ["c", "a", "b"], present("a", "b", "c"), 1000)).toEqual([["a", "b", "c"]]);
  });

  it("stays bounded while live rows keep arriving in an unchanged window", () => {
    let window = ids("r", 250);
    let chunks = planIssueHierarchyChunks([], window, new Set(window), 1000);
    for (let step = 0; step < 20; step += 1) {
      // A new task lands on top; the window keeps its size, so one row falls out.
      window = [`new${step}`, ...window.slice(0, -1)];
      chunks = planIssueHierarchyChunks(chunks, window, new Set(window), 1000);
      expect(chunks.length).toBeLessThanOrEqual(2);
      for (const id of window) expect(chunks.flat()).toContain(id);
    }
  });

  it("stays bounded while scrolling far down and never repeats a root", () => {
    const all = ids("r", 3000);
    const present = new Set(all);
    let chunks: string[][] = [];
    for (let size = 250; size < 3000 + 150; size += 150) {
      size = Math.min(size, 3000);
      chunks = planIssueHierarchyChunks(chunks, all.slice(0, size), present, 1000);
      expect(chunks.length).toBeLessThanOrEqual(Math.ceil(size / 1000) + 1);
      expect(chunks.every((chunk) => chunk.length <= 1000)).toBe(true);
      expect(chunks.flat()).toHaveLength(new Set(chunks.flat()).size);
    }
    expect(chunks.flat()).toHaveLength(3000);
  });

  it("covers rows past the first 1000 once the window reaches them", () => {
    const window = ids("r", 1201);
    const chunks = planIssueHierarchyChunks([], window, new Set(window), 1000);
    expect(chunks.map((chunk) => chunk.length)).toEqual([1000, 201]);
    expect(chunks.flat()).toContain("r1200");
  });

  it("drops chunks whose roots all left the list and keeps partly present ones", () => {
    const chunks = [["a", "b"], ["c"], ["d"]];
    expect(planIssueHierarchyChunks(chunks, ["a"], present("a", "d"), 1000)).toEqual([["a", "b"], ["d"]]);
  });
});
