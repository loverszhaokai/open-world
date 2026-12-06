import { describe, expect, it } from "vitest";
import { extractDeliverySummary, missingDeliveryParts } from "./attention-delivery.js";

describe("extractDeliverySummary", () => {
  it("prefers explicit 结论 / 关键数字 labels", () => {
    const summary = extractDeliverySummary([
      "收到，下面是结果。",
      "结论：方案 B 更好。",
      "关键数字：CTR +12%",
      "关键数字：成本 3.2 万",
    ].join("\n"));
    expect(summary.conclusionLines).toEqual(["方案 B 更好。"]);
    expect(summary.keyNumbers).toEqual(["CTR +12%", "成本 3.2 万"]);
  });

  it("reads lines under 结论 / 关键数字 headings", () => {
    const summary = extractDeliverySummary([
      "## 结论",
      "- 第一条",
      "- 第二条",
      "## 关键数字",
      "- DAU 1.2M",
      "## 其他",
      "- 不相关 50%",
    ].join("\n"));
    expect(summary.conclusionLines).toEqual(["第一条", "第二条"]);
    expect(summary.keyNumbers).toEqual(["DAU 1.2M"]);
  });

  it("falls back to the first prose lines and lines with units, skipping ids and SHAs", () => {
    const summary = extractDeliverySummary([
      "PEN-980 is queued for `pc-2026.12.06-08` (commit `f08d5ef589`).",
      "",
      "```",
      "Android control 1.909 │ v3 1.854（−2.9%）",
      "```",
      "- **Dry run** passed on 12-06.",
      "- iOS 每组约 1.1 万新用户，±2% 以内先当噪声看。",
      "- Fourth line is dropped.",
    ].join("\n"));
    expect(summary.conclusionLines).toEqual([
      "PEN-980 is queued for pc-2026.12.06-08 (commit f08d5ef589).",
      "Dry run passed on 12-06.",
      "iOS 每组约 1.1 万新用户，±2% 以内先当噪声看。",
    ]);
    expect(summary.keyNumbers).toEqual([
      "Android control 1.909 │ v3 1.854（−2.9%）",
      "iOS 每组约 1.1 万新用户，±2% 以内先当噪声看。",
    ]);
  });

  it("finds the first in-app document link", () => {
    expect(extractDeliverySummary("见 [报告](/PEN/issues/PEN-627#document-report) §8").linkedDocumentKey).toBe("report");
    expect(extractDeliverySummary("见 [外链](https://example.com/x#document-report)").linkedDocumentKey).toBeNull();
  });

  it("returns an empty summary for a missing comment", () => {
    expect(extractDeliverySummary(null)).toEqual({ conclusionLines: [], keyNumbers: [], linkedDocumentKey: null });
  });
});

describe("missingDeliveryParts", () => {
  it("lists every absent part in a stable order", () => {
    expect(missingDeliveryParts({ conclusionLines: [], keyNumbers: [], hasDocument: false }))
      .toEqual(["conclusion", "numbers", "document"]);
    expect(missingDeliveryParts({ conclusionLines: ["a"], keyNumbers: ["1%"], hasDocument: true })).toEqual([]);
  });
});
