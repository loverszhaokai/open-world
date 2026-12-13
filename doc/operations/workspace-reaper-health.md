# Workspace reaper 观察与告警（PEN-2006）

## 读取

运维调用 `GET /api/health?workspaceMetrics=1`。普通 health 不新增查询。
local_trusted 模式沿用实例信任边界；authenticated 模式仅 board 可读实例总数，agent / 匿名不返回该字段。不新增认证方式。

`workspaceReaper.activeWorkspaces` 为即时执行下列只读 SQL 的值，查询失败为 null：

```sql
SELECT count(*)::int AS active FROM execution_workspaces WHERE status = 'active';
```

`sampledAt` 标记读数时间，`reaper.completedAt` 标记最近一个完成的 sweep 页。
`last` 是最近一页（默认最多 50 个候选），**不是全库一次完整轮转**；`totals` 是本进程累计页计数；`since`、`sweeps` 标识观察起点和完成页数。未完成过一页为 null；中断页不计入。

| health 字段 | 定义 |
|---|---|
| checked | 本页候选数，包括冷却、退避、运行中等早退候选 |
| skippedUndelivered | Git / provider 状态验证失败 |
| skippedDeliveryState | 验证成功且无脏状态，但未满足合并交付状态 |
| skippedDirty | 验证成功，但有未提交变更 |
| skippedBackoff | 未到再次检查时间 |
| archived | 原 sweep 成功归档/清理计数，保留原语义 |

三种失败互斥。兼容旧消费者，sweep 返回值和旧日志中的 `skippedUndelivered` 仍是三者合计；新增 `skippedInspectionFailed` 才是验证失败。health 将它显式映射为 `skippedUndelivered`。不要直接拿旧日志同名字段与新 health 比较。

## 外部探针

```sh
node scripts/health/workspace-reaper-probe.mjs \
  --url=http://127.0.0.1:3201 \
  --state=/persistent/monitoring/reaper-state.json --watch
```

单进程顺序探测：完成一轮后等 60 秒再读，超时 10 秒；不要多个进程共用一个 state 文件。state 使用原子替换、0600 权限，重启探针可保留计时，服务重启或计数回退重置计时。输出 JSONL 到现有监控日志，`status=alert` / `alerts` 为告警；单次执行返回码 2 表示告警、0 表示通过；脚本运行/存储错误非零退出。`--watch` 持续输出，需由既有日志告警器订阅 `status=alert`，本变更不擅自创建外发通道或安装线上服务。

统计窗口为相邻两次成功探测之间新完成的全部页（可能一页或多页；不是全库完整轮转）。同一观察间隔对累计值做差，再分别输出 inspection、deliveryState 和 combined 比例；不平均各页比例。combined = 两道闸之和 / checked。严格大于 90% 持续 24 小时才告警；等于 90% 重置。按 sweeps 和 completedAt 判断是否有新完成页。重复读取同一新鲜页时保留 highSince，ratios=null 表示本次没有新比例；不能把重复读取当作新扫描的零分母。新完成页的 checked 差值为零才打断连续证据。采样间隔超过 10 分钟、reaper 读数超过 10 分钟、服务重启或失败探测打断连续性。陈旧读数报 observation_unavailable，不能当作零跳过；空闲 reaper 也可能没有新样本，需结合 active 和工作状态判断。

`latencyMs` 包含请求、事件循环排队、响应与 JSON 读取；不在被阻塞的服务内部自测。不记录 token 或响应错误正文。不传 `--latency-ms` 时明确标记待第一班实测定阈值，不伪装已开启延迟阈值告警。第一班上线验收取连续样本并由执行人定阈值后，使用 `--latency-ms=<实测确定的毫秒值>` 启动。请求失败/超时始终告警。选择延迟指标，未额外埋点统计全部 git spawn。

## 发车与线上验收

独立 DELIVERY / 同 sha APPROVED；与 PEN-2003 同班或紧随其后，避开 16–19 UTC、00–01 UTC。不改变自动归档条件、数据、依赖或 reaper 调度。

1. 发车人确认新 bootCommit 后，读取 health 的 active 和两道闸；同一时间只读 SQL 对账，记录时间差（并发创建会导致瞬时不同）。
2. 观察完整轮转，保留累计差值与分母，不把末尾空页当全库零跳过。
3. 启动/接入既有监控机制并保存 JSONL，按第一班健康延迟样本设置阈值；做一次低阈值告警演练后恢复正式阈值。
4. 第二班引用 active、两个独立比例、checked、时间窗、bootCommit；若重启或观测缺口，明确缺口，不能声称连续 24h。
5. 回滚随正常 rollback.sh；停止外部探针即可撤回探测，不删除状态以保留证据。

## 单列：60 秒唤醒合并方案（未实现）

在 terminal workspace worker 的通知调度边界合并普通已提交提示，以第一次提示固定 60 秒截止（不因后续写入延后）；合并提示集合，避免持续写入造成永远到不了期的 trailing debounce。
事务 intent / settled 顺序、变更后缓存失效和 run/reopen 生命周期栅栏保持立即生效；只延后下一次扫描，不能延后安全栅栏。启动恢复、deadline 到期、shutdown/abort 保留优先级；满页 continuation 仍按现有 1 秒推进，避免 50 个一页都被强制延后 60 秒。
验收须覆盖持续写入 10 分钟仍每分钟推进、事务回滚不丢待办、重开不误归档、提示合并不漏 workspace、停止能中断。此项牵涉协调器时序，本班先观测，后续单独实现与审批。
