# 走查示例：没有数据表的文档也能做图解层

Walkthrough for a decision memo with no metrics and no datasets: the same
pipeline renders the illustrated layer bound to the document. Content is
Chinese, matching the renderer.

合成示例，不代表任何真实故障。

## 1. 输入：一份要人拍板的文档

```markdown
# 任务队列重试策略：要你选

## 原因

失败任务按固定 30 秒无限重试，积压期间 92% 的消费时间花在同一批失败任务上。

## 候选方案

- A：指数退避 + 重试上限 5 次。一天内可上线；超过上限的任务需人工补跑，预计每天十几条。
- B：失败任务进死信队列，单独消费。不丢任务、可重放；多一套消费者要维护，排期约一周。

## 附录

历史告警记录略。
```

没有数据表、没有 KPI —— 这类文档**照样走同一条路**：`metrics` 和 `datasets` 留空数组，
用 `sections` 的 `text` block 把选项讲清楚。

## 2. 关键写法

- `sources` 至少一条，可以就是这份文档本身：`locator` 写站内定位
  （`<ISSUE-KEY>#document-<key>`），`excerpt` 摘原句。`coverage` 不能为空。
- 决策章节 `id: decision`、标题「要你选」；每个选项一个 `text` block，
  写「选它会怎样 + 代价」，推荐项以「推荐：」开头，`status` 用 `hypothesis`。
- 术语（这里是「死信队列」）第一次出现就在同章节用一句人话解释。
- 正文里被挪到附录的内容在 `coverage` 里标 `appendix`，不要悄悄丢掉。
- 拍板之后把结果写进 `actions`，并把结论回写到 Markdown 正文。

完整 `report.json`：

```json
{
  "schema_version": "1.0",
  "report": {
    "id": "queue-retry-decision",
    "title": "任务队列重试策略：要你选",
    "type": "decision_memo",
    "updated_at": "2026-12-09",
    "language": "zh-CN",
    "owner": "示例值班工程师",
    "scope": "只覆盖重试策略选择；不改告警阈值，不涉及扩容预算",
    "synthetic": true
  },
  "summary": "队列积压的直接原因是失败任务按固定 30 秒无限重试，占满了消费者（示例场景）。有两个方向：A 指数退避 + 上限 5 次（改动小、丢任务风险需人工补），B 失败任务进死信队列单独消费（不丢任务、多一套消费者要维护）。推荐 A，先止血，B 作为下一步。",
  "findings": [
    {
      "text": "积压期间 92% 的消费时间花在重复失败的同一批任务上。",
      "status": "observed",
      "source_ids": [
        "D1"
      ]
    },
    {
      "text": "固定间隔无限重试与积压同时出现，改成退避能否解决仍待上线验证。",
      "status": "hypothesis",
      "source_ids": [
        "D1"
      ]
    }
  ],
  "metrics": [],
  "sections": [
    {
      "id": "decision",
      "title": "要你选",
      "summary": "两个选项都止血，差别在「要不要多维护一套消费者」。",
      "blocks": [
        {
          "type": "text",
          "text": "推荐：A 指数退避 + 重试上限 5 次。选它会怎样：一天内能上线，失败任务不再占满消费者；代价：超过 5 次的任务直接失败，需要人工按日志补跑（预计每天十几条）。",
          "status": "hypothesis",
          "source_ids": [
            "D1"
          ]
        },
        {
          "type": "text",
          "text": "B 死信队列。选它会怎样：失败任务全部留底、可重放，不需要人工补；代价：多一套消费者和监控要维护，排期约一周，且仍需要先做 A 的退避。",
          "status": "hypothesis",
          "source_ids": [
            "D1"
          ]
        },
        {
          "type": "text",
          "text": "术语：死信队列指专门存放「重试仍失败」任务的独立队列，由单独的消费者处理，不占用主队列吞吐。",
          "status": "observed",
          "source_ids": [
            "D1"
          ]
        }
      ]
    }
  ],
  "datasets": [],
  "sources": [
    {
      "id": "D1",
      "title": "本文档正文（示例）",
      "locator": "<ISSUE-KEY>#document-queue-retry-decision",
      "excerpt": "失败任务按固定 30 秒无限重试；积压期间 92% 的消费时间用于重复失败任务。两个方向：指数退避 + 上限；死信队列。"
    }
  ],
  "actions": [
    {
      "text": "按拍板结果落地重试策略，并把结论写回本文档",
      "owner": "示例值班工程师",
      "due": "拍板后 1 个工作日",
      "acceptance": "重试间隔与上限可在配置里核对；积压指标回到正常区间；文档里记录选了哪个方案和原因"
    }
  ],
  "history": [
    {
      "date": "2026-12-09",
      "text": "首版，等待拍板。"
    }
  ],
  "coverage": [
    {
      "locator": "正文「原因」段",
      "disposition": "retained",
      "target": "summary / findings"
    },
    {
      "locator": "正文两个候选方案段",
      "disposition": "retained",
      "target": "sections.decision"
    },
    {
      "locator": "正文附录的历史告警记录",
      "disposition": "appendix",
      "target": "original_markdown"
    }
  ],
  "original_markdown": "# 任务队列重试策略：要你选\n\n## 原因\n\n失败任务按固定 30 秒无限重试，积压期间 92% 的消费时间花在同一批失败任务上。\n\n## 候选方案\n\n- A：指数退避 + 重试上限 5 次。一天内可上线；超过上限的任务需人工补跑，预计每天十几条。\n- B：失败任务进死信队列，单独消费。不丢任务、可重放；多一套消费者要维护，排期约一周。\n\n## 附录\n\n历史告警记录略。\n",
  "theme": "professional_light"
}
```

## 3. 校验与渲染

```sh
python scripts/validate.py report.json
python scripts/render.py report.json -o report.html
```

实际结果：`validate.py` 返回 `{"ok": true, "errors": []}`；`render.py` 产出约 13 KB
单文件 HTML，章节依次为 **执行摘要 → 要你选 → 决策与行动 → 证据与附录 → 历史记录**。
`metrics` 为空时「核心指标」整段不渲染，不会留空壳。

## 4. 30 秒判据自检

读者只看执行摘要和粗体，30 秒内要能说出：

- **是什么**：队列积压，重试策略要改。
- **为什么**：固定 30 秒无限重试占满消费者（92% 消费时间）。
- **要我干嘛**：在 A / B 之间拍一个；推荐 A。

任何一段超过 2 行、看不出「要我干嘛」，就回去改 JSON，不要靠排版补救。

## 5. 绑定

正文（完整 Markdown）+ 本 HTML 一起绑到同一份文档：用 paperclip skill 的
`scripts/deliver-report.mjs`，先不带 `--apply` 过一遍校验（含外链 / 资源字面量 lint），
再 `--apply`，以回读 `verified: true` 为准。
