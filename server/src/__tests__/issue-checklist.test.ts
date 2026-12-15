import { describe, expect, it } from "vitest";
import {
  appendChecklist,
  classifyChecklistKind,
  extractFirstMarkdownBlock,
  isChecklistAutoAttachEnabled,
  parseManualChecklist,
} from "../services/issue-checklist.js";

describe("classifyChecklistKind (PEN-227 §2.3)", () => {
  it.each([
    ["Amplitude dashboard 补指标", "amplitude-dashboard"],
    ["push 上线后监控 +24h", "release-monitoring"],
    ["npp 发版监控", "release-monitoring"],
    ["campaign 12-10 投放复盘", "campaign-review"],
    ["LAL3 adset 预算", "campaign-review"],
    ["Amplitude dashboard 投放 CPA", "amplitude-dashboard"],
    ["OpenWorld push 发布车上线", null],
    ["修复 LocalAll 列表", null],
    ["随便一张单", null],
  ])("%s -> %s", (title, kind) => expect(classifyChecklistKind(title)).toBe(kind));
});

describe("manual /checklist", () => {
  it("parses aliases and ignores unknown", () => {
    expect(parseManualChecklist("请补 /checklist release")).toBe("release-monitoring");
    expect(parseManualChecklist("/checklist campaign")).toBe("campaign-review");
    expect(parseManualChecklist("/checklist nope")).toBeNull();
    expect(parseManualChecklist(null)).toBeNull();
  });
});

describe("block extraction + append", () => {
  const doc = "# t\n\n```markdown\n### 验收清单\n- [ ] a\n```\n\n```markdown\nsecond\n```\n";
  it("takes the first markdown fence", () => expect(extractFirstMarkdownBlock(doc)).toBe("### 验收清单\n- [ ] a"));
  it("appends once, marker makes it idempotent", () => {
    const once = appendChecklist("desc", "campaign-review", "BLOCK")!;
    expect(once).toBe("desc\n\n<!-- checklist:campaign-review v1 -->\nBLOCK\n");
    expect(appendChecklist(once, "campaign-review", "BLOCK")).toBeNull();
    expect(appendChecklist(null, "campaign-review", "BLOCK")).toBe("<!-- checklist:campaign-review v1 -->\nBLOCK\n");
  });
});

describe("kill switch", () => {
  it("is on by default and off with 0/false/off", () => {
    expect(isChecklistAutoAttachEnabled({})).toBe(true);
    expect(isChecklistAutoAttachEnabled({ PAPERCLIP_ISSUE_CHECKLIST_AUTOATTACH: "0" })).toBe(false);
    expect(isChecklistAutoAttachEnabled({ PAPERCLIP_ISSUE_CHECKLIST_AUTOATTACH: "off" })).toBe(false);
  });
});
