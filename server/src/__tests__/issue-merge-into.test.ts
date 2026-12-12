import { randomUUID } from "node:crypto";
import request from "supertest";
import { asc, eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { activityLog, companies, createDb, issueComments, issues } from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import {
  describeEmbeddedPostgres,
  resetCompanyIssueFixtures,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

/**
 * `POST /issues/:id/merge-into` is the whole merge in one request, so these
 * tests assert the structural edge, both backlinks and the rejections together:
 * a merge that lands halfway is the failure mode the endpoint exists to prevent.
 */
describeEmbeddedPostgres("merge a task into another task", () => {
  const ctx = useEmbeddedPostgres("paperclip-issue-merge-into-", {
    resetEach: async (db: ReturnType<typeof createDb>) => {
      // The route writes an activity row, which pins the company row.
      await db.delete(activityLog);
      await resetCompanyIssueFixtures(db);
    },
  });

  async function seed() {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Merge");
    const [{ issuePrefix }] = await ctx.db
      .select({ issuePrefix: companies.issuePrefix })
      .from(companies)
      .where(eq(companies.id, company.companyId));
    const prefix = issuePrefix!;
    const sourceId = randomUUID();
    const targetId = randomUUID();
    const sourceChildId = randomUUID();
    // Identifiers are allocated by the create path, not by a raw insert, so the
    // fixture sets them: the comment bodies link by identifier.
    await ctx.db.insert(issues).values([
      { id: sourceId, companyId: company.companyId, title: "Duplicate request", status: "todo", priority: "medium", issueNumber: 1, identifier: `${prefix}-1` },
      { id: targetId, companyId: company.companyId, title: "Work already underway", status: "in_progress", priority: "high", issueNumber: 2, identifier: `${prefix}-2` },
    ]);
    await ctx.db.insert(issues).values([
      { id: sourceChildId, companyId: company.companyId, title: "Subtask of the duplicate", status: "todo", priority: "medium", parentId: sourceId, issueNumber: 3, identifier: `${prefix}-3` },
    ]);
    return { ...company, prefix, sourceId, targetId, sourceChildId };
  }

  type Seeded = Awaited<ReturnType<typeof seed>>;

  function app(seeded: Seeded) {
    return routeApp(ctx.db, seeded.actor, issueRoutes);
  }

  function mergeInto(seeded: Seeded, sourceId: string, body: Record<string, unknown>) {
    return request(app(seeded)).post(`/api/issues/${sourceId}/merge-into`).send(body);
  }

  async function readIssue(id: string) {
    const [row] = await ctx.db.select().from(issues).where(eq(issues.id, id));
    return row;
  }

  async function readComments(issueId: string) {
    return ctx.db
      .select({
        body: issueComments.body,
        authorType: issueComments.authorType,
        metadata: issueComments.metadata,
      })
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId))
      .orderBy(asc(issueComments.createdAt));
  }

  async function readMergedInto(seeded: Seeded, issueId: string) {
    const detail = await request(app(seeded)).get(`/api/issues/${issueId}`).expect(200);
    return detail.body.mergedInto ?? null;
  }

  it("reparents, cancels and cross-links both tasks in one request", async () => {
    const seeded = await seed();
    const res = await mergeInto(seeded, seeded.sourceId, {
      targetIssueId: seeded.targetId,
      note: "Same ask as the work already in flight.",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const [source, target] = await Promise.all([
      readIssue(seeded.sourceId),
      readIssue(seeded.targetId),
    ]);
    expect(source).toMatchObject({
      parentId: seeded.targetId,
      status: "cancelled",
    });
    expect(source?.cancelledAt).not.toBeNull();
    // The merge does not touch the target's own status or placement.
    expect(target).toMatchObject({ status: "in_progress", parentId: null });

    const [sourceComments, targetComments] = await Promise.all([
      readComments(seeded.sourceId),
      readComments(seeded.targetId),
    ]);
    const targetIdentifier = target!.identifier!;
    const sourceIdentifier = source!.identifier!;
    const prefix = seeded.prefix;
    expect(sourceComments).toHaveLength(1);
    expect(sourceComments[0]!.authorType).toBe("system");
    expect(sourceComments[0]!.body).toContain(
      `[${targetIdentifier}](/${prefix}/issues/${targetIdentifier})`,
    );
    expect(sourceComments[0]!.body).toContain("Same ask as the work already in flight.");
    expect(targetComments).toHaveLength(1);
    expect(targetComments[0]!.authorType).toBe("system");
    expect(targetComments[0]!.body).toContain(
      `[${sourceIdentifier}](/${prefix}/issues/${sourceIdentifier})`,
    );
    // Only read on the target is required to merge into it, so the caller's note
    // stays on the source thread.
    expect(targetComments[0]!.body).not.toContain("Same ask as the work already in flight.");
    // Each comment links the other task by identifier and nothing else. The two
    // threads have different audiences, so neither carries the other task's
    // title — see the privacy regression in privacy-production-review.test.ts.
    expect(targetComments[0]!.body).not.toContain("Duplicate request");
    expect(sourceComments[0]!.body).not.toContain("Work already underway");
    expect(JSON.stringify(targetComments[0]!.metadata)).not.toContain("Duplicate request");
    expect(JSON.stringify(sourceComments[0]!.metadata)).not.toContain("Work already underway");

    // Both comments carry the structural merge record. This is what the banner
    // reads, and what tells a merged task apart from a cancelled subtask, so it
    // is asserted on the stored row rather than inferred from the body text.
    expect(sourceComments[0]!.metadata?.merge).toEqual({
      kind: "merged_into",
      side: "source",
      sourceIssueId: seeded.sourceId,
      targetIssueId: seeded.targetId,
    });
    expect(targetComments[0]!.metadata?.merge).toEqual({
      kind: "merged_into",
      side: "target",
      sourceIssueId: seeded.sourceId,
      targetIssueId: seeded.targetId,
    });
    expect(sourceComments[0]!.metadata?.sections?.[0]?.rows?.[0]).toEqual({
      type: "issue_link",
      label: "Merged into",
      issueId: seeded.targetId,
      identifier: targetIdentifier,
    });

    // The detail read names the target so the source can show a banner.
    expect(await readMergedInto(seeded, seeded.sourceId)).toMatchObject({
      id: seeded.targetId,
      identifier: targetIdentifier,
      title: "Work already underway",
    });

    const [logged] = await ctx.db
      .select({ action: activityLog.action, entityId: activityLog.entityId })
      .from(activityLog)
      .where(eq(activityLog.action, "issue.merged_into"));
    expect(logged).toMatchObject({ entityId: seeded.sourceId });
  });

  it("keeps the source open when the caller opts out of cancelling it", async () => {
    const seeded = await seed();
    await mergeInto(seeded, seeded.sourceId, {
      targetIssueId: seeded.targetId,
      cancelSource: false,
    }).expect(200);

    expect(await readIssue(seeded.sourceId)).toMatchObject({
      parentId: seeded.targetId,
      status: "todo",
    });
    // Opting out of cancelling does not opt out of the merge record: the task is
    // still folded in, and still says so.
    expect(await readMergedInto(seeded, seeded.sourceId)).toMatchObject({
      id: seeded.targetId,
    });
  });

  it("resolves the target by identifier as well as by id", async () => {
    const seeded = await seed();
    const target = await readIssue(seeded.targetId);
    await mergeInto(seeded, seeded.sourceId, {
      targetIssueId: target!.identifier!,
    }).expect(200);

    expect(await readIssue(seeded.sourceId)).toMatchObject({
      parentId: seeded.targetId,
    });
    expect(await readMergedInto(seeded, seeded.sourceId)).toMatchObject({
      id: seeded.targetId,
    });
  });

  it("does not claim an ordinary cancelled subtask was merged", async () => {
    const seeded = await seed();
    // Same shape a merge leaves behind — a cancelled task parented under another
    // task — but no merge happened, so there is nothing to point at.
    await request(app(seeded))
      .patch(`/api/issues/${seeded.sourceChildId}`)
      .send({ status: "cancelled" })
      .expect(200);

    expect(await readIssue(seeded.sourceChildId)).toMatchObject({
      parentId: seeded.sourceId,
      status: "cancelled",
    });
    expect(await readMergedInto(seeded, seeded.sourceChildId)).toBeNull();
  });

  it("retires the banner when a merged task is moved to a different parent", async () => {
    const seeded = await seed();
    await mergeInto(seeded, seeded.sourceId, { targetIssueId: seeded.targetId }).expect(200);
    expect(await readMergedInto(seeded, seeded.sourceId)).toMatchObject({ id: seeded.targetId });

    const newParentId = randomUUID();
    await ctx.db.insert(issues).values({
      id: newParentId,
      companyId: seeded.companyId,
      title: "Somewhere else entirely",
      status: "todo",
      priority: "medium",
    });
    await request(app(seeded))
      .patch(`/api/issues/${seeded.sourceId}`)
      .send({ parentId: newParentId })
      .expect(200);

    // The merge comment stays as history, but the banner must not keep naming a
    // task that is no longer where this work went.
    expect(await readMergedInto(seeded, seeded.sourceId)).toBeNull();
    expect(await readComments(seeded.sourceId)).toHaveLength(1);
  });

  it("serializes opposite merges without creating a cycle or returning a deadlock", async () => {
    const seeded = await seed();
    const results = await Promise.all([
      mergeInto(seeded, seeded.sourceId, { targetIssueId: seeded.targetId }),
      mergeInto(seeded, seeded.targetId, { targetIssueId: seeded.sourceId }),
    ]);
    expect(results.map(result => result.status).sort()).toEqual([200, 422]);
    const [source, target] = await Promise.all([
      readIssue(seeded.sourceId), readIssue(seeded.targetId),
    ]);
    expect(source?.parentId === target?.id && target?.parentId === source?.id).toBe(false);
    expect(await readComments(seeded.sourceId)).toHaveLength(1);
    expect(await readComments(seeded.targetId)).toHaveLength(1);
  });

  it("rejects merging a task into itself", async () => {
    const seeded = await seed();
    const res = await mergeInto(seeded, seeded.sourceId, { targetIssueId: seeded.sourceId });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("issue_merge_target_self");
    expect(await readIssue(seeded.sourceId)).toMatchObject({
      parentId: null,
      status: "todo",
    });
    expect(await readComments(seeded.sourceId)).toHaveLength(0);
  });

  it("rejects merging a task into one of its own descendants", async () => {
    const seeded = await seed();
    const grandchildId = randomUUID();
    await ctx.db.insert(issues).values({
      id: grandchildId,
      companyId: seeded.companyId,
      title: "Grandchild of the source",
      status: "todo",
      priority: "medium",
      parentId: seeded.sourceChildId,
    });

    for (const descendantId of [seeded.sourceChildId, grandchildId]) {
      const res = await mergeInto(seeded, seeded.sourceId, { targetIssueId: descendantId });
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.code).toBe("issue_merge_target_descendant");
    }
    expect(await readIssue(seeded.sourceId)).toMatchObject({ parentId: null });
    expect(await readComments(seeded.sourceChildId)).toHaveLength(0);
  });

  it("rejects a target in another company as not found", async () => {
    const seeded = await seed();
    const other = await seedCompanyWithBoardAccess(ctx.db, "Other merge company");
    const foreignId = randomUUID();
    await ctx.db.insert(issues).values({
      id: foreignId,
      companyId: other.companyId,
      title: "Foreign task",
      status: "todo",
      priority: "medium",
    });

    const res = await mergeInto(seeded, seeded.sourceId, { targetIssueId: foreignId });
    expect(res.status).toBe(404);
    expect(await readIssue(seeded.sourceId)).toMatchObject({ parentId: null });
    expect(await readComments(foreignId)).toHaveLength(0);
  });
});
