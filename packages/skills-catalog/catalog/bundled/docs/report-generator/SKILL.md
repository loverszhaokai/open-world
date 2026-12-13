---
name: report-generator
description: >
  Turn Markdown, CSV, SQL output or structured analysis into a traceable,
  offline-readable interactive HTML report (report.json → validate → render),
  and use it as the default visual layer for human-facing documents.
  Instructions and rendered labels are Chinese. 适用于增长 / 留存 / 实验 / 归因
  报告、诊断、方案与日报。
key: paperclipai/bundled/docs/report-generator
recommendedForRoles:
  - analyst
  - engineer
  - operations
tags:
  - report
  - html
  - analytics
  - visualization
defaultInstall: true
requires:
  - python3
---

# Analytics Report Design System

> Reading note for catalog browsers: this skill renders analytics reports whose
> instructions, templates and on-page labels are written in Chinese. The
> pipeline itself is language-neutral (`report.json` → `scripts/validate.py` →
> `scripts/render.py` → self-contained HTML), but the shipped renderer emits
> Chinese UI strings, so install it where Chinese reports are the expected
> output.

业务分析与表达分离：LLM 提取事实、组织层次、建议组件；代码计算、校验、绘图和渲染。不得由页面美化引入新事实或提高结论确定性。

## 什么时候用

- 要把数据分析、复盘、归因、诊断或方案做成给人读的汇报，而不只是一段结论文字。
- 公司把本技能设为文档图解层的默认样式（见下节），任何判定需要图解的文档都走这条路。
- 已有多份汇报格式不一，要统一成同一套结构和样式。

## 什么时候不用

- 只需要一两句结论或一张表，做成页面反而增加阅读成本。
- 原始数据还没核对清楚：先把口径、窗口、分母对齐，再渲染。
- 需要漏斗、堆叠、热力、散点、流程、时间轴等本渲染器尚未支持的专用图形，且不接受降级为表格（见「能力与降级」）。

## 工作方式

1. 收集输入文件、原始 Markdown、数据表及来源；保留原文快照。阅读 [提取规则](prompts/extract.md)，输出符合 [Report Schema](schemas/report.schema.json) 的 JSON。原文放入 `original_markdown`；来源必须包含定位信息与原始摘录。不得把用户给的标题示例数字当成实际数据。
2. 阅读 [组织规则](prompts/organize.md) 与 [设计规范](references/design-system.md)，重排信息。首页优先展示 3–5 个发现，不强行补足。指标必须绑定数据集行列；图表、表格和 KPI 共享值，不重复手填。
3. `python scripts/validate.py report.json`。依赖：Python 3.10+ 与 `jsonschema`（环境缺少时按可用环境安装）。校验失败先修复，禁止绕过。原文证据是否支持结论仍需人工/Agent 阅读核验。
4. `python scripts/render.py report.json -o report.html`。内置模板确定性渲染，CSS/JS/SVG 内嵌，无外部 API。已有文件不覆盖，除非传 `--force`。不执行输入 HTML、JS 或 SQL。
5. `python scripts/browser_test.py report.html`。需要 Playwright 与 Chromium（也可用 `REPORT_BROWSER_PATH` 指定已有浏览器）；依赖不可用时明确记录未验证，不声称浏览器通过。再按 [复核规则](prompts/review.md) 检查数据、主张及阅读体验。
6. 交付原始输入、JSON、HTML 与验证记录；保留原有发布/审批门槛。此 Skill 不授权向外发送或发布报告。在 Paperclip 上沿用任务自身交付机制。

走查示例：[Markdown → report.json → HTML](examples/markdown-to-report.md)（带数据表的分析报告）、[没有数据表的文档图解层](examples/document-illustration.md)。

## 作为文档图解层的默认样式

公司可以把本技能定为**文档图解层的默认渲染器**：凡是判定需要图解的文档（报告 / 分析 / 归因 / 诊断 / 方案 / 要拍板的文档 / 每天给人看的日报），正文仍是完整 Markdown，图解层由本技能渲染成 HTML 并绑定到同一份文档。分工：公司自己的图解层技能（如 `illustrated-version`）管什么时候做、硬规则、绑定与自检；本技能管 JSON 怎么写、页面怎么渲染和校验。

**30 秒判据**：读者只看执行摘要、KPI 卡和粗体，30 秒内要能说出 **是什么、为什么、要我干嘛**。落到 JSON 字段上：

- `summary`：一句话结论，先结果再原因；数字带单位和口径，照原文不改写，推算的标「推算」。
- `metrics`：最多 3–5 个 KPI，绑数据集行列，有基准就填 `baseline`，`direction` 写对。
- `findings`：首页 3–5 条，`status` 标清；每条不超过 2 行。
- 要人拍板：一个 `sections` 条目（如 `id: decision`，标题「要你选」），每个选项一个 `text` block（`status: hypothesis`），写「选它会怎样 + 代价」，推荐项以「推荐：」开头；拍板后把结果写进 `actions`。
- 术语第一次出现时在该章节 `summary` 或 `text` block 里给一句人话（渲染器暂无单独词典组件）。
- 任何一段不超过 2 行；不写套话；不为了好看加原文没有的数字或结论。

**没有数据表的文档也走这条路**：`metrics` 可以为空，`datasets` 可以为空；`sections` 用 `text` block 讲清楚。`sources` 至少要有一条（可以就是这份 Markdown 文档本身：`locator` 写文档的站内定位，如 `<ISSUE-KEY>#document-<key>`，`excerpt` 摘原句），`coverage` 不能为空。

**日报等代码出数的文档**：出数脚本直接写 `report.json` 再调 `scripts/render.py`，渲染失败只报错、不拖垮数据；agent 只负责绑定。

把 `report.json` 一并作为附件或放进工作目录，下次改正文时直接改 JSON 重渲染，不要从 HTML 反推。

## 链接规则：有地方可去的名字都要带链接

实体只给名字、不给去处，读者「想看看都没地方去」。**形式**：`名字 (link)`。

- Markdown 正文：用标准 Markdown 链接语法（名字在方括号里，地址在后面的圆括号里）；一个实体有几个去处就都给，如「某素材（视频 · 落地页 两个链接都给）」。
- report.json 的 `summary` / `findings[].text` / `text` block / 表格文本列 / `actions[].text|acceptance`：直接写 `名字 (https://…)`。渲染器会把允许清单内的主机变成可点的「链接↗」；清单外的主机在 HTML 层只显示短地址文字（平台预览沙箱不放行），所以**完整链接必须同时出现在 Markdown 正文**。允许清单见 `scripts/render.py` 的 `LINK_HOSTS`，与宿主平台 HTML 预览的允许清单保持一致；换部署环境时同步改这两处。
- 表格里有一列实体名时，另加一列「链接」或把链接写进名字列；素材表给「视频 / 图片」列。

**实体 → 去处**（原始数据里有 id 或 URL 就必须拼出来；拼不出来的写「无链接（原因）」，不能只留名字）：

| 实体 | 去处 | 链接写法 |
|---|---|---|
| 内部系统里的对象（投放 campaign / adset、实验、报表行） | 该系统的详情页 | 按系统自己的 URL 模板拼 id 和时间范围；时间范围用报告自己的窗口 |
| 素材 / 附件 / 截图 | 素材文件本身 + 它指向的落地页 | 直接给文件 URL（图片可以用 Markdown 图片语法内联）+ 落地页 URL |
| 任务 / 文档 / 评论 | 站内 | `<ISSUE-KEY>`、`<ISSUE-KEY>#document-<key>`、`#comment-<id>` |
| wiki / 看板图表 / 表格 / 聊天消息 | 原页面 | 完整 URL（放 Markdown 正文；聊天里用 Markdown 链接语法，别只贴裸地址） |

**自检**（交付前）：把文中出现的实体名列一遍，每个都能点到去处；素材没有图或视频链接的要么补上，要么注明原始数据里没有。`scripts/test_invariants.py` 的 `test_entity_links_in_text` 保证渲染器对允许清单内外的处理不回退。

## 数据不可变约束

- 保留数值、分母、统计窗口、时区、单位、筛选条件、去重方式、基准与引用。缺失值是 `null`，展示 `—`，不可变成零；时间缺口不可插值。
- KPI 相对变化为 `(当前值−基准)/abs(基准)`；零基准无相对变化，展示“不适用”。百分比指标仍按原单位呈现；百分点差应显式区分，禁止混称。
- `observed` 为观测，`supported` 为有证据支持的解释，`hypothesis` 为待验证假设，`excluded` 为已排除因素；排除结论也需要证据。相关性不是因果。
- 所有文本都安全转义；来源链接仅允许 HTTP(S)。不要为了复现视觉抓取或执行原始页面脚本。
- Schema/引用/计算错误、事实失真、关键证据遗漏为交付阻断项，评分不能抵消。

## 能力与降级

内置 KPI、摘要、发现/风险/假设/排除提示、行动清单、章节折叠、表格、折线图、横向条形图、经过闭合校验的瀑布图、证据/历史、条件格式、三种阅读模式、目录、进度、移动抽屉和打印。趋势输入使用 ISO 日期；离散观测点之间断开超过声明采样间隔的连线。

漏斗、堆叠、热力、散点、流程和时间轴有选型规范，但此渲染器暂以原始表格显示，并显式标明降级。需要这些专用图形时扩展渲染器与测试，不能伪装成已支持。`chart` 未指定时默认表格，Agent 负责依据语义选择，而非按字段名猜测。

示例为合成数据，不能用于真实业务判断：[示例 JSON](examples/demo.json)。四类场景的必要信息见 [场景清单](references/scenarios.md)。样式依据产品侧给定的视觉参数，不声称复刻任何具体历史页面。

## 在 Paperclip 上交付

Paperclip 把 HTML 附件和文档图解层放在**两层 `srcdoc` 沙箱 iframe** 里预览（`sandbox="allow-scripts"`，CSP `default-src 'none'; frame-src 'none'`，没有 `allow-same-origin` / `allow-popups`）。由此带来的约束：

- **页内跳转**：`about:srcdoc` 文档里指向 `#id` 的锚点会按宿主页 URL 解析，默认动作变成整帧导航并被 `frame-src 'none'` 拦下（Chrome 显示 "This content is blocked"）。`templates/report.js` 已改为用 `location.hash` 做同文档跳转，目录、跳到正文、来源引用都走这条路径；自定义模板不要去掉这段，也不要用 `history.pushState`（`about:srcdoc` 下会抛 SecurityError）。
- **外链**：预览里只放行允许清单内的主机（`target="_blank" rel="noopener noreferrer"`）。`render.py` 只对清单内主机输出链接元素，其余来源 URL 以纯文本展示；完整链接写进 Markdown 正文。不要引用任何外部图片、字体、脚本。
- **正文别写资源字面量**：交付侧的 lint 用正则扫整份 HTML（含转义后的正文文本），出现资源属性（指向文件的 href / src / srcset / poster 写法）、`@import` 或 CSS 的 url 函数（不分大小写，JS 里构造 URL 的写法也算）就拒收。讲代码时改写成「href 属性」「URL 解析」这类说法，或把代码放进 Markdown 正文。
- **打印**：沙箱里 `window.print()` 可能无效；要打印或导出 PDF 时下载附件后在浏览器里打开。
- **绑定到文档**：报告既是文档又是图解层。用 paperclip skill 的 `scripts/deliver-report.mjs`，manifest 里 `markdownPath` 给完整 Markdown，`htmlPath` 给 `render.py` 输出的 HTML；先不带 `--apply` 校验（含外链/资源 lint），再 `--apply`，以回读 `verified: true` 为准。改了正文要连同新 HTML 一起重绑。
- **自检**：`scripts/browser_test.py` 会额外在同构的两层 `srcdoc` 沙箱里点击目录链接，确认帧 URL 仍是 `about:srcdoc#…` 且页面没有被替换。
