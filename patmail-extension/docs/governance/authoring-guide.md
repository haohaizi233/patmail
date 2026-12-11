# PatMail 文档新增与维护规范

为保持文档体系单一权威、可审计、可离线打包，后续新增或修改文档必须遵守本规范。

## 1. 文档放置位置

| 文档类型 | 放置目录 | 是否自动进入插件菜单 |
|---|---|---|
| 跨组件项目总入口与研究笔记 | 根目录 `docs/`（如 `docs/research/`） | 仅 `docs/research/agent/` 进入「agent学习」 |
| 用户操作指南 | `patmail-extension/docs/usage/` | 是（「使用文档」） |
| 业务工作流说明 | `patmail-extension/docs/workflows/` | 是（「工作流」） |
| 对用户有意义的算法原理 | `patmail-extension/docs/mechanisms/` | 是（「原理说明」） |
| 现行系统架构规范 | `patmail-extension/docs/architecture/` | 否（仓库技术规范） |
| 核心技术实现与逆向规范 | `patmail-extension/docs/engineering/<domain>/` | 需在 `catalog.json` 登记 `current` 且 `display: true` 才进入「逆向与算法」 |
| 现行故障排查手册 | `patmail-extension/docs/troubleshooting/` | 否 |
| 历史故障复盘 | `patmail-extension/docs/archive/incidents/<domain>/` | 否（禁止进入用户菜单） |
| 阶段实施/验收/结项报告 | `patmail-extension/docs/archive/phases/` | 否 |
| 版本迁移与发布专项 | `patmail-extension/docs/archive/releases/` | 否 |
| 外部平台/EASY 接口契约 | 根目录 `API/` | 是（「接口文档」） |

## 2. 核心维护原则

1. **先更新已有主题正文，不堆叠日期化碎片**：同一技术主题已有权威正文时，直接基于最新源码更新该文档，禁止在 `docs/` 根层平铺新文件。
2. **禁止复制粘贴同一份正文**：需要跨目录引用时使用 Markdown 相对链接或索引页，保持 Single Source of Truth。
3. **现行规范必须绑定代码核验**：新增或修改 `engineering/` 下的文档，必须在 `patmail-extension/docs/governance/catalog.json` 登记 `last_verified_commit`、`last_reviewed`、`evidence_level` 与 `related_sources`。
4. **旧路径迁移必须同步登记**：移动或归档旧文档时，必须在 `migrations.json`（与 `catalog.json` 保持完全一致）记录 `old_path` → `canonical_path`，并由脚本修复所有内部相对链接。
5. **提交前必跑门禁**：
   - `pnpm docs:check`（必须保持 `errors: []`, `legacyIssues: 0`, `grandfathered: 0`）
   - `pnpm docs:audit`（更新治理清单）
   - `pnpm typecheck` 与 `pnpm test:unit`
