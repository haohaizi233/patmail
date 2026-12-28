# PatMail 现场只读核查手册（Phase 12.0）

本手册仅使用只读身份与脱敏输出（凭证通过环境变量 `PILOT_READ_TOKEN` 传递，**禁止写入仓库或日志**）。所有示例地址均为占位符。

## 1. 记录部署快照

先确认当前真实部署版本、时区、计量目录摘要与策略版本：

```bash
curl -sS "https://<telemetry-host>/api/v1/telemetry/config" | python3 -m json.tool
```

核对并记录：`reportTimezone`、`catalogVersion`、`catalogRevision`、`catalogDigest`、`workflowCount`、`metricCount`。

## 2. 按统一范围复核核心对账数据

```bash
export PILOT_READ_TOKEN="<readonly-bearer-token>"
TARGET_DATE="2026-12-27"

# 全组织当日对账（关注 occurredUniqueEvents vs receivedBatchEvents、rejectionBreakdown、unattributedHistoricalRejections）
curl -sS -H "Authorization: Bearer $PILOT_READ_TOKEN" \
  "https://<telemetry-host>/api/v1/reconciliation?from=${TARGET_DATE}&to=${TARGET_DATE}" | python3 -m json.tool

# 逐设备对账（必须使用 camelCase 的 installationId，并核对响应中的 effectiveFilter.installationId）
curl -sS -H "Authorization: Bearer $PILOT_READ_TOKEN" \
  "https://<telemetry-host>/api/v1/reconciliation?from=${TARGET_DATE}&to=${TARGET_DATE}&installationId=<inst-id>" | python3 -m json.tool
```

- **拒收 12 条核查**：查看 `rejectionBreakdown` 与 `unattributedHistoricalRejections`；升级 `013` 之前的历史拒收若无逐条记录，应据实标记为 `EVIDENCE_MISSING`。
- **25 / 64 差额核查**：调用 `GET /api/v1/workflow-runs?from=${TARGET_DATE}&to=${TARGET_DATE}`，检查 `groupCounts`（`counted + subflow + orphan + uncounted == allTotal`）。
- **3 条 `open_` 多余投影与 1 条缺失终态**：在隔离副本上运行只读校验：
  ```bash
  python -m app.cli rebuild-projections --org-id <org-id> --date-from "${TARGET_DATE}" --date-to "${TARGET_DATE}" --verify-only
  ```
  不得仅根据 `open_` 前缀删除记录；缺失原始事件的投影需结合留存期证据判断。
- **年费 4 条错误**：调用 `GET /api/v1/errors`，对照 `eventCount` 与 `affectedRunCount`，通过 `sampleRuns` 中的 `(installationId, runId)` 下钻到具体步骤。历史无结构化原因的条目保留未知，不倒填原因码。

## 3. 自然午休窗口观察（上海时间 `12:00–14:00`）

先明确 5 个注册安装中哪些属于试点目标，排除对象必须提供理由。使用同一 `--pilot-id`、`--target-alias`、`--date` 和断点文件：

```bash
# 11:55 窗前基线
python3 deploy/observability/pilot.py observe-window --profile pilot --pilot-id pilot-batch-1 \
  --target-alias intranet-gw --date "${TARGET_DATE}" --phase pre \
  --server-url "https://<telemetry-host>" --token "$PILOT_READ_TOKEN" \
  --expected-device <inst-1> --expected-device <inst-2>

# 12:00–14:00 窗口内（建议每 5–10 分钟采样一次，确保最后一次采样在 14:00 前）
python3 deploy/observability/pilot.py observe-window --profile pilot --pilot-id pilot-batch-1 \
  --target-alias intranet-gw --date "${TARGET_DATE}" --phase window \
  --server-url "https://<telemetry-host>" --token "$PILOT_READ_TOKEN" \
  --duration-sec 6600 --interval-sec 300

# 14:05 后严格收尾核验
python3 deploy/observability/pilot.py observe-window --profile pilot --pilot-id pilot-batch-1 \
  --target-alias intranet-gw --date "${TARGET_DATE}" --phase post \
  --server-url "https://<telemetry-host>" --token "$PILOT_READ_TOKEN" --require-field-ok
```

## 4. 安全与回滚红线

- 禁止清空终端 IndexedDB、重置上传游标、删除数据库卷、关闭鉴权或禁用脱敏。
- 若发现 `FIELD_ANOMALY` 或未解释的对账漂移，停止扩大试点，保留脱敏 JSON 工件与日志定位根因。
