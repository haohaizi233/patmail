# PatMail 可观测性内部试点部署与运维指南

## 1. 部署前只读预检查

```powershell
python deploy/observability/preflight-observability.py `
  --server-url https://your-telemetry-host `
  --database-url postgresql://user@host:5432/patmail_telemetry `
  --data-dir . `
  --check-native-host
```

脚本仅执行只读检查（不修改数据库、不注册设备、不打印口令/Token），输出 `PASS / WARN / FAIL / NOT_TESTED`。

## 2. 安全配置要求

- 生产环境必须设置 `TELEMETRY_ENV=production`，并关闭 `ALLOW_DEV_HEADER_AUTH` 与 `ALLOW_AUTO_ENROLL`。
- 扩展公网通信必须启用受信任 HTTPS（反向代理示例见 [nginx.conf.template](../../../deploy/observability/nginx.conf.template)）；使用自签名证书（如 Caddy `tls internal`）时，需先在试点机受控导入根证书，或绑定域名切换为受信任 CA 证书。
- 凭据、管理员初始口令与数据库 DSN 通过环境变量或密钥文件注入，严禁提交到 Git。

## 3. 试点终端接入流程

1. 管理员使用 `python -m app.cli bootstrap-admin --username <admin> --org-id <org> --password-stdin` 初始化账号。
2. 登录管理控制台 →「终端健康管理」签发一次性注册凭证（72 小时有效）。
3. 在授权试点机 PatMail 扩展「系统设置 → 运行日志与诊断」填入 HTTPS 地址与凭证完成绑定。
4. 仅接入 1～3 台开发/授权测试设备观察 1 个完整午休窗口（12:00–14:00），确认对账一致后再评估扩大范围。

## 4. 备份、升级与回滚

- **备份**：使用 `pg_dump -Fc` 定期备份 `patmail_telemetry`，并演练恢复至隔离库后运行 `preflight-observability.py` 与 `reconcile`。
- **升级**：后端迁移（`001`–`004`）均为幂等增量脚本；升级前保留上一版代码与数据库快照。
- **回滚**：若新策略异常，在「遥测策略中心」执行正式回滚（服务端自动分配新单调递增 `revision`，防止旧版本回放）；服务回滚恢复上一版镜像并校验 `/readyz`。
