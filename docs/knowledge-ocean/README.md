# PatMail 知识海洋（Knowledge Ocean）Phase 14.0

离线资产普查、静态依赖取证、图谱契约 v1、双向查询与只读运行覆盖层工具链。本阶段不包含正式三维渲染开发。

## 一键命令

```powershell
pnpm --dir patmail-extension ocean:scan
pnpm --dir patmail-extension ocean:check
pnpm --dir patmail-extension ocean:test
pnpm --dir patmail-extension ocean:query workflow publicationIntake --depth 4
pnpm --dir patmail-extension ocean:query workflow lawArticleRemarks --depth 4
pnpm --dir patmail-extension ocean:query impact "pdfjs-dist/legacy/build/pdf.mjs"
pnpm --dir patmail-extension ocean:query workflow qihu360Workspace --depth 3
pnpm --dir patmail-extension ocean:diff --base <旧快照目录> --head <新快照目录>
```

## 产物目录

默认输出到 `artifacts/knowledge-ocean/`（已在 `.gitignore` 中忽略，可随时离线复现）：

- `manifest.json` — schema 版本、源提交、计量目录摘要、内容摘要、数量与覆盖率
- `graph.json` — 规范化节点与边（无运行时坐标/颜色/布局数据）
- `evidence.json` — 源码行号（1 起算）与 JSON Pointer 证据索引（不含源码片段）
- `diagnostics.json` — 未解析动态导入、动态 URL、候选规范化 ID 与循环依赖诊断
- `reconciliation.json` — 注册表 / 计量目录 / 能力定义 / 入口四向对账
- `inventory.csv` — 按工作流汇总表（含 CSV 公式注入防护）
- `report.md` — 含复用排行与工作流摘要的 Markdown 报告
- `run-report.json` — 非确定性运行元数据（生成时间、Node 版本、平台与耗时）

## 契约与文档

- Schema：[graph.schema.json](contracts/graph.schema.json)、[evidence.schema.json](contracts/evidence.schema.json)、[runtime-overlay.schema.json](contracts/runtime-overlay.schema.json)
- 样例：[valid-minimal.json](contracts/examples/valid-minimal.json)、[invalid-dangling-edge.json](contracts/examples/invalid-dangling-edge.json)
- 验收报告：[phase14-0-report.md](acceptance/phase14-0-report.md)
- 渲染复用矩阵：[rendering-reuse-matrix.md](acceptance/rendering-reuse-matrix.md)
- 接入模式决策记录：[adr-001-ocean-integration-mode.md](acceptance/adr-001-ocean-integration-mode.md)

## 工具边界

- 仅对 `patmail-extension/src` 做模块级与 AST 级扫描；对 `patmail-telemetry-server`、`patmail-observability-web`、`patmail-desktop-manager` 仅做边界级盘点。
- 不读取 `HAR/`、`DOM/`、`API/`、`UI/`、`data/`、`log/`、`.env` 与证书内容。
- 无网络请求、无 Chrome 监听、无后台常驻进程、不修改业务代码。
