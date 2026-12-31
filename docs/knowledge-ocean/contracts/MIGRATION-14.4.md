# Knowledge Ocean Phase 14.4 契约兼容与迁移说明

- Phase 14.4 **完全兼容**现有 Phase 14.2 `v2` 静态束格式（`current.json` / `layout-manifest.json` / `projection.json` / `layout.json`）。
- 现有 `v2` 束无需重新生成即可在探索器中完成资产检索、反向路径高亮、三栏证据抽屉及复用参考分析。
- 新增 `impact-summary.json` 为**完全可选**的按需伴随产物（仅在构建时显式传入 `--impact-summary <path>` 才写入 `gens/<contentId>/impact-summary.json`），默认构建产物与原 `v2` 完全一致。
- 严格绑定字段：`view`、`contentId`、`projectionDigest`、`sourceDigest`、`summaryDigest`（SHA-256）；任一字段不匹配或含绝对路径时加载器直接拒绝并清空摘要状态，不影响基础探索器。
- 运行回放保持默认关闭（`KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLED = false`）。E2E 测试钩子（`__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__` 与 `configureReplayReaderForTest`）仅在 `build:e2e` / `build:e2e:chrome108` 显式构建模式中存在。

## 独立回滚开关

- 停用静态资产影响抽屉：`localStorage.setItem('patmail.knowledgeOcean.impact.disabled', '1')`
- 停用「本次变更」摘要页签：`localStorage.setItem('patmail.knowledgeOcean.changeSummary.disabled', '1')`
- 停用探索器整体入口：`localStorage.setItem('patmail.knowledgeOcean.disabled', '1')`
- 停用运行回放：`localStorage.removeItem('patmail.knowledgeOcean.runtimeReplay.enabled')`

以上开关互相独立，不涉及任何数据库清理或遥测队列改动。
