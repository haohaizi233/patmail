# PatMail Phase 12.3 部门试点观察与回退手册（一页版）

## 1. 灰度启用顺序
1. **服务端兼容读取**：先部署 `patmail-telemetry-server`（新增列 `conflict_count`、`last_conflict_detail` 均为兼容追加字段，不改写历史数据）。
2. **可选扩展新协议**：启用 `enableEmptyCheckReceipt`（默认开启；如需回退可设为 `false`，不影响本地未上传队列）。
3. **前端展示**：部署 `patmail-observability-web`（只读消费 `/api/v1/analytics/window-coverage`）。
4. **只读现场观察**：按固定 5 台授权终端、至少 3 个自然午间窗口（默认上海时间 `12:00–14:00`）执行采样。

## 2. 暂停扩大范围触发条件
- 业务工作流执行受阻或延迟明显升高。
- 跨组织/跨部门权限泄露或未脱敏敏感信息出现在报告/截图。
- 重复计量、永久拒收异常上升或对账出现投影漂移。
- 终端本地队列持续积压或出现 `receipt_content_conflict` / `cohort_target_exceeds_server_batches`。

## 3. 自然窗口观察命令

### Bash（单次采样）
```bash
export PILOT_READ_TOKEN="<read-only-token>"
python deploy/observability/pilot.py observe-window \
  --profile pilot --date "$WINDOW_DATE" --phase "$PHASE" \
  --server-url "$PILOT_URL" --pilot-id "$PILOT_ID" --target-alias "$PILOT_ALIAS" \
  --expected-device "$DEVICE_1" --expected-device "$DEVICE_2" \
  --expected-device "$DEVICE_3" --expected-device "$DEVICE_4" \
  --expected-device "$DEVICE_5" \
  --min-window-samples 2 --min-window-span-sec 1800 --max-window-gap-sec 3600 \
  --out "$PRIVATE_EVIDENCE_DIR/$PILOT_ID-$WINDOW_DATE.json" \
  --sanitized-out "$SHARED_DIR/$PILOT_ID-$WINDOW_DATE-sanitized.json"
# phase=post 时追加 --require-field-ok
```

### Windows PowerShell（等价脚本）
```powershell
$env:PILOT_READ_TOKEN = "<read-only-token>"
./deploy/observability/observe-window.ps1 `
  -Phase pre -WindowDate "2026-12-30" `
  -PilotUrl "https://telemetry.internal.example" `
  -PilotId "pilot-dept-01" -PilotAlias "gw-pilot" `
  -ExpectedDevices @("dev-1","dev-2","dev-3","dev-4","dev-5") `
  -PrivateEvidenceDir ".\artifacts\private-pilot" `
  -SanitizedOut ".\artifacts\shared-pilot\sanitized.json"
```

建议采样时点（默认 `12:00–14:00 Asia/Shanghai`）：`11:55` pre → `12:15 / 12:45 / 13:15 / 13:45` window → `14:05` post。

## 4. 5×3 设备窗口矩阵模板
| 设备别名 | 窗口 1 | 窗口 2 | 窗口 3 | 备注 |
|---|---|---|---|---|
| `device-01` | PENDING_FIELD | PENDING_FIELD | PENDING_FIELD | — |
| `device-02` | PENDING_FIELD | PENDING_FIELD | PENDING_FIELD | — |
| `device-03` | PENDING_FIELD | PENDING_FIELD | PENDING_FIELD | — |
| `device-04` | PENDING_FIELD | PENDING_FIELD | PENDING_FIELD | — |
| `device-05` | PENDING_FIELD | PENDING_FIELD | PENDING_FIELD | — |

## 5. 无损回退步骤
1. 若仅空检查异常：下发策略关闭 `enableEmptyCheckReceipt: false`（不清空本地 IndexedDB 队列）。
2. 若服务端/看板需回退：切回上一个应用备份目录并重启 `uvicorn`（数据库新增列向后兼容，禁止执行破坏性 DROP/TRUNCATE）。
3. 核验 `/healthz`、`/readyz` 与 `/api/v1/reconciliation` 无新增重复计数或投影漂移。
