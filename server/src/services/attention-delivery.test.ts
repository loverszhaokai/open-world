import { describe, expect, it } from "vitest";
import { extractDeliverySummary, missingDeliveryParts, pickDeliveryDocument } from "./attention-delivery.js";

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

  it("ignores counters and unit-less deltas as key numbers", () => {
    const summary = extractDeliverySummary([
      "做完了，1 个提交。",
      "共 2 条评论，3 次重试，等了 2 天。",
      "12 files +1106/-14",
      "延迟 p95 从 820ms 降到 410ms，成本省 $1,200。",
      "留存 +0.8pp，规模 2.3 倍。",
    ].join("\n"));
    expect(summary.keyNumbers).toEqual([
      "延迟 p95 从 820ms 降到 410ms，成本省 $1,200。",
      "留存 +0.8pp，规模 2.3 倍。",
    ]);
  });

  it("counts size, multiplier and decimal-second units, but not plain durations (PEN-1206)", () => {
    const summary = extractDeliverySummary([
      "镜像缓存 87.2G → 20.4G，快照 1.2TB，包体 500MB。",
      "吞吐 1.77×，p99 2.1s。",
      "轮询 600s 一次，等了 24h，共 35 个 install。",
    ].join("\n"));
    expect(summary.keyNumbers).toEqual([
      "镜像缓存 87.2G → 20.4G，快照 1.2TB，包体 500MB。",
      "吞吐 1.77×，p99 2.1s。",
    ]);
  });

  it("reads 1920×1080 as a dimension, not a multiple (PEN-2078 r1)", () => {
    const summary = extractDeliverySummary([
      "首图改成 1920×1080，缩略图 512 × 512，预览排成 2×2 grid。",
      "压缩比 1.77×。",
    ].join("\n"));
    expect(summary.keyNumbers).toEqual(["压缩比 1.77×。"]);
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

describe("pickDeliveryDocument (PEN-1297, rule from PEN-1298)", () => {
  const href = (key: string) => `/PEN/issues/PEN-1#document-${key}`;

  it("returns null when the issue has no document", () => {
    expect(pickDeliveryDocument({ documents: [], href })).toBeNull();
  });

  it("prefers the report document even when another one is newer", () => {
    expect(pickDeliveryDocument({
      documents: [{ key: "notes", title: "Notes" }, { key: "report", title: "Report" }],
      href,
    })).toEqual({
      key: "report",
      title: "Report",
      href: "/PEN/issues/PEN-1#document-report",
      source: "report",
      documentCount: 2,
    });
  });

  it("falls back to the most recently updated document when there is no report", () => {
    // PEN-912 shape: daily + today, no report.
    expect(pickDeliveryDocument({
      documents: [{ key: "today", title: "Today" }, { key: "daily", title: "Daily" }],
      href,
    })).toEqual({
      key: "today",
      title: "Today",
      href: "/PEN/issues/PEN-1#document-today",
      source: "latest_updated",
      documentCount: 2,
    });
  });
});
