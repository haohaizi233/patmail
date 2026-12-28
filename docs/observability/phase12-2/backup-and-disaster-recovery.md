# PatMail Phase 12.2 — 备份与灾难恢复

- **备份验证工具**：`deploy/observability/pilot.py backup`（MVCC 导出快照）与 `restore-check`（隔离库恢复与逐表校验）。
- **验证记录表**：`backup_verification_records`（记录 `backup_id`、`verified_at`、`duration_ms`、`size_bytes`、`baseline_matched`），供 `/api/v1/ops/health` 与 `backup_overdue` 告警规则读取。
- **负向控制**：CI 与单元测试验证损坏 dump 拒绝、非空目标库拒绝、缺行检出及同数量不同 ID 检出。
- **自动化验证**：见 [test_phase12_2_fault_and_backup.py](file:///d:/Users/Administrator/Desktop/插件/patmail-telemetry-server/tests/test_phase12_2_fault_and_backup.py)。
