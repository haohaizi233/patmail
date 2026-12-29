# 07 Phase 12.5 验收报告索引

## 工程验证汇总

| 验证项 | 状态 | 证据位置 |
|---|---|---|
| W0 边界反例（3 反例 + 2 正例） | PASS | `patmail-telemetry-server/tests/test_phase12_5_w0_boundaries.py` |
| F01–F09 固定夹具对账 + F01 缺失成果键反向校验 | PASS | `patmail-telemetry-server/tests/test_phase12_5_fixtures.py` |
| 并发首次绑定/幂等冲突/不可变绑定/部门历史/同 run 冲突/RBAC | PASS | `patmail-telemetry-server/tests/test_phase12_5_identity_and_rbac.py` |
| 账号与业务部门远程同步范围 + 旧客户端防降级 + 越界拒绝 | PASS | `patmail-telemetry-server/tests/test_phase12_5_remote_sync_identity.py` |
| 扩展身份/部门解析/快照冻结/IDB v3/范围隔离 | PASS | `patmail-extension/tests/unit/telemetry/phase12-5-*.test.ts` |
| Web 管理台构建与契约单测 | PASS | `patmail-observability-web` (`pnpm test && pnpm build`) |
| 真实 EASY 现场 `dept_id` / `GetTreeUser` 字段核实 | PENDING_FIELD | 需授权测试环境只读核实 |
| 5 台终端 3 个自然午间窗口观察 | PENDING_FIELD | 需现场授权观察窗口 |
| PostgreSQL 16 Tier-2 (100 万事件) 规模压测 | PENDING_SCALE | 当前本地无独立 PG16 实例 |

## 未验证边界说明

- 禁止将本地 SQLite 测试结论冒充 PG16 结论。
- 禁止将合成夹具对账结果冒充真实知易通现场观察结果。
- 本轮未自动扩大至 100 台或 700 台生产终端。
