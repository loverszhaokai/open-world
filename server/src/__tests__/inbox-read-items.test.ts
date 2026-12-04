import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, inboxDismissals, inboxReadItems } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { inboxReadItemRoutes, MAX_READ_ITEMS_PER_REQUEST } from "../routes/inbox-read-items.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres inbox read-item tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("inbox read items", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-inbox-read-items-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(inboxReadItems);
    await db.delete(inboxDismissals);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function createCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: `P${companyId.slice(0, 4)}` });
    return companyId;
  }

  function appFor(actor: Record<string, unknown>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", inboxReadItemRoutes(db));
    app.use(errorHandler);
    return app;
  }

  function boardApp(userId: string, companyIds: string[]) {
    return appFor({ type: "board", source: "session", userId, companyIds, isInstanceAdmin: false });
  }

  it("persists read marks per user, so a second device sees the same set", async () => {
    const companyId = await createCompany();
    const deviceA = boardApp("user-1", [companyId]);
    const deviceB = boardApp("user-1", [companyId]);

    await request(deviceA)
      .post(`/api/companies/${companyId}/inbox-read-items`)
      .send({ itemKeys: ["approval:a1", "run:r1", "join:j1"] })
      .expect(201);

    const listed = await request(deviceB).get(`/api/companies/${companyId}/inbox-read-items`).expect(200);
    expect(listed.body.map((row: { itemKey: string }) => row.itemKey).sort()).toEqual([
      "approval:a1",
      "join:j1",
      "run:r1",
    ]);

    // Other users don't inherit them.
    const other = await request(boardApp("user-2", [companyId]))
      .get(`/api/companies/${companyId}/inbox-read-items`)
      .expect(200);
    expect(other.body).toEqual([]);
  });

  it("is idempotent and keeps the first readAt", async () => {
    const companyId = await createCompany();
    const app = boardApp("user-1", [companyId]);

    const first = await request(app)
      .post(`/api/companies/${companyId}/inbox-read-items`)
      .send({ itemKeys: ["run:r1", "run:r1"] })
      .expect(201);
    expect(first.body).toHaveLength(1);
    const firstReadAt = first.body[0].readAt;

    const second = await request(app)
      .post(`/api/companies/${companyId}/inbox-read-items`)
      .send({ itemKeys: ["run:r1", "approval:a2"] })
      .expect(201);
    expect(second.body.map((row: { itemKey: string }) => row.itemKey)).toEqual(["approval:a2"]);

    const rows = await db.select().from(inboxReadItems);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.itemKey === "run:r1")!.readAt.toISOString()).toBe(firstReadAt);
  });

  it("mark unread deletes only that user's mark", async () => {
    const companyId = await createCompany();
    await request(boardApp("user-1", [companyId]))
      .post(`/api/companies/${companyId}/inbox-read-items`)
      .send({ itemKeys: ["approval:a1", "run:r1"] })
      .expect(201);
    await request(boardApp("user-2", [companyId]))
      .post(`/api/companies/${companyId}/inbox-read-items`)
      .send({ itemKeys: ["approval:a1"] })
      .expect(201);

    await request(boardApp("user-1", [companyId]))
      .delete(`/api/companies/${companyId}/inbox-read-items/${encodeURIComponent("approval:a1")}`)
      .expect(204);

    const rows = await db.select().from(inboxReadItems);
    expect(rows.map((row) => `${row.userId}/${row.itemKey}`).sort()).toEqual([
      "user-1/run:r1",
      "user-2/approval:a1",
    ]);
  });

  it("does not touch inbox_dismissals (read rows stay visible)", async () => {
    const companyId = await createCompany();
    await request(boardApp("user-1", [companyId]))
      .post(`/api/companies/${companyId}/inbox-read-items`)
      .send({ itemKeys: ["approval:a1"] })
      .expect(201);
    expect(await db.select().from(inboxDismissals)).toEqual([]);
  });

  it("rejects issue / attention keys, empty and oversized batches", async () => {
    const companyId = await createCompany();
    const app = boardApp("user-1", [companyId]);
    const url = `/api/companies/${companyId}/inbox-read-items`;

    await request(app).post(url).send({ itemKeys: ["issue:i1"] }).expect(400);
    await request(app).post(url).send({ itemKeys: ["attention:approval:a1"] }).expect(400);
    await request(app).post(url).send({ itemKeys: [] }).expect(400);
    await request(app)
      .post(url)
      .send({ itemKeys: Array.from({ length: MAX_READ_ITEMS_PER_REQUEST + 1 }, (_, i) => `run:r${i}`) })
      .expect(400);
    await request(app).delete(`${url}/${encodeURIComponent("issue:i1")}`).expect(400);
    expect(await db.select().from(inboxReadItems)).toEqual([]);
  });

  it("requires a board user with access to the company", async () => {
    const companyId = await createCompany();
    const otherCompanyId = await createCompany();
    const url = `/api/companies/${companyId}/inbox-read-items`;

    await request(appFor({ type: "agent", agentId: randomUUID(), companyId }))
      .post(url)
      .send({ itemKeys: ["run:r1"] })
      .expect(403);
    await request(boardApp("user-1", [otherCompanyId])).get(url).expect(403);
    await request(boardApp("user-1", [otherCompanyId]))
      .post(url)
      .send({ itemKeys: ["run:r1"] })
      .expect(403);
    expect(await db.select().from(inboxReadItems)).toEqual([]);
  });
});
