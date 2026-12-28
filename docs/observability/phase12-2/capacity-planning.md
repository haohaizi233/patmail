# PatMail Phase 12.2 — 容量规划模型

- **工具入口**：`patmail-telemetry-server/scripts/performance/capacity_calculator.py`
- **默认企业规模输入（假设值，非 SLA 承诺）**：700 台终端、每日 140,000 条事件、120.16 MB/天、706 批次/天。
- **错峰窗口测算（`[12:00, 14:00)` `Asia/Shanghai`）**：错峰峰值请求速率约 `0.261 RPS`，建议预留磁盘容量 `67.59 GB`（含表、索引与备份副本）。
- **口径区分**：工具显式标注 `measured`（实测）、`projected`（推算）与 `assumed`（假设），严禁将理论上限直接宣称为现场 SLA。
- **实测工件**：`artifacts/observability/phase12-2/11-window-capacity.json`。
