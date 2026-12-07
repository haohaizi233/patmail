# Windows 使用手册

1. 运行 `PatmailDesktopManager-Setup-x64.exe` 进行每用户安装。打开管理中心，在「扩展管理」查看允许绑定的受管目录。
2. 将组织核准的解压扩展文件放在受管目录的直接子目录。打开 `chrome://extensions` 或 `edge://extensions`，由用户开启开发者模式并用「加载已解压的扩展程序」选择该子目录。将页面显示的扩展 ID 带回管理中心后绑定路径和 ID。
3. 组织在应用数据根目录放置经独立渠道核对的 `trusted_keys.json`，内容是 keyId 到 Ed25519 原始 32 字节公钥 Base64 的映射。该文件只能由负责同一 Windows 用户环境的可信管理员或安装过程部署。缺少批准的公钥时，应用拒绝验证和安装。
4. 在「系统设置」选择 GitHub 或服务端提供兼容 GitHub 发布接口的 HTTPS 镜像。使用「更新中心」检查并下载。下载可暂停和续传。跨请求继续写入时需要匹配的强 ETag。
5. 当前扩展桥只提供状态探测。业务准入未通过验收的设备上，安装按钮会显示无法确认运行环境，下游目录切换保持禁用。权限变化需要人工审查和浏览器确认。
6. 「版本历史」显示引擎记录的历史版本，选择历史版本时界面要求明确同意。进入 `RECOVERY_REQUIRED` 时，保留报告和本地备份，在有效的运行健康检查之前请勿清理目录或将状态当成已恢复。
7. 从托盘可以退出。卸载通过 Windows「已安装的应用」完成。用户数据和扩展目录需由用户按本地保留规则另行处理。

浏览器开发者模式适用于受控本地解压部署。通过 Chrome 或 Edge 企业策略分发 CRX 时，由浏览器负责扩展签名、分发和版本切换。请按组织策略选择一种分发方式。 [Chrome Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) · [Microsoft Edge Native Messaging](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/native-messaging)
