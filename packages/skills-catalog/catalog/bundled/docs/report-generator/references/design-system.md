# 视觉与组件契约

Tokens 在 `themes/professional.css` 单点维护：背景 #FFFFFF，标题 #102E44，正文 #24384A，次级 #627384，强调 #00786E，边框 #DCE6EA，辅助 #F6F9FA；严重 #AC2037，一般 #A34308，改善 #155699。颜色辅以文字标识，不单独传达含义。

H1 36/700，H2 26/700，H3 20/600，KPI 36/700，正文 16/1.8，表格 14，辅助 13；内容 1040，目录 264，圆角 12，章节间隔 48，组件间隔 20。白底、轻边框、低饱和，减少阴影装饰。窄屏自适应，打印移除交互控件并展示完整内容。

所有图表注明标题、单位、窗口、基准、口径、限制、来源，附原始表格。表格数字右对齐、等宽数字、同列精度一致；第一列/表头固定，横滚，>8 行限制高度并可展开。

条件格式：先按 direction 判定改善/恶化；higher_is_better 下降为恶化；lower_is_better 上升为恶化；neutral 只提示变化。warning 默认 0.10（含），critical 默认 0.20（含），仅给恶化分级；改善 ≥warning 用蓝色。业务阈值优先；这些是相对变化幅度提示，不是统计显著性。无基准/零基准/缺失不染色。负基准用绝对值作分母；业务上无意义的相对变化应不设比较。

组件输入：ReportHeader ← report；MetricCard ← dataset/row/column/baseline；ExecutiveSummary ← summary + findings；SectionSummary ← section.summary；Finding/Risk/Hypothesis ← blocks；ActionList ← actions（负责人/期限/验收标准）；Chart/DataTable ← dataset；EvidenceBlock ← sources + definition；HistoryAccordion ← history；TableOfContents ← section ids；ViewSwitcher 不复制数据。

表格需要条件格式时，在当前值数字列设置 `baseline_column`（同一行基准列 key）及 `direction`，可附 `warning_threshold` / `critical_threshold`。列的单位和比较口径必须一致；渲染器显示相对变化文本，并对当前值单元格染色。
