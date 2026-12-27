# PatMail 可观测性内部试点部署与运维指南（Phase 11.1）

本文档提供从零部署、HTTPS 反向代理、管理员初始化、部门终端接入、策略热更新、备份恢复与故障撤回的完整可复制操作步骤。

## 1. 统一运维入口（`deploy/observability/pilot.py`）

所有操作均通过纯标准库工具 `pilot.py` 执行（兼容 Linux 与 Windows PowerShell），显式绑定 Compose 文件、项目名 `patmail-obs-<profile>` 与环境文件。`stop` 保留数据库卷，不会执行删卷。

| 命令 | 作用 | 是否修改状态 |
|---|---|---|
| `python deploy/observability/pilot.py plan --profile pilot --env-file .env` | 校验 Compose 并输出脱敏配置白名单与下一步命令 | 只读 |
| `python deploy/observability/pilot.py doctor --profile pilot --env-file .env --internal-url http://127.0.0.1:8790 --server-url https://... --database-url ... --json` | 部署后严格预检（含全部必需观测时才返回 `READY`；仅配置检查返回 `CONFIG_ONLY`） | 只读 |
| `python deploy/observability/pilot.py up --profile pilot --env-file .env --build` | 启动 Compose 栈并等待 `/readyz` 就绪 | 写（幂等） |
| `python deploy/observability/pilot.py status --profile pilot --env-file .env --json` | 查看容器状态、`/healthz`、`/readyz`、目录摘要与报表时区 | 只读 |
| `python deploy/observability/pilot.py smoke --profile lab --env-file .env.lab` | 仅限隔离 `lab` 或显式 `--allow-synthetic-org` 的合成闭环验证 | 写（隔离） |
| `python deploy/observability/pilot.py backup --profile pilot --env-file .env --out-dir /secure/backups` | `pg_dump -Fc` 备份并生成 SHA-256 元数据（`0600` 权限，置于 Git 之外） | 写（备份） |
| `python deploy/observability/pilot.py restore-check --profile pilot --env-file .env --backup-id <id>` | 校验校验和并恢复到新建临时库核验计数（严禁覆盖源库） | 写（临时库） |
| `python deploy/observability/pilot.py render-nginx --topology intranet-direct --server-name <host> --upstream 127.0.0.1:8790 --out <file>` | 渲染参数化 Nginx HTTPS 配置文件 | 写（目标文件） |
| `python deploy/observability/pilot.py collect-evidence --profile pilot --env-file .env --date YYYY-MM-DD --token <read_token>` | 生成脱敏试点日报 JSON | 只读 |
| `python deploy/observability/pilot.py observe-window --profile pilot --date YYYY-MM-DD --server-url https://...` | 只读自然窗口（上海时间 12:00–14:00）观测并记录断点文件 | 只读 |
| `python deploy/observability/pilot.py stop --profile pilot --env-file .env` | 停止容器并保留持久化数据卷 | 停服务（保卷） |

## 2. 从零部署步骤

### Linux
```bash
cp deploy/observability/env.example deploy/observability/.env.pilot
# 编辑 .env.pilot，替换全部 CHANGE_ME_*（POSTGRES_PASSWORD、TELEMETRY_ADMIN_KEY>=16 位、域名）
python3 deploy/observability/pilot.py plan --profile pilot --env-file deploy/observability/.env.pilot
# 预部署配置检查（仅配置无 FAIL 时返回 CONFIG_ONLY，表示尚未观测运行态）
python3 deploy/observability/pilot.py doctor --profile pilot --env-file deploy/observability/.env.pilot
python3 deploy/observability/pilot.py up --profile pilot --env-file deploy/observability/.env.pilot --build
# 部署后完整就绪检查（提供内外地址与数据库 URL 后才可能返回 READY）
python3 deploy/observability/pilot.py doctor --profile pilot --env-file deploy/observability/.env.pilot \
  --internal-url http://127.0.0.1:8790 --server-url https://<your-domain> --database-url "$TELEMETRY_DATABASE_URL" --json
# 首次初始化管理员（口令通过 stdin 安全传递，重复执行拒绝覆盖）
docker compose -f deploy/observability/docker-compose.yml -p patmail-obs-pilot --env-file deploy/observability/.env.pilot \
  exec -T telemetry-server python -m app.cli bootstrap-admin --username pilot-admin --org-id org-default --password-stdin
```

### Windows PowerShell
```powershell
Copy-Item deploy/observability/env.example deploy/observability/.env.pilot
# 编辑 .env.pilot，替换全部 CHANGE_ME_* 占位符
python deploy/observability/pilot.py plan --profile pilot --env-file deploy/observability/.env.pilot
python deploy/observability/pilot.py doctor --profile pilot --env-file deploy/observability/.env.pilot
python deploy/observability/pilot.py up --profile pilot --env-file deploy/observability/.env.pilot --build
```

## 3. 安全配置与环境变量对齐（`001`–`012`）

- 正式/试点环境必须设置 `TELEMETRY_ENV=production`，并保持以下三项为 `0`：
  - `TELEMETRY_ALLOW_DEV_HEADER_AUTH=0`
  - `TELEMETRY_ALLOW_PUBLIC_ENROLL=0`
  - `TELEMETRY_ALLOW_AUTO_ENROLL=0`
- 若 `.env` 中存在旧变量名 `ALLOW_DEV_HEADER_AUTH` 或 `ALLOW_AUTO_ENROLL`，服务端会忽略它，`preflight-observability.py` 会输出迁移 `WARN`。
- 含特殊字符（`@`, `:`, `/`, `#`, `%`, `?`）的 `POSTGRES_PASSWORD` 由 `app/core/config.py` 自动 URL 编码，避免在 Compose 中裸拼接 DSN。
- 当前数据库迁移已覆盖 `001`–`012`（含 `011` 原始事件微秒索引与 `012` 投影微秒时间列）；启动时幂等执行。
- `deploy/observability/deployment-config.example.json` 仅为参考文档示例，当前扩展不会自动加载该文件；正式服务地址请在构建期通过 `VITE_TELEMETRY_SERVER_URL` 或在扩展设置页手动保存。

## 4. HTTPS 与路由/角色访问矩阵

推荐默认采用 **内网直连（`intranet-direct`）**；仅在确需跨网访问时启用 **受控跨网（`controlled-cross-net` + 可选 `frpc.toml.template`）**。

| 调用方 | 允许路径 | 访问控制要求 |
|---|---|---|
| 扩展终端 | `GET /healthz`、`POST /api/v1/installations/enroll`、`GET/POST /api/v1/telemetry/**` | 仅可信 HTTPS（TLS 1.2/1.3）；非 `loopback` 明文 HTTP 拒绝 |
| 管理端 Web | `/`、`/assets/`、`POST /api/v1/auth/login`、`GET /api/v1/auth/me`、`POST /api/v1/auth/logout`、`/api/v1/**` | 仅限内网管理 CIDR（`allow`/`deny all`）；API 401/403/404 保持 JSON，严禁回退为 HTML 200 |
| 运维通道 | `GET /readyz`、数据库备份与重建 CLI | 仅限授权内网/本机管理通道 |

使用 `pilot.py render-nginx` 渲染后执行 `nginx -t` 校验。

## 5. 终端接入与策略热更新

1. 管理员登录管理端 → 「终端健康管理」输入部门 ID 签发一次性注册凭证（默认 **72 小时** 有效；页面在退出/切换用户/离开页面/5 分钟后自动清除显示）。
2. 员工按 [员工试点简明指南](./employee-pilot-guide.md) 在扩展「系统设置 → 运行日志与诊断」确认地址 → 测试连通 → 粘贴凭证 → 点击「终端注册」。
3. 策略热更新在「遥测策略中心」发布（支持针对部门/终端覆盖与回滚生成更高 `revision`）。
4. 首批建议接入 **1–3 台** 授权设备观察至少 **1 个完整上海时间 12:00–14:00 自然窗口**；确认对账无漂移、无敏感信息泄露后再评估扩大至 **5–10 台** 连续 5 个工作日。

## 6. 备份、恢复与故障撤回

- **备份**：使用 `pilot.py backup` 执行 `pg_dump -Fc` 并校验 `meta.json` 中的 SHA-256。备份文件存放于 Git 与 CI 工件之外。
- **恢复演练**：使用 `pilot.py restore-check` 恢复到新建临时隔离库并核验计数与校验和；禁止直接覆盖源库或非空业务库。
- **单终端停用/撤销**：员工可随时在设置页点击「本地停用日志」（停止采集与外发，保留历史记录）；管理员可在管理端撤销终端（服务端拒绝新批次）。
- **策略/服务回滚**：策略异常时发布更高 `revision` 的回滚版本；服务回滚先核验旧版是否兼容当前 `012` schema（`012` 为增量可空列，向后兼容），严禁删除 `telemetry_events` 原始日志。

## 7. 常见错误排查

| 现象 | 排查 / 修复 |
|---|---|
| `INVALID_BOOLEAN_ENV` | 将布尔开关改为 `0/1/true/false/yes/no/on/off` 之一 |
| `INVALID_REPORT_TIMEZONE` | 检查 `TELEMETRY_REPORT_TIMEZONE` 是否为合法 IANA 时区（如 `Asia/Shanghai`） |
| 预检报 `CHANGE_ME_*` 占位符 | 在 `.env.pilot` 中替换为真实随机密钥（管理员密钥 ≥ 16 位） |
| `admin_bootstrap` WARN | 首次启动前尚未建管；执行 `bootstrap-admin --password-stdin` |
| 员工注册返回 401/403 | 凭证已过期/已使用或设备已撤销；联系管理员重新签发一次性凭证 |
