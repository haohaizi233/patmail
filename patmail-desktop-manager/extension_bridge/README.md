# PatMail 扩展桥接模块

测试环境可以将 `native-bridge.js` 导入 MV3 Service Worker，调用 `startDesktopBridge()` 建立已绑定扩展的诊断握手。业务准入通过审计前，更新指令保持拒绝。注册和回归步骤见 [扩展桥接协议](../docs/bridge.md)。
