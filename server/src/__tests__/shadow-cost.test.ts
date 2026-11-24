import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, budgetPolicies, companies, costEvents, createDb, heartbeatRuns, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { budgetService, computeObservedSpend } from "../services/budgets.js";
import { costService } from "../services/costs.js";
import { accountRunCost } from "../services/run-cost-accounting.js";
import { persistUsageReceipt } from "../services/usage-receipts.js";
import { backfillShadowCosts, computeShadowCost, shadowRateCardAt } from "../services/shadow-pricing.js";

const base = {
  provider: "openai", model: "gpt-6-astra", billingType: "subscription_included", costStatus: "reported", costCents: "0",
  inputTokens: 1_000_000, cachedInputTokens: 10_000_000, outputTokens: 100_000, occurredAt: new Date("2026-11-20T00:00:00Z"),
};

describe("computeShadowCost", () => {
  it("prefers the adapter-reported cost over the ledger and the rate card", () => {
    expect(computeShadowCost({ ...base, adapterCostUsd: 0.5403278 })).toEqual({
      shadowCostCents: "54.0327800", shadowCostSource: "adapter_reported", shadowPricingVersion: "adapter" });
  });

  it("prices tokens with a separate cached-input rate when no cost was reported", () => {
    // 1M input x $10 + 10M cached x $1 + 0.1M output x $50 = $25.
    expect(computeShadowCost(base)).toEqual({ shadowCostCents: "2500.0000000", shadowCostSource: "rate_card", shadowPricingVersion: "shadow-2026-10-12" });
    expect(computeShadowCost({ ...base, model: "openai/gpt-6-astra" }).shadowCostCents).toBe("2500.0000000");
  });

  it("uses a priced API ledger amount, but never a subscription's zero", () => {
    expect(computeShadowCost({ ...base, billingType: "metered_api", costCents: "12.5" })).toMatchObject({ shadowCostCents: "12.5000000", shadowCostSource: "ledger" });
    expect(computeShadowCost({ ...base, billingType: "metered_api", costStatus: "unpriced", costCents: "0" }).shadowCostSource).toBe("rate_card");
  });

  it("does not trust an adapter zero that has tokens behind it", () => {
    expect(computeShadowCost({ ...base, adapterCostUsd: "0.000000000" })).toMatchObject({ shadowCostCents: "2500.0000000", shadowCostSource: "rate_card" });
    expect(computeShadowCost({ ...base, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, adapterCostUsd: 0 }))
      .toEqual({ shadowCostCents: "0.0000000", shadowCostSource: "adapter_reported", shadowPricingVersion: "adapter" });
  });

  it("leaves unknown models unpriced instead of guessing", () => {
    expect(computeShadowCost({ ...base, model: "mystery" })).toMatchObject({ shadowCostCents: null, shadowCostSource: "unpriced" });
  });

  it("selects the rate card in force at occurredAt", () => {
    const cards = [
      { version: "v1", effectiveFrom: "1970-01-01T00:00:00Z", models: { "openai/m": ["1", "0", "0"] as const } },
      { version: "v2", effectiveFrom: "2026-11-01T00:00:00Z", models: { "openai/m": ["2", "0", "0"] as const } },
    ];
    const at = (iso: string) => computeShadowCost({ ...base, model: "m", inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0, occurredAt: new Date(iso) }, cards);
    expect(at("2026-10-31T23:59:59Z")).toMatchObject({ shadowCostCents: "100.0000000", shadowPricingVersion: "v1" });
    expect(at("2026-11-01T00:00:00Z")).toMatchObject({ shadowCostCents: "200.0000000", shadowPricingVersion: "v2" });
    expect(shadowRateCardAt(new Date("1960-01-01T00:00:00Z"), cards)).toBeUndefined();
  });
});

describe("shadow cost stays out of budget enforcement", () => {
  it("is referenced only by cost reporting, never by budget, quota or approval code", () => {
    const root = join(import.meta.dirname, "..");
    const sources = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry =>
      entry.isDirectory() ? (entry.name === "__tests__" ? [] : sources(join(dir, entry.name)))
        : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : []);
    const all = sources(".");
    const referencing = all.filter(file => /shadowCost|shadowSpend|shadow-pricing/.test(readFileSync(join(root, file), "utf8")));
    expect(referencing.sort()).toEqual(["routes/costs.ts", "routes/openapi.ts", "services/costs.ts", "services/shadow-pricing.ts"]);
    // costs.ts serves both reporting and budget totals; its budget helpers stay shadow-free.
    const costs = readFileSync(join(root, "services/costs.ts"), "utf8");
    for (const helper of ["getMonthlySpendTotal", "updateMonthlySpendProjections"]) {
      const start = costs.indexOf(`function ${helper}(`);
      expect(start, helper).toBeGreaterThan(-1);
      expect(costs.slice(start, costs.indexOf("\n}", start)), helper).not.toMatch(/shadow/i);
    }
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("shadow cost ledger", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("shadow-cost-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterEach(async () => { await db.transaction(async tx => {
    await tx.execute(sql`SET LOCAL client_min_messages = warning`);
    await tx.execute(sql`TRUNCATE companies CASCADE`);
  }); });
  afterAll(async () => { await database?.cleanup(); });

  async function company() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Shadow", issuePrefix: `S${companyId.slice(0, 5).toUpperCase()}` });
    const agent = async (name: string) => {
      const [row] = await db.insert(agents).values({ companyId, name, role: "engineer", status: "active", adapterType: "process" }).returning();
      return row.id;
    };
    return { companyId, agent };
  }

  it("records a quota-funded run's adapter cost as shadow only; budgets and hard stops ignore it", async () => {
    const { companyId, agent } = await company();
    const agentId = await agent("Subscription agent");
    const runId = randomUUID(), sourceId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", status: "running",
      costAccountingPending: true, usageJson: { accountingReceiptSourceId: sourceId, accountingReceiptSequence: 0, accountingReceiptReady: false, ledgerScope: {} } });
    const [policy] = await db.insert(budgetPolicies).values({ companyId, scopeType: "agent", scopeId: agentId, metric: "billed_cents",
      windowKind: "lifetime", amount: 100, reservationCents: "0", notifyEnabled: false }).returning();
    await persistUsageReceipt(db, { schema: "paperclip/accounting-receipt/v1", id: randomUUID(), companyId, runId, sourceId, sequence: 1,
      receivedAt: new Date().toISOString(), adapterType: "process", receipt: { complete: true, usageBasis: "per_run", provider: "anthropic",
        biller: "anthropic", model: "opus", billingType: "subscription_included", costStatus: "reported", costUsd: 5,
        usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10 } } });
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    expect(await accountRunCost(db, runId)).toBe(true);

    const [event] = await db.select({ costCents: sql<string>`${costEvents.costCents}::text`, shadow: sql<string>`${costEvents.shadowCostCents}::text`,
      source: costEvents.shadowCostSource }).from(costEvents).where(eq(costEvents.heartbeatRunId, runId));
    expect(event).toEqual({ costCents: "0.0000000", shadow: "500.0000000", source: "adapter_reported" });
    // $5 of shadow cost against a $1 hard stop: nothing is charged, held or blocked.
    expect((await computeObservedSpend(db, policy)).totalExact).toBe("0.0000000");
    expect(await budgetService(db).getInvocationBlock(companyId, agentId, {})).toBeNull();
    const [row] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(row.lifecycleHolds ?? []).not.toContain("budget");
    expect(row.spentMonthlyCents).toBe(0);
    const summary = await costService(db).summary(companyId, { allTime: true });
    expect(summary).toMatchObject({ spendCents: 0, spendCentsExact: "0.0000000", shadowSpendCents: 500, shadowSpendCentsExact: "500.0000000", utilizationPercent: 0 });
  });

  it("prices a multi-attempt subscription run from tokens, not its recorded zero total", async () => {
    const { companyId, agent } = await company();
    const agentId = await agent("Retried agent");
    const runId = randomUUID(), sourceId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", status: "running",
      costAccountingPending: true, usageJson: { accountingReceiptSourceId: sourceId, accountingReceiptSequence: 0, accountingReceiptReady: false, ledgerScope: {} } });
    // The recorder's multi-attempt total: subscription attempts are summed as an explicit zero.
    await persistUsageReceipt(db, { schema: "paperclip/accounting-receipt/v1", id: randomUUID(), companyId, runId, sourceId, sequence: 1,
      receivedAt: new Date().toISOString(), adapterType: "process", receipt: { complete: true, usageBasis: "per_run", provider: "openai",
        biller: "chatgpt", model: "gpt-6-astra", billingType: "subscription_included", costStatus: "reported", costUsd: 0, costUsdExact: "0.000000000",
        cacheAdjustedCostUsd: null, pricingProvenance: { source: "unknown", version: "per-attempt/v1", evidence: "Sum of attempted-run receipts." },
        usage: { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 } } });
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    expect(await accountRunCost(db, runId)).toBe(true);

    const read = () => db.select({ costCents: sql<string>`${costEvents.costCents}::text`, shadow: sql<string>`${costEvents.shadowCostCents}::text`,
      source: costEvents.shadowCostSource }).from(costEvents).where(eq(costEvents.heartbeatRunId, runId));
    expect(await read()).toEqual([{ costCents: "0.0000000", shadow: "1000.0000000", source: "rate_card" }]);
    expect(await backfillShadowCosts(db, { companyId, apply: true })).toMatchObject({ scanned: 1, changed: 0 });
    expect((await costService(db).summary(companyId, { allTime: true })).shadowUnpricedEventCount).toBe(0);
  });

  it("ranks agents by shadow spend and backfills deterministically without touching costCents", async () => {
    const { companyId, agent } = await company();
    const small = await agent("Small"), big = await agent("Big"), api = await agent("API");
    const costs = costService(db);
    const occurredAt = new Date("2026-11-20T00:00:00Z");
    const event = (agentId: string, extra: Record<string, unknown>) => costs.createEvent(companyId, {
      agentId, provider: "openai", biller: "chatgpt", billingType: "subscription_included", model: "gpt-6-astra",
      inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costCents: 0, occurredAt, ...extra });
    await event(small, { inputTokens: 1_000_000 });                       // $10 shadow
    await event(big, { cachedInputTokens: 30_000_000, outputTokens: 1_000_000 }); // $30 + $50
    await event(api, { biller: "openai", billingType: "metered_api", costCents: 300 });

    const bySpend = await costs.byAgent(companyId, { allTime: true });
    expect(bySpend[0].agentId).toBe(api);
    const byShadow = await costs.byAgent(companyId, { allTime: true }, { sort: "shadowSpend" });
    expect(byShadow.map(row => [row.agentName, row.shadowSpendCentsExact, row.costCentsExact])).toEqual([
      ["Big", "8000.0000000", "0.0000000"], ["Small", "1000.0000000", "0.0000000"], ["API", "300.0000000", "300.0000000"],
    ]);

    const ledgerBefore = await db.select({ id: costEvents.id, costCents: sql<string>`${costEvents.costCents}::text`,
      reported: sql<string>`${costEvents.reportedCostCents}::text` }).from(costEvents).orderBy(costEvents.id);
    await db.update(costEvents).set({ shadowCostCents: null, shadowCostSource: null, shadowPricingVersion: null });
    expect(await backfillShadowCosts(db, { companyId })).toMatchObject({ scanned: 3, changed: 3, applied: false });
    expect((await db.select().from(costEvents)).every(row => row.shadowCostSource === null)).toBe(true);
    const first = await backfillShadowCosts(db, { companyId, apply: true });
    const second = await backfillShadowCosts(db, { companyId, apply: true });
    expect(first).toMatchObject({ scanned: 3, changed: 3, priced: 3, totalShadowCents: "9300.0000000" });
    expect(second).toMatchObject({ scanned: 3, changed: 0, priced: 3, totalShadowCents: first.totalShadowCents, bySource: first.bySource });
    expect((await costs.byAgent(companyId, { allTime: true }, { sort: "shadowSpend" })).map(row => row.shadowSpendCentsExact))
      .toEqual(byShadow.map(row => row.shadowSpendCentsExact));
    expect(await db.select({ id: costEvents.id, costCents: sql<string>`${costEvents.costCents}::text`,
      reported: sql<string>`${costEvents.reportedCostCents}::text` }).from(costEvents).orderBy(costEvents.id)).toEqual(ledgerBefore);
  });

  it("backfills a run event from the run's stored adapter cost", async () => {
    const { companyId, agent } = await company();
    const agentId = await agent("Historic");
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", status: "succeeded",
      usageJson: { costUsd: 1.7268376000000014, billingType: "subscription_included" } });
    await db.insert(costEvents).values({ companyId, agentId, heartbeatRunId: runId, provider: "anthropic", biller: "anthropic",
      billingType: "subscription_included", model: "opus", costCents: 0, occurredAt: new Date(), idempotencyKey: `heartbeat:${runId}:final`, receiptHash: "x" });
    expect(await backfillShadowCosts(db, { companyId, apply: true })).toMatchObject({ changed: 1, bySource: { adapter_reported: 1 } });
    const [row] = await db.select({ shadow: sql<string>`${costEvents.shadowCostCents}::text` }).from(costEvents);
    expect(row.shadow).toBe("172.6837600");
  });
});
