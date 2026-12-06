import type { AttentionDeliverySummaryPart } from "@paperclipai/shared";

/** Delivery cards older than this are pinned to the top of the desk (PEN-1076). */
export const DELIVERY_OVERDUE_MS = 24 * 60 * 60 * 1_000;

const SUMMARY_LINE_LIMIT = 3;
const SUMMARY_LINE_LENGTH = 160;

const CONCLUSION_LABEL = /^(?:结论|conclusion|summary|tl;?dr)\s*[:：]\s*/i;
const NUMBERS_LABEL = /^(?:关键数字|关键数据|数字|key numbers?|numbers?|metrics?)\s*[:：]\s*/i;
const SECTION_HEADING = /^#{1,6}\s+/;
const CONCLUSION_HEADING = /^(?:结论|conclusion|summary|tl;?dr)\s*$/i;
const NUMBERS_HEADING = /^(?:关键数字|关键数据|key numbers?|metrics?)\s*$/i;

// A number that means something to a reader: a percentage, a unit, a currency
// or a signed delta. Bare digits (dates, ids, SHAs, issue keys) do not count.
const KEY_NUMBER =
  /(?:[$¥€]\s?\d[\d,.]*|(?<![\w.])[+\-−±]\d[\d,.]*\s*(?:%|pp)?|(?<![\w.\-])\d[\d,.]*\s*(?:%|pp|bp|万|亿|千|k\b|K\b|M\b|B\b|x\b|倍|人|个|张|条|次|单|天|小时|分钟|ms\b|s\b|h\b|美元|元|刀))/;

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
