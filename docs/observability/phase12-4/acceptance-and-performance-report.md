# Phase 12.4 验收与性能报告

## 1. 独立结论表
| 维度 | 判定 | 说明 |
|---|---|---|
| W0 零接收误判修复 | **PASS** | 单独提交 `d9ceeb4`，修复 `provable_bound > 0` 漏洞，5 台夹具结果完全一致 |
| 忙闲协调与空闲轮询（W1/W3） | **PASS** | `PluginActivityCoordinator` 与 `RemoteSyncCommandPoller` 单测及边界检查通过 |
| 待传清空（W4） | **PASS** | 支持冻结集合、批次抢占、自然窗口隔离、`ackRetentionMs=0` 证据固化 |
| 保留期对账与补传（W5） | **PASS** | 双端实现分页分类与仅补传 `missingRecoverable` |
| 管理台与扩展状态 UI（W6/W7） | **PASS** | 终端健康页批量/单台入口、任务中心 4 步向导、互斥 5 分组详情页通过构建与测试 |
| 权限、隔离与兼容（W8） | **PASS** | RBAC、跨租户隔离、CSV 转义、热更新、旧服务端 404 退避、标准与 Chrome 108 双构建通过 |
| 真实浏览器演示（W9） | **PASS（LAB）** | 真实打包 MV3 扩展（`dist/`）+ 真实 SW + 真实 IDB + 重启恢复 + 忙时 0 请求 + 管理台（20 assertions，Demo 3 命中 `server_batch_zero_accepted`） |
| 容量演练（W10，隔离 SQLite） | **PASS（LAB）** | 5 / 100 / 700 台合成设备 + 204 轮询波 + 重启保留校验 + `tracemalloc` 峰值内存，零越权、零虚假成功、零差额（`remote-sync-capacity.json`） |
| PG16 规模基准（Tier-2 1M） | **PENDING_SCALE** | 当前开发机未配置 `ISOLATED_PG16_URL`；已落地索引与查询下推优化，待 CI/PG16 实跑 |
| 自然午间现场窗口（5×3） | **PENDING_FIELD** | 未在真实员工终端执行 5×3 自然午间观察，不得以 LAB 替代 |
| 是否可扩至 100 台 | **暂不放行** | 待补齐 PG16 Tier-2 实测与 5×3 自然午间现场证据后再评估 |

## 2. 容量演练摘要（隔离 SQLite，`clockMode=LAB`）
| 终端数 | 忙碌/离线 | 总耗时 (s) | Claim P95 (ms) | Ingest P95 (ms) | Finish P95 (ms) | 越权/重复/虚假/差额 |
|---:|---:|---:|---:|---:|---:|---:|
| 5 | 0 / 0 | 0.115 | 66.25 | 61.21 | 30.18 | 0 / 0 / 0 / 0 |
| 100 | 10 / 10 | 1.631 | 350.06 | 117.92 | 109.74 | 0 / 0 / 0 / 0 |
| 700 | 70 / 70 | 28.770 | 307.53 | 44.13 | 308.91 | 0 / 0 / 0 / 0 |

## 3. W11 查询优化摘要
- `get_trends` (`trends_28d`)：上传序列查询下推 `received_at_us` 范围过滤并使用 `idx_batches_org_inst_received_us`，消除全表扫描与全量 RFC3339 解析。
- `get_analytics_overview` (`overview_7d`)：无效/历史未分类业务事件查询改写为 `measurement_eligible = 0 AND event_type IN (...)`，配合部分索引 `idx_events_org_inelig_occurred_us`；页面访问计数配合 `idx_events_org_opened_occurred_us`。
- 未引入缓存、未减样本、未放宽阈值。PG16 1M 实际 P95 仍标记 `PENDING_SCALE` 待同版环境复验。
