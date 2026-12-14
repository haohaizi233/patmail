# 工作流中心技术规范

本目录说明工作流中心（Workflow Center）的注册表、模板引擎、能力执行与工作台交互实现。

## 文档目录

- [工作流中心架构（原 v3.1）](architecture.md)：注册中心、能力编译与拖拽排序架构设计
- [Workspace Template Engine V2 架构规范](workspace-template-engine-v2.md)：统一元数据、声明式规则引擎、三态覆盖与无损迁移设计

## 当前源码模块分布

- **`src/workflow/registry/`**：工作流元数据、展示分类与注册表（`registry.ts`、`metadata.ts`、`presentation.ts`）
- **`src/workflow/templates/`**：岗位模板、参数 Schema、导入导出与迁移（`schema.ts`、`matcher.ts`、`apply.ts`）
- **`src/workflow/capabilities/`**：能力注册、参数解析与运行时执行（`registry.ts`、`compiler.ts`、`resolver.ts`、`runtime.ts`）
- **`src/workflow/preferences/` & `src/workflow/drag/`**：工作台布局偏好持久化与二维拖拽锚点/碰撞计算

> 各业务工作流的操作指南保留在 [`workflows/`](../../workflows/README.md)。
