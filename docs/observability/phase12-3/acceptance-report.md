# PatMail Phase 12.3 验收报告

## 四项独立判定
| 维度 | 判定 | 说明 |
|---|---|---|
| 工程实现 | **PASS**（见验证记录） | 统一服务端验证器、HTTP 409 回执冲突保护、租户级配置、只读窗口覆盖 API、扩展真实空检查、管理看板与终端诊断钻取、观察器防误报与 E2E 均已完成 |
| 自然窗口 | **PENDING_FIELD** | 未在真实员工设备执行 5 台 × 3 自然午间窗口观察（实验室与浏览器测试均标为合成/隔离环境） |
| PG16 规模验证 | **PENDING_SCALE** | 本地仅安装 PostgreSQL 18.6；CI 中 `Phase 12.2 PG16 Scale Benchmark (Tier-2)` 仍为 `workflow_dispatch` 手动触发 |
| 部门试点建议 | **保持当前试点范围** | 待补齐真实自然窗口 5×3 证据与同版 PG16 Tier-2 规模验证后再评估扩至 100 台 |

## 证据位置
- 浏览器 E2E（合成 5 台 `2+1+2`）：`artifacts/observability/phase12-3/e2e/phase12-3-browser-e2e.json`（含 `overview-1366.png`、`overview-1920.png`、`installations-1920.png`）
- 测试机（`192.168.7.197`，10 核 / 64 GB RAM，PostgreSQL 18.6 Homebrew，隔离 schema）10 万运行 / 100 万原始事件 / 禁用缓存 / 30 样本基准：`artifacts/observability/phase12-3/scale/07-postgres-scale.json`（`targetsMet=5/7`，详见下表）
- 窗口覆盖与并发写入基准（隔离 PostgreSQL 18.6）：`artifacts/observability/phase12-3/scale/window-and-writes-server-pg18.json`
- 回退与观察手册：`docs/observability/phase12-3/pilot-runbook-and-rollback.md`
- 调用链与 A01–A22 矩阵：`docs/observability/phase12-3/baseline-diff-and-architecture.md`

## 测试机隔离 Schema 实测（PostgreSQL 18.6，禁用缓存，30 样本）
| 接口 | P50 (ms) | P95 (ms) | 目标 P95 (ms) | SQL 数 | 判定 |
|---|---:|---:|---:|---:|---|
| `overview_7d` | 1408.7 | 1454.4 | 1000 | 17 | OVER |
| `trends_28d` | 437.4 | 540.1 | 500 | 2 | OVER |
| `heatmap_28d` | 102.4 | 118.9 | 500 | 1 | OK |
| `workflow_ranking_28d` | 565.7 | 652.0 | 800 | 7 | OK |
| `departments_7d` | 446.8 | 491.6 | 800 | 9 | OK |
| `versions_28d` | 809.3 | 877.8 | 1500 | 8 | OK |
| `workflow_runs_page1` | 47.9 | 52.1 | 500 | 2 | OK |

### 窗口覆盖与并发写入（测试机 PostgreSQL 18.6）
- `single_dept_70_dev_7d`（70 台）：P50 `642.14 ms` / P95 `668.08 ms` / 峰值内存 `23.95 MB`
- `full_700_dev_1d`（700 台）：P50 `257.42 ms` / P95 `274.33 ms` / 峰值内存 `8.87 MB`
- `full_700_dev_7d`（700 台）：P50 `1094.06 ms` / P95 `1112.56 ms` / 峰值内存 `27.23 MB`
- 并发混合写入（40 请求 / 8 并发）：`0` 错误、吞吐 `71.73 rps`、P50 `104.03 ms`、P95 `190.34 ms`

## 下一步行动
1. 在授权测试/试点环境按 `pilot-runbook-and-rollback.md` 完成 5 台真实设备 × 3 个自然午间窗口（`12:00–14:00 Asia/Shanghai`）观察。
2. 在 GitHub Actions 对目标分支手动触发 `Observability CI` 的 `Phase 12.2 PG16 Scale Benchmark (Tier-2)`（`workflow_dispatch`），获取同版 PG16 下 10 万运行 / 100 万事件 / 禁用缓存的 7 项 P95 报告。
