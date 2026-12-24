# PatMail Observability Center

PatMail 自动化运行观测、业务效能量化、离线日志管理、增量同步与全链路诊断平台。

## 架构总览

```mermaid
flowchart TD
    A[浏览器扩展业务层 21+ 工作流] --> B[Telemetry SDK src/telemetry]
    C[Desktop Manager 桌面管理器] --> B
    B --> D[字段白名单与多层脱敏]
    D --> E[IndexedDB Outbox: patmail-telemetry]
    E --> F[午休增量同步调度器 12:00-14:00 Asia/Shanghai]
    E -.可选增强.-> G[Native Messaging -> SQLite]
    F --> H[HTTPS + FRP -> FastAPI Telemetry Server]
    H --> I[Schema 校验 / 敏感拦截 / 幂等去重]
    I --> J[(PostgreSQL / SQLite)]
    J --> K[管理者效能看板]
    J --> L[开发者诊断中心]
```

## 文档目录

- [architecture.md](./architecture.md)：分层架构与模块职责
- [event-contract.md](./event-contract.md)：`TelemetryEventV1` 协议契约
- [workflow-coverage.md](./workflow-coverage.md)：动态注册表与全部 21 个工作流业务单元覆盖矩阵
- [deployment.md](./deployment.md)：FRP / Nginx / Docker Compose / PostgreSQL 部署指南
- [acceptance-report.md](./acceptance-report.md)：阶段完成情况、实测命令与未验证项说明
