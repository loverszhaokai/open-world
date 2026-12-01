/**
 * Estimated size of each section of the prompt Paperclip sends on a wake.
 *
 * Stored on `heartbeat_runs.usageJson.contextBreakdown`. It carries sizes
 * only — never section text — because run usage is readable through the run
 * API and the sections include wake payloads and instructions.
 */

export const CONTEXT_BREAKDOWN_SEGMENTS = [
  "instructions",
  "runtimeSkills",
  "wakePayload",
  "threadHistory",
  "other",
] as const;

export type ContextBreakdownSegment = (typeof CONTEXT_BREAKDOWN_SEGMENTS)[number];

export interface ContextBreakdown {
  version: 1;
  estimated: true;
  unit: "tokens";
  /** Estimator id, e.g. `cjk1_other3.5`; bump it when the heuristic changes. */
  method: string;
  /** A resumed session also replays earlier turns, which these sizes exclude. */
  resumedSession: boolean;
  skillCount: number;
  totalTokens: number;
  segments: Record<ContextBreakdownSegment, number>;
  chars: Record<ContextBreakdownSegment, number>;
}

export const CONTEXT_TOKEN_ESTIMATE_METHOD = "cjk1_other3.5";

// Han, kana, hangul, CJK punctuation and full-width forms: about one token each.
const WIDE_CHAR = /[　-ヿ㐀-䶿一-鿿가-힯豈-﫿＀-￯]/g;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const wide = text.match(WIDE_CHAR)?.length ?? 0;
  return Math.ceil(wide + (text.length - wide) / 3.5);
}

type SegmentTexts = Record<ContextBreakdownSegment, Array<string | null | undefined>>;

/**
 * `subtract` removes text that a section in `segments` already contains but
 * that belongs to another section (e.g. thread messages inside the wake prompt).
 */
export function buildContextBreakdown(input: {
  segments: SegmentTexts;
  subtract?: Partial<SegmentTexts>;
  resumedSession: boolean;
  skillCount: number;
}): ContextBreakdown {
  const segments = {} as Record<ContextBreakdownSegment, number>;
  const chars = {} as Record<ContextBreakdownSegment, number>;
  for (const key of CONTEXT_BREAKDOWN_SEGMENTS) {
    const add = input.segments[key].filter((text): text is string => typeof text === "string");
    const remove = (input.subtract?.[key] ?? []).filter((text): text is string => typeof text === "string");
    const sum = (texts: string[], size: (text: string) => number) =>
      texts.reduce((total, text) => total + size(text), 0);
    segments[key] = Math.max(0, sum(add, estimateTokens) - sum(remove, estimateTokens));
    chars[key] = Math.max(0, sum(add, (text) => text.length) - sum(remove, (text) => text.length));
  }
  return {
    version: 1,
    estimated: true,
    unit: "tokens",
    method: CONTEXT_TOKEN_ESTIMATE_METHOD,
    resumedSession: input.resumedSession,
    skillCount: input.skillCount,
    totalTokens: CONTEXT_BREAKDOWN_SEGMENTS.reduce((total, key) => total + segments[key], 0),
    segments,
    chars,
  };
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

/**
 * Rebuild a breakdown from untrusted input, keeping only the known numeric
 * fields. Anything else an adapter sends (including text) is dropped.
 */
export function sanitizeContextBreakdown(value: unknown): ContextBreakdown | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const rawSegments = record.segments as Record<string, unknown> | undefined;
  const rawChars = record.chars as Record<string, unknown> | undefined;
  if (!rawSegments || typeof rawSegments !== "object") return null;
  const segments = {} as Record<ContextBreakdownSegment, number>;
  const chars = {} as Record<ContextBreakdownSegment, number>;
  for (const key of CONTEXT_BREAKDOWN_SEGMENTS) {
    segments[key] = nonNegativeInt(rawSegments[key]) ?? 0;
    chars[key] = nonNegativeInt(rawChars?.[key]) ?? 0;
  }
  return {
    version: 1,
    estimated: true,
    unit: "tokens",
    method: typeof record.method === "string" && /^[a-z0-9_.]{1,40}$/.test(record.method)
      ? record.method
      : CONTEXT_TOKEN_ESTIMATE_METHOD,
    resumedSession: record.resumedSession === true,
    skillCount: nonNegativeInt(record.skillCount) ?? 0,
    totalTokens: CONTEXT_BREAKDOWN_SEGMENTS.reduce((total, key) => total + segments[key], 0),
    segments,
    chars,
  };
}
