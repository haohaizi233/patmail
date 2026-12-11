# PatMail 浏览器扩展文档中心

本目录是 `patmail-extension` 的正式文档、技术知识库、质量门禁与历史档案中心。所有技术规范均受 [文档治理目录](governance/catalog.json) 与 `pnpm docs:check` 门禁约束。

## 目录结构

| 目录 | 职责 | 入口 |
|---|---|---|
| `architecture/` | 当前系统架构规范、依赖矩阵与模块边界 | [current-architecture.md](architecture/current-architecture.md) |
| `engineering/` | 分领域现行工程实现规范（海牙、下载、自动化、工作流、会话、Agent） | [engineering/README.md](engineering/README.md) |
| `workflows/` | 各业务工作流使用与执行指南 | [workflows/README.md](workflows/README.md) |
| `usage/` | 面向用户的操作使用手册（01–15） | [usage/01-快速上手.md](usage/01-%E5%BF%AB%E9%80%9F%E4%B8%8A%E6%89%8B.md) |
| `mechanisms/` | 面向用户的核心算法与机制说明 | [mechanisms/](mechanisms/%E4%B8%8B%E8%BD%BD%E5%8E%BB%E9%87%8D%E7%AE%97%E6%B3%95.md) |
| `troubleshooting/` | 现行故障定位与排障手册 | [troubleshooting/download.md](troubleshooting/download.md) |
| `ci/` | CI 质量门禁、测试矩阵与本地复现指南 | [ci/quality-gates.md](ci/quality-gates.md) |
| `security/` | Agent 模型安全边界与权限规范 | [security/agent-model-security.md](security/agent-model-security.md) |
| `schemas/` | 机器可读契约（如工作台模板 Schema） | [schemas/patmail-workspace-template.schema.json](schemas/patmail-workspace-template.schema.json) |
| `governance/` | 文档治理目录、迁移映射、审计报告与新增规范 | [governance/README.md](governance/README.md) |
| `examples/` | 配置与模板示例 | [examples/templates/qihu360-workspace.patmail-template.json](examples/templates/qihu360-workspace.patmail-template.json) |
| `archive/` | 历史阶段报告、旧版方案、故障复盘与版本迁移记录（不进入离线用户菜单） | [archive/README.md](archive/README.md) |

## 其他根层保留文档

- [CDP 只读诊断日志使用与维护说明](cdp-observer.md)（由 `AGENTS.md` 直接引用）
