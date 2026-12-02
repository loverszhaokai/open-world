import { describe, expect, it } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { includeIssueHierarchyContext, withholdUnplacedSubtasks } from "./issue-hierarchy-context";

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
