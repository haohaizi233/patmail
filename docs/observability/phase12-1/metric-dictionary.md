# PatMail Phase 12.1 Metric Dictionary

| 中文名称 | 英文标识 | 数据来源 | 分子 | 分母 | 排除条件 | 去重规则 | 时间口径 | 权限范围 | 空值语义 | 可下钻范围 | 与其他指标的区别 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 有效执行次数 | `totalRuns` | `workflow_runs_v2` | 经 `RunEligibilityPolicy.is_counted_run` 校验的顶级运行数 | N/A | 排除 `workflow.opened` 页面访问、子流程、孤立事件、无效状态 | `(installation_id, run_id)` | `started_at_us` (`Asia/Shanghai`) | `metrics:read` + `TenantScope` | `0` 表示确认无执行 | `/runs?runGroup=counted` | 不等于页面访问次数 `pageVisitCount` |
| 完整完成率 | `completedRate` | `workflow_runs_v2` | `status ∈ {success, completed}` | `totalRuns` | 不包含 `partial_success` 与 `unknown` | `(installation_id, run_id)` | `started_at_us` | `metrics:read` | `null`（`totalRuns=0` 时显示 `—`） | `/runs?status=success` | 不包含部分完成 |
| 活跃终端数 | `activeTerminals` | `workflow_runs_v2` | 产生有效执行的唯一 `installation_id` | N/A | 排除无运行记录终端 | `DISTINCT installation_id` | `started_at_us` | `metrics:read` | `0` | `/installations` | 设备数 ≠ 员工人数 |
| 活跃用户数 | `activeUsers` | `workflow_runs_v2` | 产生有效执行的唯一 `pseudonymous_user_id` | N/A | 排除空身份字段 | `DISTINCT pseudonymous_user_id` | `started_at_us` | `metrics:read` | `terminal_only` 时显示「未采集」 | — | 绝不以终端数替代 |
| 活跃工作流覆盖率 | `coverageRate` | 动态目录 + `workflow_runs_v2` | `activeWorkflowCount` | `catalogWorkflowCount` | 不硬编码 21 | 按 `workflow_id` 去重 | `started_at_us` | `metrics:read` | `null`（目录为空） | `/workflows` | 未使用目录工作流仍保留在分母 |
| 业务核验率（分单位） | `volumeByUnit` pass rate | `business_operation_states` | `verified` | `verified + failed` | **排除 `skipped` 与 `unknown`** | `(org, inst, workflow, operation, metric)` | `last_occurred_at_us` | `metrics:read` | 分母为 0 显示「暂无可核验结果」 | 工作流详情 | 严禁跨业务单位或计量版本相加 |
| 人工等效工作量 | `baselineWorkloadHours` | `business_operation_states` + `manual_efficiency_baselines` | `verified * baseline_seconds_per_unit / 3600` | N/A | 仅计入 `review_status = 'approved'` 且时间有效的基线 | 按唯一操作 | `first_occurred_at` | `efficiency:read` | `null`（「暂未配置基线」） | `/baselines` | 不等于净节省工时 |
| 可核算净节省工时 | `estimatedNetLaborSavedHours` | 预留口径 | — | — | 未采集人工介入耗时时禁止估算 | — | — | `efficiency:read` | `null`（「暂不可计算」） | `/baselines` | 绝不默认 120s/件或隐藏负值 |
| 使用时段热力图 | `activity-heatmap` | `workflow_runs_v2` | 各 `(weekday, hour)` 有效运行数 | N/A | 排除上传接收时间 | `(installation_id, run_id)` | 严格按 `started_at_us` (`occurred_at`) | `metrics:read` | `0` | — | 与午间集中上传 `uploadSeries` 完全分离 |
