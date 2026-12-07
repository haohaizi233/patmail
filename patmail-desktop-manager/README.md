# Patmail 桌面管理中心

Windows 10 / 11 x64 的 PatMail 扩展更新客户端。此版本可运行发布查询、签名及包体校验、下载和本地诊断。更新引擎在测试中执行了目录切换、健康失败回滚和中断恢复。已接入的扩展桥只提供握手及心跳，公开构建还没有经过审计的 PatMail 业务准入适配器，因此客户端会拒绝真实扩展安装及回滚。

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
