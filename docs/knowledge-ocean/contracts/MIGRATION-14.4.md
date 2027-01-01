# Knowledge Ocean Phase 14.4 契约兼容与迁移说明

- Phase 14.4 **完全兼容**现有 Phase 14.2 `v2` 静态束格式（`current.json` / `layout-manifest.json` / `projection.json` / `layout.json`）。
- 现有 `v2` 束无需重新生成即可在探索器中完成资产检索、反向路径高亮、三栏证据抽屉及复用参考分析。
- 新增 `impact-summary.json` 为**完全可选**的按需伴随产物（仅在构建时显式传入 `--impact-summary <path>` 才写入 `gens/<contentId>/impact-summary.json`），默认构建产物与原 `v2` 完全一致。
- 严格绑定字段：`view`、`contentId`、`projectionDigest`、`sourceDigest`、`headCommit`（精确全 SHA，不做前缀碰巧匹配）、`reportDigest`、`summaryDigest`（SHA-256）；任一字段不匹配、未知字段、嵌套超深、体积超出 UTF-8 字节上限或含绝对路径时加载器直接拒绝并清空摘要状态与复制入口，不影响基础探索器。
- **Phase 14.4-R（schemaVersion=2）**：
  - 显式拒绝旧版 `schemaVersion=1` 伴随摘要（错误码 `SUMMARY_SCHEMA_UNSUPPORTED`，提示重新生成）。
  - R1 引入 `disposition`（`analyzed` / `excluded_non_traversable` / `excluded_type_only` / `unverified_candidate` / `target_missing`）、`excludedChanges` 与 `seedAccounting`（含 `bySide`），并强制逐工作流 `side` 在部分覆盖下标注 `insufficient_evidence`。
  - R2 将快照校验下沉至全部公开入口（`asset` / `compare` / `verify` 与编程 API），无快照 `verify` 明确返回 `verificationScope: "structure_and_digest_only"` 与警告。
  - R3 `build-knowledge-ocean-bundles.mjs --impact-summary` 必须在修改任何输出目录之前完成报告类型、完整 `head.sourceCommit`/摘要绑定、显式 `--base-snapshot`（跨提交报告）及完整 `verifyImpactReportIntegrity` 校验；双视图先在同文件系统临时目录准备并校验通过后再原子切换，`impact-summary.json` 不写入构建缓存。
  - R4 前端提供 6 种可读中文状态（`正在核验来源`、`未提供对照快照`、`报告与当前图谱不匹配`、`报告校验未通过`、`当前范围未发现可证实的工作流`、`覆盖有限，仍需人工核对`），中文优先级与原因标签，`reasonCount > reasons.length` 时显式提示截断与总原因数。
- 运行回放保持默认关闭（`KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLED = false`）。E2E 测试钩子（`__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__` 与 `configureReplayReaderForTest`）仅在 `build:e2e` / `build:e2e:chrome108` 显式构建模式中存在。

## 独立回滚开关

- 停用静态资产影响抽屉：`localStorage.setItem('patmail.knowledgeOcean.impact.disabled', '1')`
- 停用「本次变更」摘要页签：`localStorage.setItem('patmail.knowledgeOcean.changeSummary.disabled', '1')`
- 停用探索器整体入口：`localStorage.setItem('patmail.knowledgeOcean.disabled', '1')`
- 停用运行回放：`localStorage.removeItem('patmail.knowledgeOcean.runtimeReplay.enabled')`

以上开关互相独立，不涉及任何数据库清理或遥测队列改动。
