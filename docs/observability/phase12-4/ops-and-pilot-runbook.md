# Phase 12.4 运维与自然午间试点手册

## 1. 日常控制与策略开关
- 默认关闭：`remoteSync.enabled = false`。仅在获准试点或隔离环境启用。
- 轮询与保护参数（可在策略中心热更新）：
  - `pollIntervalMinutes`: 默认 `30` 分钟（与现有 `15` 分钟策略刷新独立）。
  - `idleGraceSeconds`: 默认 `120` 秒（业务再次开始立即清零）。
  - `busyRecheckMinutes`: 默认 `5` 分钟（忙时仅本地复查，不发任务网络请求）。
  - `defaultTtlMinutes`: 默认 `240` 分钟。
  - `allowedCommandTypes`: 默认仅 `["FLUSH_PENDING"]`。
- 重要提示：设备休眠、浏览器关闭、离线或长时间执行工作流时，无法保证 30 分钟内响应。

## 2. 紧急止血
1. 策略中心发布 `remoteSync.enabled = false` → 所有新领取停止，运行中命令在下一批次边界暂停。
2. 对已创建且无需继续执行的任务，在「远程同步任务中心」点击「取消任务」（已提交数据不会回滚）。
3. 核查自然午间窗口覆盖率与手动同步链路保持正常。

## 3. 自然午间试点观察（5 台授权终端 × 3 窗口）
- 本阶段严格保持自然午间观察独立性：不得使用远程同步命令制造自然午间上传成功。
- 如因故障排查执行了远程干预，必须显式记录并在另外的未干预窗口重新采样。
- 继续复用 `deploy/observability/pilot.py observe-window` 与 `deploy/observability/observe-window.ps1`。
