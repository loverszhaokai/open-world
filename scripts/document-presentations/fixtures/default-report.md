# 双层报告交付验收样本

结论：报告应该在同一页面提供面向人的视觉解释和面向 AI 的完整原文。本报告为新的生产流程验收样本，不是营销业务报告。

## 问题与范围

此前具备 revision-bound presentation 能力，但生产技能仍把图解标为可选。新报告需要走默认交付入口，不能用既有迁移样本代替。

## 方案与依据

一个报告由完整 Markdown 正文与自包含 HTML 视觉层组成。先保存正文，再上传图解，绑定准确 revision 与 SHA-256，最后读回核验。正文有独立版本；新正文不能沿用旧图解绑定。

视觉层使用四个单元：结论、两类读者、交付流程、失败行为。点击“正文更新后”可查看旧图解为何不能继续代表新正文。这是流程示例，不是实时监控，也不包含业务指标。

## 完整证据

实现依据是当前仓库的文档 presentation API 与 bundled report helper。验收必须检查 revision、attachment hash、version 和实际附件字节。仅 HTTP 绑定成功不代表最终读取的一致性；正文或图解发生并发改变时应停止并重新核对。

## 限制与安全

图解运行在现有沙箱中，不能调用主站 API。本样本不证明技能已经全局上线，也不改变业务审批、文档锁或审阅冻结。图解不可用时完整正文仍可读；交付状态应明确为未完成，不应默默宣称双层成功。

## 来源

- 仓库：skills/paperclip/references/report-delivery.md
- 仓库：skills/paperclip/scripts/deliver-report.mjs
- 仓库：doc/document-presentations.md

## 下一步

审查候选提交及验证证据；由 CAO 衔接正式发布。发布后在全新 agent run 中确认技能包包含新的默认指令及 helper，再确认报告的真实入口。

验收全文终点：原文没有被视觉摘要替代。
