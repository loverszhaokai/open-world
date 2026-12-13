# 走查示例：Markdown 周报 → report.json → HTML

Walkthrough of the full pipeline on a small weekly growth review: input Markdown
→ `report.json` → validate → render. Content is Chinese, matching the renderer.

全部数字为合成示例，不能用于业务判断。

## 1. 输入：别人给的原始 Markdown

```markdown
# 分享渠道周度复盘 W49

本周分享新增 4820，上周 5128。渠道 A 2180（上周 2114），渠道 B 2640（上周 3014）。
点击 A 11240、B 16930。点击按设备去重，新增为点击后 7 日内首次激活。

下一步：拉渠道 B 落地页改版前后的分日漏斗。
```

典型问题：数字散在句子里、没有窗口和时区、没有转化率口径、没有来源定位、实体没有去处。

## 2. 提取（[提取规则](../prompts/extract.md)）

逐段归类后补齐缺口，**不自己造数**：

| 原文片段 | 归类 | 落到 JSON |
|---|---|---|
| 新增 4820 / 5128 | KPI + 基准 | `metrics.installs` 绑 `datasets.current` 的行列 |
| A / B 的点击与新增 | 数据表 | `datasets.current` 的行 |
| 「点击按设备去重…」 | 口径 | `datasets.current.definition` |
| 「下一步：拉分日漏斗」 | 行动 | `actions[0]`，补负责人、期限、验收 |
| 原文整体 | 原文快照 | `original_markdown` + `coverage` |

窗口、时区、基准窗口原文没写，必须回查来源补上；查不到就写「未提供」并进 `limitations`，不要猜。

## 3. 组织（[组织规则](../prompts/organize.md)）

- 首页只放 2 条发现：一条观测（渠道 B 下降 -12.4%），一条假设（落地页改版与转化率下降同期，未验证因果）。
- 明细表列多，`chart` 用 `table`；想要柱状图就另建一个**只有两列**的数据集（校验器要求 `line` / `bar` / `waterfall` 恰好「标签或日期 + 数值」两列）。
- 转化率同时写百分点差和相对变化：`-1.5pp（相对 -8.1%）`，不混称。
- 渠道名后面带链接（见 SKILL.md「链接规则」），合计行没有对应页面就写「无链接（原因）」。

完整 `report.json`：

```json
{
  "schema_version": "1.0",
  "report": {
    "id": "share-weekly-2026-w49",
    "title": "分享渠道周度复盘 · W49",
    "type": "growth_review",
    "updated_at": "2026-12-08",
    "language": "zh-CN",
    "owner": "示例分析负责人",
    "scope": "2026-12-01 ~ 2026-12-07 分享点击与新增，对比上周同口径",
    "synthetic": true
  },
  "summary": "分享新增 4,820（示例数据），环比 -6.0%（上周 5,128），下降全部来自渠道 B（2,640，环比 -12.4%）；渠道 A 2,180，环比 +3.1%。点击→新增转化率 17.1%，上周 18.6%，差 -1.5pp（相对 -8.1%）；口径为点击按设备去重、新增取点击后 7 日窗口。",
  "findings": [
    {
      "text": "渠道 B 新增环比 -12.4%，是本周总量下降的主要来源。",
      "status": "observed",
      "source_ids": [
        "S1"
      ]
    },
    {
      "text": "点击→新增转化率由 18.6% 降至 17.1%，与 B 的落地页改版时间重合，尚未验证因果。",
      "status": "hypothesis",
      "source_ids": [
        "S1"
      ]
    }
  ],
  "metrics": [
    {
      "id": "installs",
      "label": "分享新增",
      "point": {
        "dataset_id": "current",
        "row": 2,
        "column": "installs"
      },
      "baseline": {
        "dataset_id": "current",
        "row": 2,
        "column": "installs_prev"
      },
      "direction": "higher_is_better"
    },
    {
      "id": "cvr",
      "label": "点击→新增转化率",
      "point": {
        "dataset_id": "current",
        "row": 2,
        "column": "cvr"
      },
      "baseline": {
        "dataset_id": "current",
        "row": 2,
        "column": "cvr_prev"
      },
      "direction": "higher_is_better"
    }
  ],
  "sections": [
    {
      "id": "by-channel",
      "title": "分渠道拆解",
      "summary": "渠道 B 贡献了全部净下降；A 与其它渠道环比持平。",
      "blocks": [
        {
          "type": "dataset",
          "dataset_id": "installs_by_channel",
          "core": true
        },
        {
          "type": "dataset",
          "dataset_id": "current",
          "core": true
        },
        {
          "type": "text",
          "text": "B 的落地页在 12-03 改版，与转化率下降同期；需要拉改版前后的分日数据再判断，不在本周结论内。",
          "status": "hypothesis",
          "source_ids": [
            "S1"
          ]
        }
      ]
    }
  ],
  "datasets": [
    {
      "id": "current",
      "title": "分渠道分享新增与转化率",
      "unit": "次 / 人 / %",
      "window": "2026-12-01 至 2026-12-07",
      "baseline_window": "2026-11-24 至 2026-11-30",
      "timezone": "UTC",
      "definition": "点击按设备去重；新增为点击后 7 日内首次激活；转化率 = 新增 / 点击",
      "filters": "仅分享渠道，排除内部测试账号",
      "source_ids": [
        "S1"
      ],
      "columns": [
        {
          "key": "channel",
          "label": "渠道",
          "type": "text"
        },
        {
          "key": "clicks",
          "label": "点击",
          "type": "number",
          "precision": 0
        },
        {
          "key": "installs",
          "label": "新增",
          "type": "number",
          "precision": 0,
          "baseline_column": "installs_prev",
          "direction": "higher_is_better"
        },
        {
          "key": "installs_prev",
          "label": "新增（上周）",
          "type": "number",
          "precision": 0
        },
        {
          "key": "cvr",
          "label": "转化率",
          "type": "number",
          "precision": 1,
          "baseline_column": "cvr_prev",
          "direction": "higher_is_better"
        },
        {
          "key": "cvr_prev",
          "label": "转化率（上周）",
          "type": "number",
          "precision": 1
        },
        {
          "key": "link",
          "label": "链接",
          "type": "text"
        }
      ],
      "rows": [
        [
          "渠道 A",
          11240,
          2180,
          2114,
          19.4,
          19.1,
          "https://analytics.example.com/channels/a?window=2026-12-01..2026-12-07"
        ],
        [
          "渠道 B",
          16930,
          2640,
          3014,
          15.6,
          17.9,
          "https://analytics.example.com/channels/b?window=2026-12-01..2026-12-07"
        ],
        [
          "合计",
          28170,
          4820,
          5128,
          17.1,
          18.6,
          "无链接（合计行没有对应页面）"
        ]
      ],
      "chart": "table",
      "limitations": "示例数据，不可用于业务判断；合计行为两渠道汇总，转化率按合计重算而非均值"
    },
    {
      "id": "installs_by_channel",
      "title": "分渠道分享新增",
      "unit": "人",
      "window": "2026-12-01 至 2026-12-07",
      "baseline_window": "2026-11-24 至 2026-11-30",
      "timezone": "UTC",
      "definition": "新增为点击后 7 日内首次激活",
      "filters": "仅分享渠道，排除内部测试账号",
      "source_ids": [
        "S1"
      ],
      "columns": [
        {
          "key": "channel",
          "label": "渠道",
          "type": "text"
        },
        {
          "key": "installs",
          "label": "新增",
          "type": "number",
          "precision": 0
        }
      ],
      "rows": [
        [
          "渠道 A",
          2180
        ],
        [
          "渠道 B",
          2640
        ]
      ],
      "chart": "bar",
      "limitations": "示例数据，不可用于业务判断"
    }
  ],
  "sources": [
    {
      "id": "S1",
      "title": "周度分享明细查询（示例）",
      "locator": "warehouse: share_weekly.sql · 第 1-42 行",
      "excerpt": "渠道 A 点击 11240 新增 2180（上周 2114）；渠道 B 点击 16930 新增 2640（上周 3014）。窗口 2026-12-01 至 2026-12-07，UTC，点击按设备去重。"
    }
  ],
  "actions": [
    {
      "text": "拉渠道 B 落地页改版前后的分日点击→新增漏斗",
      "owner": "示例分析负责人",
      "due": "2026-12-11",
      "acceptance": "改版前后各 7 日分日数据，口径与本周一致，能判断转化率下降是否随改版发生"
    }
  ],
  "history": [
    {
      "date": "2026-12-08",
      "text": "W49 首版，口径与 W48 相同。"
    }
  ],
  "coverage": [
    {
      "locator": "原始 Markdown 的分渠道表",
      "disposition": "retained",
      "target": "datasets.current"
    },
    {
      "locator": "原始 Markdown 的「下一步」段落",
      "disposition": "retained",
      "target": "actions"
    },
    {
      "locator": "原始 Markdown 的历史口径说明",
      "disposition": "merged",
      "target": "datasets.current.definition"
    }
  ],
  "original_markdown": "# 分享渠道周度复盘 W49\n\n本周分享新增 4820，上周 5128。渠道 A 2180（上周 2114），渠道 B 2640（上周 3014）。点击 A 11240、B 16930。点击按设备去重，新增为点击后 7 日内首次激活。\n\n下一步：拉渠道 B 落地页改版前后的分日漏斗。\n",
  "theme": "professional_light"
}
```

## 4. 校验与渲染

```sh
python scripts/validate.py report.json
python scripts/render.py report.json -o report.html
python scripts/browser_test.py report.html     # 需要 Playwright + Chromium
```

本示例的实际结果：

- `validate.py` 输出 `{"ok": true, "errors": []}`，退出码 0。
- 把明细表的 `chart` 写成 `bar` 时会先报
  `current: chart requires label/date + number columns` —— 这是最常踩的一个坑。
- `render.py` 产出约 16 KB 单文件 HTML，CSS / JS / SVG 全内嵌，无外部请求。
- `coverage[].disposition` 只接受 `retained` / `merged` / `appendix`；写别的（例如 `original_only`）校验直接失败。

## 5. 渲染结果

- **执行摘要**：一句话结论 + 两条发现，带「观测事实」/「待验证假设」标。
- **核心指标**：`分享新增 4,820`，下方 `-6.0% · 恶化（幅度提醒，非显著性）`；`转化率 17.1`，`-8.1% · 恶化`。方向由 `direction: higher_is_better` 决定，幅度提醒不等于统计显著。
- **分渠道拆解**：先柱状图（内嵌 SVG，`aria-label` 为图表标题），再明细表；表格里「新增」「转化率」两列设了 `baseline_column`，恶化单元格渲染成 `num warning`。
- **链接列**：允许清单外的主机不输出链接元素，只显示短地址文字（如 `analytics.example.com/channels/a`），完整 URL 保留在 Markdown 正文里。渲染出的 HTML 里只有页内锚点，没有任何指向外部的链接。
- **证据与附录**：来源 S1 的 `locator`（`warehouse: share_weekly.sql · 第 1-42 行`）与原始摘录；三种阅读模式共用同一份 JSON。

## 6. 交付

原始 Markdown、`report.json`、`report.html`、校验记录（含 `browser_test.py` 是否真的跑过）一起交。
下次改正文直接改 JSON 重渲染，不要从 HTML 反推。
