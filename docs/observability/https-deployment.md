# HTTPS 部署指南（示例）

使用反向代理（Nginx / Caddy / Traefik）终结 TLS，并将流量转发至内网 `http://127.0.0.1:8790`：

- 公网/企业入口：`https://telemetry.example.internal`
- 后端监听：仅绑定 `127.0.0.1:8790`（见 `deploy/observability/docker-compose.yml`）
- 证书：使用企业受信任 CA 或 ACME 自动续签证书，严禁在客户端绕过证书验证。
- 环境变量：参考 `deploy/observability/.env.example`。
