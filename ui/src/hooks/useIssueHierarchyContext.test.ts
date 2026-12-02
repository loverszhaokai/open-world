import { describe, expect, it } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { missingAncestorIds } from "./useIssueHierarchyContext";

const task = (id: string, parentId: string | null = null) => ({ id, parentId, companyId: "company" } as Issue);

describe("missingAncestorIds", () => {
  it("fetches only the first ancestor that is not already loaded", () => {
    const loaded = [task("parent", "grandparent"), task("other-parent")];
    const matches = [task("a", "parent"), task("b", "parent"), task("c", "other-parent"), task("d", "absent"), task("root")];
    expect(missingAncestorIds(matches, loaded)).toEqual(["grandparent", "absent"]);
  });
  it("treats matches as loaded and terminates cycles", () => {
    expect(missingAncestorIds([task("a", "b"), task("b", "a")], [])).toEqual([]);
  });
});
