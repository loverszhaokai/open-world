import { centsToUnits, normalizeCents, unitsToCents, usdToUnits, type MoneyInput } from "@paperclipai/shared";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { costEvents, heartbeatRuns, type Db } from "@paperclipai/db";

/** Shadow cost is a display-only "equivalent API price" for quota-funded work.
 * It answers "who uses the most quota"; budgets, hard stops and approvals must
 * keep reading `costCents`. Never import this module from budget code. */
export type ShadowCostSource = "adapter_reported" | "ledger" | "rate_card" | "unpriced";
export type ShadowCost = { shadowCostCents: string | null; shadowCostSource: ShadowCostSource; shadowPricingVersion: string | null };

/** USD per million tokens: [ordinary input, cached input read, output]. */
type Rates = readonly [string, string, string];
type ShadowRateCard = { version: string; effectiveFrom: string; models: Record<string, Rates> };

// Append-only. A card applies to events with occurredAt >= effectiveFrom until
// the next card; stored rows keep the version they were priced with. Event rows
// carry no cache-write split, so cache writes are priced as ordinary input.
// Sources: https://platform.claude.com/docs/en/about-claude/pricing and
// https://developers.openai.com/api/docs/pricing (standard tier, short context).
export const SHADOW_RATE_CARDS: readonly ShadowRateCard[] = [
  {
    version: "shadow-2026-10-12",
    effectiveFrom: "1970-01-01T00:00:00.000Z",
    models: {
      "anthropic/claude-opus-5-5": ["4", "0.2", "20"],
      "anthropic/claude-sonnet-5": ["2", "0.2", "10"],
      // Claude CLI reports its alias; at this card's date it resolves to these models.
      "anthropic/opus": ["4", "0.2", "20"],
      "anthropic/sonnet": ["2", "0.2", "10"],
      "openai/gpt-6-astra": ["10", "1", "50"],
      "openai/gpt-6-sol": ["2", "0.2", "10"],
      "openai/gpt-6.1-sol": ["2", "0.1", "10"],
      "openai/gpt-6-luna": ["0.1", "0.01", "0.5"],
      "openai/gpt-5.6-sol": ["4", "0.4", "20"],
    },
  },
];

export function shadowRateCardAt(occurredAt: Date, cards: readonly ShadowRateCard[] = SHADOW_RATE_CARDS) {
  let selected: ShadowRateCard | undefined;
  for (const card of cards) if (new Date(card.effectiveFrom).getTime() <= occurredAt.getTime()) selected = card;
  return selected;
}

function usdUnits(value: MoneyInput | null | undefined) {
  if (value === null || value === undefined || value === "") return null;
  try {
    const units = usdToUnits(value);
    return units >= 0n ? units : null;
  } catch { return null; }
}

export type ShadowCostInput = {
  provider: string; model: string; billingType: string; costStatus: string; costCents: MoneyInput;
  /** Ordinary (non-cached) input tokens, i.e. the `ordinaryInputTokens` contract. */
  inputTokens: number; cachedInputTokens: number; outputTokens: number;
  occurredAt: Date;
  /** The adapter's own cost before subscription billing zeroes the ledger amount. */
  adapterCostUsd?: MoneyInput | null;
};

/** Precedence: adapter-reported cost (unless it is zero despite tokens), then a priced non-subscription ledger
 * amount, then tokens x the rate card in force at occurredAt (cached input at
 * its own rate). Unknown models stay unpriced rather than guessed. */
export function computeShadowCost(input: ShadowCostInput, cards: readonly ShadowRateCard[] = SHADOW_RATE_CARDS): ShadowCost {
  const adapter = usdUnits(input.adapterCostUsd);
  // A zero beside real tokens is not a price: multi-attempt subscription runs
  // record their total as an explicit 0, so fall through to the rate card.
  const hasTokens = input.inputTokens > 0 || input.cachedInputTokens > 0 || input.outputTokens > 0;
  if (adapter !== null && (adapter > 0n || !hasTokens)) return { shadowCostCents: unitsToCents(adapter), shadowCostSource: "adapter_reported", shadowPricingVersion: "adapter" };
  const ledger = normalizeCents(input.costCents);
  if (!input.billingType.startsWith("subscription") && input.costStatus !== "unpriced" && ledger !== "0.0000000") {
    return { shadowCostCents: ledger, shadowCostSource: "ledger", shadowPricingVersion: "ledger" };
  }
  const card = shadowRateCardAt(input.occurredAt, cards);
  const model = input.model.startsWith(`${input.provider}/`) ? input.model.slice(input.provider.length + 1) : input.model;
  const key = `${input.provider}/${model}`;
  const rates = card && Object.hasOwn(card.models, key) ? card.models[key] : undefined;
  const counts = [input.inputTokens, input.cachedInputTokens, input.outputTokens];
  if (!card || !rates || counts.some(count => !Number.isSafeInteger(count) || count < 0)) {
    return { shadowCostCents: null, shadowCostSource: "unpriced", shadowPricingVersion: card?.version ?? null };
  }
  const numerator = counts.reduce((total, count, index) => total + BigInt(count) * usdToUnits(rates[index]), 0n);
  return { shadowCostCents: unitsToCents((numerator + 500_000n) / 1_000_000n), shadowCostSource: "rate_card", shadowPricingVersion: card.version };
}

const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Mirrors accountRunCost's choice of the run's adapter-reported cost. */
export function adapterCostUsdFromUsage(usage: unknown, partIndex?: number): MoneyInput | null {
  const pick = (source: Record<string, unknown>) => {
    for (const key of ["cacheAdjustedCostUsd", "costUsdExact", "costUsd"]) {
      const value = source[key];
      if ((typeof value === "number" && Number.isFinite(value) && value >= 0) || (typeof value === "string" && value.length > 0)) return value;
    }
    return null;
  };
  const root = object(usage);
  if (partIndex === undefined) return pick(root);
  const parts = Array.isArray(root.usageByModel) ? root.usageByModel : [];
  return partIndex < parts.length ? pick(object(parts[partIndex])) : null;
}

function runPartIndex(idempotencyKey: string | null) {
  const match = idempotencyKey ? /^heartbeat:[^:]+:model:(\d+)$/.exec(idempotencyKey) : null;
  return match ? Number(match[1]) : undefined;
}

/** Recomputes shadow columns from stored evidence. Deterministic, so it can run
 * repeatedly; it writes only the three shadow columns and never `costCents`. */
export async function backfillShadowCosts(db: Db, options: { companyId?: string; apply?: boolean; batchSize?: number } = {}) {
  const batchSize = options.batchSize ?? 500;
  let cursor: string | null = null;
  let scanned = 0, changed = 0, priced = 0;
  const bySource: Record<string, number> = {};
  let totalUnits = 0n;
  for (;;) {
    const conditions = [];
    if (options.companyId) conditions.push(eq(costEvents.companyId, options.companyId));
    if (cursor) conditions.push(gt(costEvents.id, cursor));
    const rows = await db.select({
      id: costEvents.id, provider: costEvents.provider, model: costEvents.model, billingType: costEvents.billingType,
      costStatus: costEvents.costStatus, costCents: sql<string>`${costEvents.costCents}::text`, occurredAt: costEvents.occurredAt,
      idempotencyKey: costEvents.idempotencyKey, receiptHash: costEvents.receiptHash,
      inputTokens: costEvents.inputTokens, cachedInputTokens: costEvents.cachedInputTokens, outputTokens: costEvents.outputTokens,
      shadowCostCents: sql<string | null>`${costEvents.shadowCostCents}::text`, shadowCostSource: costEvents.shadowCostSource,
      shadowPricingVersion: costEvents.shadowPricingVersion, usageJson: heartbeatRuns.usageJson,
    }).from(costEvents).leftJoin(heartbeatRuns, eq(heartbeatRuns.id, costEvents.heartbeatRunId))
      .where(conditions.length ? and(...conditions) : undefined).orderBy(asc(costEvents.id)).limit(batchSize);
    if (rows.length === 0) break;
    for (const row of rows) {
      scanned++;
      // Same legacy normalization as reporting's `ordinaryInputTokens`.
      const legacyInclusive = row.receiptHash === null && row.provider === "openai" && !/^openai\/./.test(row.model);
      const next = computeShadowCost({
        ...row, inputTokens: legacyInclusive ? Math.max(0, row.inputTokens - row.cachedInputTokens) : row.inputTokens,
        adapterCostUsd: row.usageJson ? adapterCostUsdFromUsage(row.usageJson, runPartIndex(row.idempotencyKey)) : null,
      });
      bySource[next.shadowCostSource] = (bySource[next.shadowCostSource] ?? 0) + 1;
      if (next.shadowCostCents !== null) { priced++; totalUnits += centsToUnits(next.shadowCostCents); }
      const current = row.shadowCostCents === null ? null : normalizeCents(row.shadowCostCents);
      if (current === next.shadowCostCents && row.shadowCostSource === next.shadowCostSource && row.shadowPricingVersion === next.shadowPricingVersion) continue;
      changed++;
      if (options.apply) {
        await db.update(costEvents).set({
          shadowCostCents: next.shadowCostCents === null ? null : sql`${next.shadowCostCents}::numeric`,
          shadowCostSource: next.shadowCostSource, shadowPricingVersion: next.shadowPricingVersion,
        }).where(eq(costEvents.id, row.id));
      }
    }
    cursor = rows[rows.length - 1].id;
  }
  return { scanned, changed, priced, bySource, totalShadowCents: unitsToCents(totalUnits), applied: !!options.apply };
}
