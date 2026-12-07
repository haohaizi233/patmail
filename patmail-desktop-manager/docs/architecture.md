# Patmail 桌面管理中心架构

桌面端作为独立代码库开发。调研基线为同工作区 PatMail 提交 `326c55c1`。扩展使用 MV3、Vite 和 TypeScript，入口由 `manifest.json` 绑定到 `background.js`。`build:bundle` 构建扩展，`build:ci` 用于无需监听日常浏览器的构建。扩展没有固定 manifest key，也未授予 Native Messaging。WorkflowWal 记录 EASY 工作流写入，仍需核实下载、后台回执及各站点任务是否都进入统一准入。签名包首次接入 Native Messaging 需要一次人工授权。

```mermaid
flowchart LR
  G[GitHub Release 或企业镜像] --> V[更新清单和包校验]
  Q[QML 与 ViewModel] --> W[Qt 工作线程]
  W --> V
  V --> T[更新用例]
  T --> D[(SQLite 事务日志)]
  T --> F[同卷 staging 和备份]
  T --> I[用户级 IPC]
  I --> H[Native Messaging Host]
  H <--> E[PatMail MV3 服务工作线程]
```

```mermaid
stateDiagram-v2
  [*] --> STAGING
  STAGING --> WAITING_FOR_IDLE
  WAITING_FOR_IDLE --> BACKING_UP
  BACKING_UP --> INSTALLING
  INSTALLING --> RELOADING
  RELOADING --> HEALTH_CHECKING
  HEALTH_CHECKING --> COMMITTED
  HEALTH_CHECKING --> ROLLING_BACK
  INSTALLING --> ROLLING_BACK
  ROLLING_BACK --> ROLLED_BACK
  ROLLING_BACK --> RECOVERY_REQUIRED
  RECOVERY_REQUIRED --> ROLLED_BACK
```

先记录目录切换意图及新旧内容摘要，再分别在同一卷上重命名。更新记录同时保留旧目录和 staging 路径。识别失败时保留现场并要求恢复。安装结果由重新加载后新连接报告的版本及业务健康检查确定。旧版本也须通过健康检查才能结束回滚。正常浏览器首次安装由用户在扩展管理页加载指定目录。企业 CRX 则由浏览器策略控制安装及更新，不能和本应用的目录更新同时用于同一扩展。

## 威胁模型

| 威胁 | 控制 |
|---|---|
| 被篡改的发布服务器或代理 | TLS 验证，固定可信公钥，Ed25519 校验完整规范化清单并绑定包哈希和长度 |
| 旧包重放或同版本替换 | SemVer 比较，保留安装记录，同版本仅接受同摘要 |
| 恶意 ZIP | 有界解压，拒绝路径穿越、Windows 设备名、重解析点、重复路径和可执行文件 |
| 权限变化或扩展身份变化 | 安装前对比；要求人工处理权限变化 |
| 并发更新、中途断电或文件占用 | 跨进程锁、SQLite 日志、同卷目录移动、按磁盘摘要恢复 |
| 外部写入结果待核验 | 等待明确空闲并持有准入锁，未知业务健康时停止 |
| 本机其他用户 | 用户级 IPC 和扩展 ID 白名单。相同 Windows 用户下的任意代码执行超出此信任边界 |

发布密钥由发布环境保管。轮换通过双公钥重叠的受信任桌面版本分发，验收后移除旧公钥。默认源码不含虚构的生产公钥。
