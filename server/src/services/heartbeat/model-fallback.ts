import type { agents } from "@paperclipai/db";
import { parseObject } from "../../adapters/utils.js";

type Agent = typeof agents.$inferSelect;

/**
 * An agent may list backup runtimes in `adapterConfig.fallbacks`. When a run
 * fails on provider quota, its retry runs on the next entry instead of waiting
 * for the quota reset. The choice travels on the retry's context snapshot, so
 * it is scoped to that one retry chain: any fresh wake starts on the primary.
 */
export const MODEL_FALLBACK_CONTEXT_KEY = "modelFallback";

export const MODEL_FALLBACK_EVENT_TYPE = "runner.model_fallback";

export interface ModelFallbackEntry {
  adapterType: string;
  model: string;
}

export interface RunModelFallback extends ModelFallbackEntry {
  /** Position in the agent's `fallbacks` chain. */
  index: number;
}

// Native runner and managed AI connections select their provider elsewhere;
// swapping the adapter underneath them would bypass that selection.
const INELIGIBLE_ADAPTER_TYPES = new Set(["paperclip_runner"]);

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function supportsModelFallback(agent: Pick<Agent, "adapterType" | "runtimeConfig">) {
  return !INELIGIBLE_ADAPTER_TYPES.has(agent.adapterType) &&
    !parseObject(agent.runtimeConfig).aiConnection;
}

/** Valid entries of `adapterConfig.fallbacks`; malformed entries are skipped. */
export function readAgentModelFallbacks(adapterConfig: unknown): ModelFallbackEntry[] {
  const raw = parseObject(adapterConfig).fallbacks;
  if (!Array.isArray(raw)) return [];
  const entries: ModelFallbackEntry[] = [];
  for (const item of raw) {
    const entry = parseObject(item);
    const adapterType = readNonEmptyString(entry.adapterType);
    const model = readNonEmptyString(entry.model);
    if (!adapterType || !model || INELIGIBLE_ADAPTER_TYPES.has(adapterType)) continue;
    entries.push({ adapterType, model });
  }
  return entries;
}

export function readRunModelFallback(contextSnapshot: unknown): RunModelFallback | null {
  const value = parseObject(parseObject(contextSnapshot)[MODEL_FALLBACK_CONTEXT_KEY]);
  const adapterType = readNonEmptyString(value.adapterType);
  const model = readNonEmptyString(value.model);
  const index = value.index;
  if (!adapterType || !model || typeof index !== "number" || !Number.isInteger(index) || index < 0) return null;
  return { adapterType, model, index };
}

/** The runtime a provider-quota retry should use, or null to keep the current behavior. */
export function resolveNextModelFallback(
  agent: Pick<Agent, "adapterType" | "adapterConfig" | "runtimeConfig">,
  contextSnapshot: unknown,
): RunModelFallback | null {
  if (!supportsModelFallback(agent)) return null;
  const chain = readAgentModelFallbacks(agent.adapterConfig);
  const nextIndex = (readRunModelFallback(contextSnapshot)?.index ?? -1) + 1;
  const next = chain[nextIndex];
  return next ? { ...next, index: nextIndex } : null;
}

/**
 * The fallback the run should execute on. It is honored only while the
 * agent's current chain still holds the same entry at that position, so
 * removing or editing `fallbacks` takes effect on the next run.
 */
export function readActiveRunModelFallback(
  agent: Pick<Agent, "adapterType" | "adapterConfig" | "runtimeConfig">,
  contextSnapshot: unknown,
): RunModelFallback | null {
  const selected = readRunModelFallback(contextSnapshot);
  if (!selected || !supportsModelFallback(agent)) return null;
  const configured = readAgentModelFallbacks(agent.adapterConfig)[selected.index];
  return configured?.adapterType === selected.adapterType && configured.model === selected.model
    ? selected
    : null;
}

/** The agent as the run should execute it: the fallback runtime when one is active. */
export function applyRunModelFallback<T extends Pick<Agent, "adapterType" | "adapterConfig" | "runtimeConfig">>(
  agent: T,
  contextSnapshot: unknown,
): T {
  const fallback = readActiveRunModelFallback(agent, contextSnapshot);
  if (!fallback) return agent;
  return {
    ...agent,
    adapterType: fallback.adapterType,
    adapterConfig: { ...parseObject(agent.adapterConfig), model: fallback.model },
  };
}
