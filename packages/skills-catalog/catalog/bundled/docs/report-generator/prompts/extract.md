# 原始输入 → 结构化事实

将每个原文段落归类为 KPI / Finding / Comparison / Time Series / Attribution / Funnel / Process / Event / Exclusion / Hypothesis / Action / History / Evidence；允许一段对应多个对象。

保留完整 `original_markdown`，为每份来源给出 id、标题、locator（文件/SQL 查询标识/章节/行号）、excerpt（原始证据）、可选 URL。数据集引用来源，并记录 window、baseline_window、timezone、definition、filters、unit；若不明确，写“未提供”，在 `limitations` 说明，不自行猜测。

JSON 数字保留原精度，展示精度独立指定。列顺序固定，行长度必须匹配；空值用 null。每个事实块引用 source_ids，不能只链接自己生成的摘要。核对原文每一张表、公式、例外、限制、历史更新在新稿中的去向：保留 / 同义合并 / 仅原文附录，逐项记录在 coverage。所有数据行需保留，不因为首页精简而删除。

每个实体（campaign、adset、ad / 素材、任务、文档、页面）在提取时把它的 id 和 URL 一起记下；写进 `summary` / `findings` / `text` / 表格文本列时用 `名字 (url)`，表格里素材另给「视频 / 图片」和「落地页」列。原始数据里确实没有 URL 也拼不出去处的，写「无链接（原因）」，不要只留名字（规则见 SKILL.md「链接规则」）。

遇到原始数据互相冲突：保留两个版本及出处，写限制，暂停冲突结论。不要静默取平均或挑选更适合标题的数值。Schema 可以校验结构和引用，不能证明摘录真实或完整；必须另做原文逐项对照。
