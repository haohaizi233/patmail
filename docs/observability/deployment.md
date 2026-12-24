# PatMail Observability Center 部署指南

## 1. 服务端口与拓扑

- `patmail-telemetry-server`：监听 `127.0.0.1:8790`
- `frpc`：建议映射 `43.138.138.200:7000` -> `remotePort = 18790`（`FRP_AUTH_TOKEN` 仅通过环境变量注入，绝不入库）
- `Nginx`：对外提供 HTTPS，仅暴露 `/api/v1/telemetry/` 和 `/healthz`，管理后台 API 限定内网 IP

## 2. 启动命令

```bash
cp deploy/observability/env.example deploy/observability/.env
# 编辑 .env 填写强密码与随机 ADMIN_KEY
docker compose -f deploy/observability/docker-compose.yml up -d --build
```

## 3. 健康检查

```bash
curl -fsS http://127.0.0.1:8790/healthz
curl -fsS http://127.0.0.1:8790/readyz
```

## 4. 本地环境说明

当前开发环境未安装 `docker` CLI，也未接入真实生产服务器 `43.138.138.200`，因此尚未执行生产 `docker build` 或远端端口映射；已通过 SQLite 模式完成全部 FastAPI 端到端集成测试。
