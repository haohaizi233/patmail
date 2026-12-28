# PatMail Phase 12.2 — 企业分阶段推广方案

1. **阶段 0（测试机与隔离压测 — 已完成）**：PostgreSQL 18 100k 运行 / 1M 事件未开缓存 `7/7` 达标；Chrome 108 与标准构建通过；测试机部署验收通过。
2. **阶段 1（试点 5 台真实终端）**：观察至少 3 个自然午间窗口（`12:00–14:00` `Asia/Shanghai`），使用 `pilot.py observe-window` 确认 `reported_in_window` 与 `postAckReceiptVerified=true`。
3. **阶段 2（部门级 100 台）**：开启告警抽屉与每日自动 `restore-check`，观察连接池等待与磁盘增长曲线。
4. **阶段 3（全企 700 台）**：正式使用 PostgreSQL 16/18 + 定时归档清单 + 周期性 Tier-2 性能回归。
