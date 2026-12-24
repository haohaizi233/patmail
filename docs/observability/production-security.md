# PatMail Observability 生产安全规范

- 扩展源码禁止硬编码公网明文 HTTP 遥测服务器地址；生产环境默认仅接受 `https://` 地址。
- 本地开发/CI 允许回环地址（`localhost` / `127.0.0.1` / `[::1]`）使用 `http://`。
- 禁止关闭 TLS 证书校验；内部 CA 请通过系统受信任根证书部署。
- 每台安装实例使用独立凭据（禁止在扩展中下发管理员密钥或共享令牌）。
- 自定义工作流目录默认脱敏上报为 `自定义工作流 <4位稳定短哈希>`，不上传用户自定义原始标题、客户名、案件号、邮件正文或路径。
- 策略 schema 严格禁止 `endpointUrl` / `serverBaseUrl` / `token` / `script` / `eval` / `captureScreenshots` 等危险键。
