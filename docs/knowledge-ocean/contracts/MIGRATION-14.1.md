# Knowledge Ocean Phase 14.0 → Phase 14.1 契约迁移说明

- **事实图零破坏**：Phase 14.1 不修改 `graph.schema.json`、`evidence.schema.json`、`runtime-overlay.schema.json`，也不向 `graph.json` 写入任何坐标、颜色或布局字段。
- **浏览器安全规则拆分**：`EDGE_RULES`、`NODE_KINDS`、`EDGE_KINDS`、`BUSINESS_VISIBLE_KINDS`、稳定比较函数与纯 JS SHA-256 抽取至 `ocean-rules.mjs`；原 `ocean-schema.mjs` 重新导出全部既有符号，兼容所有旧调用方。
- **新增独立契约**：
  - `layout-manifest.schema.json`（`schemaVersion: 1`）：承载来源提交、双摘要、坐标系、数量汇总与回退状态。
  - `projection.schema.json`（`schemaVersion: 1`）：承载折叠后可画关系 `displayLinks`（含 `representativeOnly`）、分层 `unverifiedLinks`/`membershipLinks`、范围外可展开路径 `outOfBudgetPaths`、五维预算状态 `budgetStatus`、证据引用 `evidenceRefs` 与 `assetIndex`。
  - `layout.schema.json`（`schemaVersion: 1`，`algorithmVersion: 14.1.0-layered-ocean-v1`）：承载三维世界坐标、分类簇、工作流锚点、`OceanCameraRig` 适配参数与几何质量指标。
- **双摘要分离**：`geometryDigest` 仅覆盖语义 ID、视角、种子与三维几何，对源提交号、文案与行号平移保持不变；`layoutDigest` 覆盖完整布局清单与内容完整性。
