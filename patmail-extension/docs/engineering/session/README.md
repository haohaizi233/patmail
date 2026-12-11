# 会话与连接生命周期规范

本规范说明 EASY 及外部平台（360 IPMS、美的 IPMS、吉利企业邮、WIPO eHague 等）的会话探测、账号隔离与失效保护边界。

## 核心原则

1. **EASY 主站会话隔离**：
   - 所有恢复账本与工作区作用域均绑定站点源与当前登录人（`scopeFromConnection`、`systemScope`），跨账号切换时自动隔离任务状态与缓存，禁止把 A 账号的草稿或权限带入 B 账号。
   - 写操作前必须复核 `sessionStatus === 'authenticated'`；会话失效或登录人变更时立即中止派发并记录 `not-sent`。
2. **外部平台只读探测与手动登录边界**：
   - 外部平台（WIPO eHague、360 IPMS、美的 IPMS、腾讯企业邮等）遵循浏览器既有登录态探测原则；Edge 158+ 与 Chrome 108+ 兼容标签页聚焦与 `MAIN` 世界回退探测。
   - 不得在后台自动化中绕过验证码、双因素认证或代填明文凭据。
3. **历史参考**：早期 EASY 会话恢复专题记录已归档至 [`archive/session/easy-session-recovery.md`](../../archive/session/easy-session-recovery.md)。
