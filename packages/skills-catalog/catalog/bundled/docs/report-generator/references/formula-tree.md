# 归因 / 下降类报告：第一屏「公式树」模板

来源：归因类报告被反复要求改图解形式，读者要的不是长文，而是：**指标 = A × B，按公式逐层拆，每个节点三个数（本期 / 去年同期 / YoY）**。

## 适用

标题或正文是「X 下降 / 上涨 / 归因 / 根因 / 为什么变了」的指标类报告（Share、Push、留存、增长等）。纯方案、纯日报、没有可拆公式的文档不用。

## 硬规则

1. **第一屏 = 公式树，证据在下。** `report.json` 里第一个 `sections` 条目 `id: formula-tree`；Markdown 正文「一句话结论」之后紧跟同一张表。长文、时间线、审计过程都放它后面。
2. **每个节点三个数**：本期、去年同期、YoY（`(本期−去年同期)/去年同期`）；再加一列「口径」写窗口 + 分母。YoY 的去年同期用「去年同日历 −364 天」，并在口径说明里写一句人话（读者问过「−364 天啥意思」）。缺数写 `null`（展示 —），不要补 0、不要估。
3. **每个因子先看乘法拆解**：先答「A 跌了吗？B 跌了吗？」再往下拆；一次只展开跌得最多的那条分支，其余折叠成一行。
4. **命名固定**：用 `share send`，不要写「share 成功发送」「视频成功发出」。指标名保留英文原名。
5. **量级先对表**：每个数写进树之前，和原始查询结果核对一次量级（量级写错是这类报告最常见的返工原因）。每个数都要能指到原始查询。
6. **树 block 渲染器暂不支持**：降级为一个 `dataset`（`chart: table`），缩进用「└ 」前缀表示层级。**不要手写 HTML / mermaid 图当替代**；渲染器以后支持树 block 时，直接换 block 类型，数据不变。

## 拆法示例（Share 拉新；其它指标照同样形状自己写）

```
share 拉新（new user） = share send × CVR(send → new user)
  share send = share button × 转化率(button → send)
    share button ÷ DAU
    share button ÷ pv   （news）
    share button ÷ vv   （video）
  CVR(send → new user)
```

- 三条分母（/DAU、/pv、/vv）都要出，news 看 pv、video 看 vv；有分场景 / 内容分类就挂在对应分母下面。
- 别的指标（Push、留存等）照同样形状自己写：`目标指标 = A × B`，A、B 各自再拆一层，到「能指到一个原始查询」为止。

## report.json 骨架

`examples/formula-tree.json` 是可校验的骨架（数字全是 `null`，只有结构）。用法：复制 → 填数 → 按 SKILL.md 的 validate → render → deliver-report.mjs。

- `summary`：一句话先说「share 拉新 本期 X，去年同期 Y，YoY Z；主要掉在 <因子>」。
- `metrics`：根节点 + 两个一级因子，共 3 个 KPI，`baseline` 绑去年同期。
- `sections[0]`：`formula-tree`，`dataset` block（`core: true`）+ 一个 `text` block 写 YoY 口径。
- 其后才是 `evidence`（证据）、`excluded`（已排除）、`next`（下一步）。

## 交付前自检

- [ ] 第一屏是公式树，不是长文
- [ ] 每个节点有 本期 / 去年同期 / YoY 三个数 + 口径
- [ ] 命名用 `share send`；量级已对原始查询
- [ ] 分母 /DAU、/pv、/vv 都在
- [ ] YoY 口径（−364 天）写了人话
