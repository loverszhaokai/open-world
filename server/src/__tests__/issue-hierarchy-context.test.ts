import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.ts";
import { ISSUE_HIERARCHY_CONTEXT_MAX_ROWS } from "../services/issue-hierarchy-context-limits.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("issueService.hierarchyContextIds", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-hierarchy-context-");
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Hierarchy",
      issuePrefix: `H${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seedIssue(companyId: string, parentId: string | null, extra: Partial<typeof issues.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId, parentId, title: id, status: "todo", priority: "medium", ...extra });
    return id;
  }

  const sorted = (ids: string[]) => [...ids].sort();

  it("returns the full ancestor chain and the full descendant tree", async () => {
    const companyId = await seedCompany();
    const grandparent = await seedIssue(companyId, null);
    const parent = await seedIssue(companyId, grandparent);
    const root = await seedIssue(companyId, parent);
    const child = await seedIssue(companyId, root);
    const grandchild = await seedIssue(companyId, child);
    const unrelated = await seedIssue(companyId, null);

    const result = await svc.hierarchyContextIds(companyId, {
      rootIds: [root], collapsedParentIds: [], includeDescendants: true,
    });

    expect(sorted(result.ancestorIds)).toEqual(sorted([grandparent, parent]));
    expect(sorted(result.descendantIds)).toEqual(sorted([child, grandchild]));
    expect(result.ancestorIds).not.toContain(unrelated);
    expect(result.truncated).toBe(false);
  });

  it("stops at an unreadable node in both directions", async () => {
    const companyId = await seedCompany();
    const top = await seedIssue(companyId, null);
    const secret = await seedIssue(companyId, top);
    const below = await seedIssue(companyId, secret);
    const belowChild = await seedIssue(companyId, below);
    const readCondition = sql<boolean>`${issues.id} <> ${secret}`;

    const down = await svc.hierarchyContextIds(companyId, {
      rootIds: [top], collapsedParentIds: [], includeDescendants: true, readCondition,
    });
    // Nothing under the unreadable node may surface detached from its parent.
    expect(down.descendantIds).toEqual([]);

    const up = await svc.hierarchyContextIds(companyId, {
      rootIds: [belowChild], collapsedParentIds: [], includeDescendants: true, readCondition,
    });
    expect(up.ancestorIds).toEqual([below]);
    expect(up.ancestorIds).not.toContain(top);
  });

  it("treats hidden and conversation-free filters the same way as the sub-task list", async () => {
    const companyId = await seedCompany();
    const root = await seedIssue(companyId, null);
    const hidden = await seedIssue(companyId, root, { hiddenAt: new Date() });
    await seedIssue(companyId, hidden);
    const visible = await seedIssue(companyId, root);

    const result = await svc.hierarchyContextIds(companyId, {
      rootIds: [root], collapsedParentIds: [], includeDescendants: true,
    });
    expect(result.descendantIds).toEqual([visible]);
  });

  it("silently ignores ids from another company and ids that do not exist", async () => {
    const companyId = await seedCompany();
    const otherCompanyId = await seedCompany();
    const foreignParent = await seedIssue(otherCompanyId, null);
    const foreignRoot = await seedIssue(otherCompanyId, foreignParent);
    await seedIssue(otherCompanyId, foreignRoot);
    const ownRoot = await seedIssue(companyId, null);

    const result = await svc.hierarchyContextIds(companyId, {
      rootIds: [foreignRoot, randomUUID(), "not-a-uuid", ownRoot],
      collapsedParentIds: [foreignRoot],
      includeDescendants: true,
    });
    expect(result).toEqual({ ancestorIds: [], descendantIds: [], childCountByParentId: {}, truncated: false });
  });

  it("does not walk into collapsed parents and reports their child count", async () => {
    const companyId = await seedCompany();
    const root = await seedIssue(companyId, null);
    const collapsedChild = await seedIssue(companyId, root);
    await seedIssue(companyId, collapsedChild);
    await seedIssue(companyId, collapsedChild);
    const collapsedRoot = await seedIssue(companyId, null);
    await seedIssue(companyId, collapsedRoot);

    const result = await svc.hierarchyContextIds(companyId, {
      rootIds: [root, collapsedRoot], collapsedParentIds: [collapsedChild, collapsedRoot], includeDescendants: true,
    });
    expect(result.descendantIds).toEqual([collapsedChild]);
    expect(result.childCountByParentId).toEqual({ [collapsedChild]: 2, [collapsedRoot]: 1 });
  });

  it("returns only ancestors when descendants are not requested", async () => {
    const companyId = await seedCompany();
    const parent = await seedIssue(companyId, null);
    const root = await seedIssue(companyId, parent);
    await seedIssue(companyId, root);

    const result = await svc.hierarchyContextIds(companyId, {
      rootIds: [root], collapsedParentIds: [root], includeDescendants: false,
    });
    expect(result).toEqual({ ancestorIds: [parent], descendantIds: [], childCountByParentId: {}, truncated: false });
  });

  it("terminates on a parent cycle", async () => {
    const companyId = await seedCompany();
    const a = await seedIssue(companyId, null);
    const b = await seedIssue(companyId, a);
    await db.execute(sql`UPDATE issues SET parent_id = ${b} WHERE id = ${a}`);

    const result = await svc.hierarchyContextIds(companyId, {
      rootIds: [a], collapsedParentIds: [], includeDescendants: true,
    });
    expect(result.ancestorIds).toEqual([b]);
    expect(result.descendantIds).toEqual([b]);
  });

  it("list ids filter stays company-scoped and matches nothing when empty", async () => {
    const companyId = await seedCompany();
    const otherCompanyId = await seedCompany();
    const own = await seedIssue(companyId, null);
    const foreign = await seedIssue(otherCompanyId, null);

    expect((await svc.list(companyId, { ids: [own, foreign] })).map((issue) => issue.id)).toEqual([own]);
    expect(await svc.list(companyId, { ids: [] })).toEqual([]);
  });

  it("caps the context at the hard row limit, keeping parents before children", async () => {
    const companyId = await seedCompany();
    const root = await seedIssue(companyId, null);
    const child = await seedIssue(companyId, root);
    const rows = Array.from({ length: ISSUE_HIERARCHY_CONTEXT_MAX_ROWS }, () => ({
      id: randomUUID(), companyId, parentId: child, title: "leaf", status: "todo" as const, priority: "medium" as const,
    }));
    await db.insert(issues).values(rows);

    const result = await svc.hierarchyContextIds(companyId, {
      rootIds: [root], collapsedParentIds: [], includeDescendants: true,
    });
    expect(result.truncated).toBe(true);
    expect(result.descendantIds).toHaveLength(ISSUE_HIERARCHY_CONTEXT_MAX_ROWS);
    expect(result.descendantIds[0]).toBe(child);
    // Only the parent that lost sub-tasks to the cut gets a count (all of its children).
    expect(result.childCountByParentId).toEqual({ [child]: ISSUE_HIERARCHY_CONTEXT_MAX_ROWS });
  });

  it("counts the children of a node whose sub-tasks were all cut", async () => {
    const companyId = await seedCompany();
    const bigRoot = await seedIssue(companyId, null);
    const bigChild = await seedIssue(companyId, bigRoot);
    const rows = Array.from({ length: ISSUE_HIERARCHY_CONTEXT_MAX_ROWS }, () => ({
      id: randomUUID(), companyId, parentId: bigChild, title: "leaf", status: "todo" as const, priority: "medium" as const,
    }));
    await db.insert(issues).values(rows);
    const smallRoot = await seedIssue(companyId, null);
    const smallChild = await seedIssue(companyId, smallRoot);
    // Sorts after every random leaf at the same depth, so the cut drops it.
    const smallGrandchild = await seedIssue(companyId, smallChild, { id: "ffffffff-ffff-4fff-bfff-ffffffffffff" });

    const result = await svc.hierarchyContextIds(companyId, {
      rootIds: [bigRoot, smallRoot], collapsedParentIds: [], includeDescendants: true,
    });
    expect(result.truncated).toBe(true);
    expect(result.descendantIds).toContain(smallChild);
    expect(result.descendantIds).not.toContain(smallGrandchild);
    expect(result.childCountByParentId).toEqual({ [bigChild]: ISSUE_HIERARCHY_CONTEXT_MAX_ROWS, [smallChild]: 1 });
  });
});
