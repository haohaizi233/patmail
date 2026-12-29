# 04 指标字典与 F01–F09 对账基准

## 核心指标口径

| 指标 | 定义 | 边界与空值处理 |
|---|---|---|
| `activeAccounts` | 查询区间内至少有一次有效 counted 且 `account_state='resolved'` 运行的去重 `account_id` 数 | 跨日/跨部门/跨工作流必须一次去重，不可直接相加 |
| `activeInstallations` | 同一有效运行集合内的去重 `installation_id` 数 | 纯心跳、策略拉取、页面访问不计入 |
| `executions` | 排除 `workflow.opened` 与 `missing_start` 后的运行数（主键：组织+安装+`run_id`） | 未识别运行仍计入企业总数 |
| `identityCoverage` | `identifiedRuns / executions` | 分母为 0 时返回 `null` |
| `departmentCoverage` | `departmentResolvedRuns / executions` | 分母为 0 时返回 `null` |
| `verifiedRecords` | 区间内合法 `business.item.verified` 事实条数 | 即使缺少成果键也保持准确 |
| `uniqueOutcomes` | 具备稳定 `outcomeKey` 的核验事实按 `(source, unit, version, semantic, period, outcomeKey)` 去重数 | 无任何稳定键时返回 `null`，`dedupCapability='unavailable'` |
| `departmentFirstCredit` | 按 `occurred_at_us ASC, installation_id ASC, event_id ASC` 首个有效核验归属部门 | 晚到的更早核验自动归正首次归属 |

## F01–F09 预期与实测

全部 9 组合成夹具均已纳入 `patmail-telemetry-server/tests/fixtures/phase12_5_identity_fixtures.json`，并由 `tests/test_phase12_5_fixtures.py` 通过真实 HTTP API 端到端对账通过（含 F01 缺失成果键反向校验）。
