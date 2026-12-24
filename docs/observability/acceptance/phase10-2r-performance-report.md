# PatMail Phase 10.2-R Performance & 1M PostgreSQL Stress Report

- Script: `patmail-telemetry-server/scripts/benchmark_postgres_1m.py`
- Database: `PostgreSQL 18.6 on x86_64-windows, compiled by msvc-19.44.35228, 64-bit`
- Isolated schema: `bench_1m_bb5c615d` (initialized with all migrations `001`..`003`, dropped cleanly after run)

## 1,000,000-Event Benchmark Results
| Metric | Measured Value |
| --- | --- |
| Total events | **1,000,000** |
| Simulated installations | 500 |
| Batch size | 20,000 (PostgreSQL `COPY`) |
| Total elapsed time | **17.135 s** |
| Sustained throughput | **58,359.2 events/sec** |
| Batch latency P50 / P95 / P99 / Mean | 317.65 ms / 487.47 ms / 703.19 ms / 342.70 ms |
| Duplicate `ON CONFLICT DO NOTHING` inserted | 0 |
| Workflow aggregation query (1M rows) | **454.75 ms** |
| Department aggregation query (1M rows) | **267.53 ms** |
| Total table size (incl. indexes) | **558.69 MB** |
| Index size | **288.94 MB** |
