# PatMail Phase 12.2 — 基准测试方法论

- **可复现数据生成**：`scripts/performance/generate_dataset.py` 使用固定随机种子（默认 `20261228`），支持 `pilot` / `department` / `enterprise` / `growth` 四档规模，独立维护 ground-truth 账本（不调用待测聚合函数）。
- **严格隔离缓存**：`scripts/performance/benchmark_queries.py --no-cache` 强制关闭 `AnalyticsCache`，确保 P50/P95 反映真实 SQL 执行耗时；缓存命中性能单独记录，不替代未开缓存达标判定。
- **采样规范**：核心接口预热 3 次后采样 30 次；SQL 次数与返回行数通过独立 instrumented cursor 采集；峰值 Python 内存使用 `tracemalloc` 单独测算避免污染延迟分布。
- **环境隔离**：PostgreSQL 压测在本地隔离临时库（`CREATE DATABASE` / `DROP DATABASE WITH (FORCE)`）上运行，严禁写入生产库或测试机业务库。
