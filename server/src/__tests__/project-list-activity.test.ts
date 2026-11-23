import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, issues } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { projectService } from "../services/projects.js";

describe("project list task activity rollup (PEN-162)", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("project-list-activity-");
    db = createDb(temp.connectionString);
  });
  afterAll(async () => {
    await temp?.cleanup();
  });

  it("counts visible in-progress/in-review/blocked tasks and takes the latest task updatedAt, leaving project status untouched", async () => {
    const [company] = await db.insert(companies).values({ name: "Activity", issuePrefix: `A${randomUUID().slice(0, 7)}` }).returning();
    const svc = projectService(db);
    const busy = await svc.create(company.id, { name: "Busy" });
    const idle = await svc.create(company.id, { name: "Idle" });
    await svc.create(company.id, { name: "Empty" });
    const at = (iso: string) => new Date(iso);
    await db.insert(issues).values([
      { companyId: company.id, projectId: busy.id, title: "a", status: "in_progress", updatedAt: at("2026-11-20T00:00:00Z") },
      { companyId: company.id, projectId: busy.id, title: "b", status: "in_progress", updatedAt: at("2026-11-21T00:00:00Z") },
      { companyId: company.id, projectId: busy.id, title: "c", status: "in_review", updatedAt: at("2026-11-22T08:30:00Z") },
      { companyId: company.id, projectId: busy.id, title: "d", status: "blocked", updatedAt: at("2026-11-19T00:00:00Z") },
      { companyId: company.id, projectId: busy.id, title: "e", status: "done", updatedAt: at("2026-11-18T00:00:00Z") },
      { companyId: company.id, projectId: idle.id, title: "f", status: "done", updatedAt: at("2026-10-01T00:00:00Z") },
      // Hidden tasks are excluded from the list, so they must not count or bump activity.
      { companyId: company.id, projectId: busy.id, title: "hidden", status: "in_progress", updatedAt: at("2026-11-23T00:00:00Z"), hiddenAt: at("2026-11-23T00:00:00Z") },
      { companyId: company.id, projectId: idle.id, title: "hidden2", status: "blocked", updatedAt: at("2026-11-23T00:00:00Z"), hiddenAt: at("2026-11-23T00:00:00Z") },
    ]);

    const rows = await svc.list(company.id);
    const byName = new Map(rows.map(row => [row.name, row]));

    expect(byName.get("Busy")).toMatchObject({
      status: busy.status,
      taskCount: 5,
      inProgressCount: 2,
      inReviewCount: 1,
      blockedCount: 1,
    });
    expect(new Date(byName.get("Busy")!.lastActivityAt!).toISOString()).toBe("2026-11-22T08:30:00.000Z");
    expect(byName.get("Idle")).toMatchObject({ taskCount: 1, inProgressCount: 0, inReviewCount: 0, blockedCount: 0 });
    expect(new Date(byName.get("Idle")!.lastActivityAt!).toISOString()).toBe("2026-10-01T00:00:00.000Z");
    expect(byName.get("Empty")).toMatchObject({
      taskCount: 0, inProgressCount: 0, inReviewCount: 0, blockedCount: 0, lastActivityAt: null,
    });
    expect((await svc.getById(busy.id))?.status).toBe(busy.status);
  });
});
