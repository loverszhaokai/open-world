import type { AttentionDeliveryDocument, AttentionDeliverySummaryPart } from "@paperclipai/shared";

/** Delivery cards older than this are pinned to the top of the desk (PEN-1076). */
export const DELIVERY_OVERDUE_MS = 24 * 60 * 60 * 1_000;

const SUMMARY_LINE_LIMIT = 3;
const SUMMARY_LINE_LENGTH = 160;

const CONCLUSION_LABEL = /^(?:结论|conclusion|summary|tl;?dr)\s*[:：]\s*/i;
const NUMBERS_LABEL = /^(?:关键数字|关键数据|数字|key numbers?|numbers?|metrics?)\s*[:：]\s*/i;
const SECTION_HEADING = /^#{1,6}\s+/;
const CONCLUSION_HEADING = /^(?:结论|conclusion|summary|tl;?dr)\s*$/i;
const NUMBERS_HEADING = /^(?:关键数字|关键数据|key numbers?|metrics?)\s*$/i;

// A number that means something to a reader: a currency amount, or a number
// with a strong unit (percentage, magnitude, multiple, size, latency). Bare
// digits (dates, ids, SHAs, issue keys), counters (1 个提交 / 2 条评论 / 3 天) and
// unit-less deltas (+1106/-14) do not count (PEN-1096).
// `×` needs a trailing guard: a multiple (`1.77×`) ends there, while pixel
// dimensions (`1920×1080`, `512 × 512`, `2×2 grid`) carry another number
// (PEN-2078 r1).
const STRONG_UNIT =
  String.raw`(?:%|pp\b|bp\b|万|亿|千|k\b|K\b|M\b|B\b|x\b|×(?!\s*\d)|倍|[KMGT]B\b|G\b|T\b|ms\b|美元|元|刀)`;
// Seconds only count with a decimal: `2.1s` is a latency, while `600s` and
// `24h` are durations a reader reads as counters (PEN-1206).
const DECIMAL_SECONDS = String.raw`[+\-−±]?\d+\.\d+\s*s\b`;
const KEY_NUMBER = new RegExp(
  String.raw`(?:[$¥€]\s?\d[\d,.]*|(?<![\w.])[+\-−±]\d[\d,.]*\s*${STRONG_UNIT}|(?<![\w.\-])\d[\d,.]*\s*${STRONG_UNIT}|(?<![\w.\-])${DECIMAL_SECONDS})`,
);

function plainLine(line: string) {
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]+/g, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/^>\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(line: string) {
  return line.length > SUMMARY_LINE_LENGTH ? `${line.slice(0, SUMMARY_LINE_LENGTH - 1)}…` : line;
}

interface BodyLine {
  text: string;
  inCode: boolean;
  heading: string | null;
}

function bodyLines(body: string): BodyLine[] {
  const lines: BodyLine[] = [];
  let inCode = false;
  for (const raw of body.split(/\r?\n/)) {
    if (/^\s*```/.test(raw)) {
      inCode = !inCode;
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!inCode && SECTION_HEADING.test(trimmed)) {
      lines.push({ text: "", inCode, heading: plainLine(trimmed.replace(SECTION_HEADING, "")) });
      continue;
    }
    lines.push({ text: inCode ? trimmed : plainLine(trimmed), inCode, heading: null });
  }
  return lines;
}

/** Lines under a `## 结论`-style heading, or labelled `结论：…` lines. */
function labelledLines(lines: BodyLine[], label: RegExp, heading: RegExp) {
  const found: string[] = [];
  let inSection = false;
  for (const line of lines) {
    if (line.heading !== null) {
      inSection = heading.test(line.heading);
      continue;
    }
    if (!line.text) continue;
    if (inSection) {
      found.push(line.text);
      continue;
    }
    if (!line.inCode && label.test(line.text)) {
      const rest = line.text.replace(label, "").trim();
      if (rest) found.push(rest);
    }
  }
  return found;
}

export interface DeliverySummary {
  conclusionLines: string[];
  keyNumbers: string[];
  /** Target of the first in-app issue-document link in the comment, if any. */
  linkedDocumentKey: string | null;
}

/**
 * Read a delivery summary out of the assignee's latest comment. Explicit
 * `结论：` / `关键数字：` labels (or matching headings) win; otherwise the first
 * prose lines are the conclusion and lines carrying a percentage, unit or
 * currency are the key numbers.
 */
export function extractDeliverySummary(body: string | null | undefined): DeliverySummary {
  if (!body?.trim()) return { conclusionLines: [], keyNumbers: [], linkedDocumentKey: null };
  const lines = bodyLines(body);

  const labelledConclusion = labelledLines(lines, CONCLUSION_LABEL, CONCLUSION_HEADING);
  const conclusionLines = (labelledConclusion.length > 0
    ? labelledConclusion
    : lines.filter((line) => !line.inCode && line.text).map((line) => line.text))
    .slice(0, SUMMARY_LINE_LIMIT)
    .map(clip);

  const labelledNumbers = labelledLines(lines, NUMBERS_LABEL, NUMBERS_HEADING);
  const keyNumbers = (labelledNumbers.length > 0
    ? labelledNumbers
    : lines.filter((line) => line.text && KEY_NUMBER.test(line.text)).map((line) => line.text))
    .slice(0, SUMMARY_LINE_LIMIT)
    .map(clip);

  const docMatch = body.match(/\]\([^)\s]*\/issues\/[^)\s#]+#document-([A-Za-z0-9_.-]+)\)/);
  return { conclusionLines, keyNumbers, linkedDocumentKey: docMatch?.[1] ?? null };
}

/** The document key that is always the deliverable when present (PEN-1298 CPO rule). */
export const DELIVERY_REPORT_DOCUMENT_KEY = "report";

/**
 * Pick the deliverable document (PEN-1297, rule set by CPO in PEN-1298): the
 * `report` document wins; otherwise the most recently updated one. `source`
 * says which branch applied and `documentCount` lets the card show 另有 N 份.
 * `documents` must be ordered most recently updated first.
 */
export function pickDeliveryDocument(input: {
  documents: Array<{ key: string; title: string | null }>;
  href: (key: string) => string;
}): AttentionDeliveryDocument | null {
  const { documents } = input;
  if (documents.length === 0) return null;
  const report = documents.find((doc) => doc.key === DELIVERY_REPORT_DOCUMENT_KEY);
  const chosen = report ?? documents[0]!;
  return {
    key: chosen.key,
    title: chosen.title,
    href: input.href(chosen.key),
    source: report ? "report" : "latest_updated",
    documentCount: documents.length,
  };
}

export function missingDeliveryParts(input: {
  conclusionLines: string[];
  keyNumbers: string[];
  hasDocument: boolean;
}): AttentionDeliverySummaryPart[] {
  const missing: AttentionDeliverySummaryPart[] = [];
  if (input.conclusionLines.length === 0) missing.push("conclusion");
  if (input.keyNumbers.length === 0) missing.push("numbers");
  if (!input.hasDocument) missing.push("document");
  return missing;
}
