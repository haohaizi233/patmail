# Windows Native Messaging 实机验证清单

当前自动化环境未在 Windows 实机安装并运行 Desktop Manager Native Host，因此本项诚实标记为 **未执行（unverified）**。

实机验证步骤：
1. 安装并启动 `patmail-desktop-manager`，确认 Native Host 清单 `com.patmail.desktop_manager` 已注册。
2. 开启扩展遥测并触发一次工作流，确认 `patmail-desktop-manager` 数据目录生成脱敏镜像事件。
3. 在扩展中设置本地 `enabled=false` 后再次执行工作流，确认不再产生 Native Mirror 通信。
4. 断网与重启浏览器后确认未确认事件保留且中文路径正常写入。
