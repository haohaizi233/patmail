# 文档治理与架构重构审计报告

- **审查与重构基线**：`48c7a8447ee3d6df59e0c286d01ec650fec946c4`
- **审计日期**：`2026-12-11`
- **治理清单**：[inventory.json](inventory.json)、[inventory.md](inventory.md)、[catalog.json](catalog.json)、[migrations.json](migrations.json)

## 1. 重构前后量化指标对比

| 指标 | 重构前（基线实测） | 重构后（当前实测） |
|---|---:|---:|
| 全部 Markdown 文档文件数（含 `API/` 与根文档） | 595 | 601 |
| 根目录 `docs/` 文件数（含 `.js` / `.json`） | 247 | 227 |
| `patmail-extension/docs/` 文件数 | 290 | 304 |
| `patmail-extension/docs/` 根层散落文件数 | 177 | 2（`README.md`、`cdp-observer.md`） |
| `Phase` 根层散落文件数 | 129 | 0（全部归档至 `archive/phases/`） |
| 完全重复权威文档组（含 `dependency-inventory.json`） | 22 | 0 |
| 失效内部链接（`docs:check`） | 0 | 0 |
| 新增历史豁免（`legacyIssues` / `grandfathered`） | 0 / 0 | 0 / 0 |
| 迁移循环或无效目标数 | 0 | 0 |
| 未分类文件数 | 0 | 0 |
| 现行规范错误展示数 | 0 | 0 |

## 2. 主要治理成果

1. **消除重复权威来源**：移除根目录 `docs/architecture/` 下 21 个重复文件与 `docs/security/agent-model-security.md`，保留 `patmail-extension/docs/` 为唯一权威正文，并更新 `architecture-check.mjs` 仅输出单份 `dependency-inventory.json`。
2. **统一信息架构**：
   - 根目录 `docs/README.md` 重写为全项目文档导航中心；原三家 Agent 学习笔记完整迁移至 `docs/research/agent/`。
   - `patmail-extension/docs/` 建立 `README.md` 总览，将 129 份 Phase 1–3 文档按阶段归档至 `archive/phases/`，将 20 份历史下载/故障记录归档至 `archive/incidents/download/` 与 `archive/releases/`，将 20 份散落海牙文档归档或指向 `engineering/hague/`。
   - 基于 `48c7a844` 源码新增并核验 `engineering/download/`、`engineering/automation/`、`engineering/workflow/`、`engineering/session/`、`engineering/agent/` 与 `troubleshooting/download.md`。
3. **离线文档兼容与门禁增强**：
   - `src/app/docs/index.ts` 同步适配 `docs/research/agent/` 与新增工程专题树，并支持通过 `catalog.migrations` 解析已移除旧路径。
   - `docs-check.mjs` 新增 `old_path_removed` 支持、迁移循环检测（`MIGRATION_CYCLE`）与 HTML 显式锚点校验；`docs-audit.mjs` 适配新目录分类规则。
   - 新增 [文档新增与维护规范](authoring-guide.md) 固化长期维护制度。
