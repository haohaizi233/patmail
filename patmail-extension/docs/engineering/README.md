# 技术知识总览

状态：current；核验基线 `48c7a844`；核验日期 2026-12-11。结构化状态见[治理清单](../governance/catalog.json)。

## 领域导航

### 1. 海牙专题（Hague）

- [海牙技术总览](hague/README.md)：生产调用与证据边界
- [技术架构总览](hague/architecture.md)
- [CDP 全链路逆向](hague/cdp-research.md)
- [JavaScript AST](hague/javascript-ast.md)
- [JSF / PrimeFaces](hague/jsf-protocol.md)
- [ViewState 状态机](hague/viewstate-state-machine.md)
- [协议指纹与漂移](hague/protocol-fingerprint.md)
- [证据关联](hague/correlation-evidence.md)
- [并发调度与容灾](hague/concurrency-and-recovery.md)
- [故障诊断与维护](hague/diagnostics-and-maintenance.md)

### 2. 文件与下载专题（Download）

- [文件与下载技术专题](download/README.md)
- [下载架构与流式打包](download/architecture.md)
- [下载命名与去重规则](download/naming-and-deduplication.md)
- [下载生命周期与恢复](download/lifecycle-and-recovery.md)
- [下载去重算法（用户原理）](../mechanisms/%E4%B8%8B%E8%BD%BD%E5%8E%BB%E9%87%8D%E7%AE%97%E6%B3%95.md)

### 3. 自动化、工作流、会话与 Agent

- [自动化事务与恢复规范](automation/README.md)
- [工作流中心技术规范](workflow/README.md)
- [会话与连接生命周期规范](session/README.md)
- [PatMail Agent 工程实现规范](agent/README.md)

## 事实与历史

用户明确确认最新实际业务验收已通过。本轮接受该状态，不为核验文档连接或操作真实 WIPO、EASY 或客户 IPMS。仓库中的阶段性计划、离线测试和历史验收分别提供限定范围内的证据，不能互相替代。未提交到 Git 的本机日志、截图和客户材料不打包入插件，也不作为仓库内可独立重放的验收材料。

历史原文在 Git 中保留，旧路径通过 `migrations.json` 保持兼容；正式插件目录仅暴露当前规范。[历史索引](../archive/README.md)不进入默认插件目录。
