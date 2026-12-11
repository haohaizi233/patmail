# PatMail Agent 工程实现规范

本目录说明 PatMail 插件内置 AI Agent（`src/agent/`）的工具注册、只读检索边界、知识库索引与安全约束。

> **重要区分**：根目录 [`docs/research/agent/`](../../../../docs/research/agent/README.md) 属于三家 Agent 框架的外部技术研究与学习笔记，**不代表 PatMail 自身现行代码实现**；PatMail 自身 Agent 以本目录与 `src/agent/` 为准。

## 核心模块（`src/agent/`）

- **工具注册与权限边界**：`src/agent/tools/registry.ts`、`contracts.ts` 与分类工具集（`case-tools.ts`、`deadline-tools.ts`、`mail-tools.ts`、`workflow-tools.ts`、`documentation-tools.ts`、`connection-tools.ts`、`memory-tools.ts`）。只读接口检索与写入动作严格分离。
- **文档与 API 检索**：`src/agent/api-docs.ts` 直接索引仓库根目录 `API/` 文档；`src/agent/tools/documentation-tools.ts` 为 Agent 提供离线文档检索能力。
- **本地知识库与记忆**：`src/agent/rag-sqlite.ts`、`rag-store.ts`、`rag-graph.ts`、`memory.ts`。
- **执行循环与安全策略**：`src/agent/loop.ts`、`turn-policy.ts`、`config.ts`、`llm.ts`；安全边界规范见 [`security/agent-model-security.md`](../../security/agent-model-security.md)。
