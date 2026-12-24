# PatMail Observability Center 架构设计

## 1. 设计原则

- **Offline First**：核心业务执行不依赖中央日志服务器；断网、超时、认证失效或数据库不可用时，扩展本地继续运行并持久化事件。
- **业务与遥测分离**：业务状态、`WorkflowWal` 状态与遥测上传状态严格解耦，绝不因日志上传失败或重试而重新执行业务写操作。
- **多层白名单脱敏**：源头白名单 → SDK 脱敏 → 本地落盘 → 上传前二次脱敏 → 服务端严格校验与拒绝。

## 2. 分层结构

```mermaid
flowchart LR
    subgraph Client[浏览器扩展 patmail-extension]
        WF[21+ 工作流 / WAL / Bridge / Runtime]
        SDK[src/telemetry SDK]
        IDB[(IndexedDB: patmail-telemetry)]
        SYNC[TelemetrySyncScheduler]
    end
    subgraph Desktop[桌面管理器 patmail-desktop-manager]
        NM[Native Messaging Host]
        SQ[(SQLite 增强副本)]
    end
    subgraph Server[遥测服务端 patmail-telemetry-server]
        API[FastAPI Ingestion & Query API]
        REPO[Repository 事务幂等去重]
        DB[(PostgreSQL / SQLite)]
    end
    subgraph Web[观测台 patmail-observability-web]
        MGMT[管理者效能看板]
        DEV[开发者诊断中心]
    end

    WF --> SDK --> IDB --> SYNC --> API --> REPO --> DB
    IDB -.可选镜像.-> NM --> SQ
    DB --> MGMT
    DB --> DEV
```

## 3. 模块职责

- `patmail-extension/src/telemetry/`：协议契约、白名单脱敏、IndexedDB Outbox、午休增量同步、Native 镜像适配器、动态工作流覆盖注册。
- `patmail-extension/src/app/components/TelemetrySettingsSection.vue`：设置页「运行日志与诊断」卡片（积压计数、手动同步、导出脱敏诊断包）。
- `patmail-telemetry-server/`：独立终端注册/撤销、凭证哈希校验、敏感数据拦截、Gzip 解压限制、幂等入库、RBAC、日度聚合回补。
- `patmail-observability-web/`：管理者效能看板（总览、工作流、部门、基线）与开发者诊断中心（运行列表、Span 瀑布图、错误聚类、版本回归、终端健康）。
- `patmail-desktop-manager/src/patmail_desktop/telemetry/`：受控 SQLite 镜像存储，目录固定于 `%LOCALAPPDATA%\PatMail\Telemetry\`。
