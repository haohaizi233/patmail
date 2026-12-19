# Patmail 桌面管理中心

Windows 10 / 11 x64 的 PatMail 扩展生命周期管理客户端。支持受控发布查询、签名验证、下载、事务化更新、浏览器环境识别及安装引导。Phase 3 仍处于验收阶段：一键安装只接受组织签名的正式发布，Chrome 扩展已接入 Native Messaging 握手及 WAL/下载审计，但真实全局作业准入仍未完整覆盖，因此不得将 fixture 回归或界面安装完成等同于正式投产。

## 开发运行

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e '.[dev,build]'
.\.venv\Scripts\python.exe -m patmail_desktop
```

- [Windows 安装和操作手册](docs/user-guide.md)
- [架构与威胁模型](docs/architecture.md)
- [Native Messaging 协议与接入](docs/bridge.md)
- [发布与维护](docs/release.md)
- [验收记录](docs/verification.md)

### 从项目根目录构建

- `python start.py`：编译 dist 后，构建包含签名扩展 ZIP 的 Windows Setup.exe；默认本地开发签名，只用于内部测试。
- `python start.py --dist-only`：只构建扩展。
- `python start.py --production-signing`：要求组织签名密钥（`PATMAIL_OTA_PRIVATE_KEY_FILE` 或 `PATMAIL_OTA_ED25519_PEM` 和 `PATMAIL_OTA_KEY_ID`）。
- 安装器输出 `patmail-desktop-manager/dist/installer/PatmailDesktopManager-Setup-x64.exe`。请先在管理器目录准备 Python 3.12 虚拟环境、`.[build]` 依赖和 Inno Setup 6。
- 本地开发密钥仅保存在忽略的 `build/local-signing/`，不得提交；发布包只包含公钥。
