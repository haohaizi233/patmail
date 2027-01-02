# PatMail 知识海洋（Knowledge Ocean）Phase 14.0 – 14.9

离线资产普查、静态依赖取证、图谱契约 v1、双向查询、只读运行覆盖层工具链（Phase 14.0），浏览器安全的业务投影、确定性三维分层布局、增量稳定更新、性能基准与离线交互预览（Phase 14.1），正式按需加载 Three.js 三维探索模式、v2 所有者级证明契约与原子代次化发布（Phase 14.2），默认关闭、严格只读隔离的本地运行回放与时间轴（Phase 14.3），资产变更影响分析、依赖证据抽屉、复用检索与稀疏回放修复（Phase 14.4），能力发现与只读组合预演（Phase 14.5），可复核临时交接（Phase 14.6），个人设计保存与版本化（Phase 14.7 / 14.7-R），受控沙箱试运行（Phase 14.8 / 14.8-R），以及发布候选（RC）冻结与生产执行资格审核（Phase 14.9）。

- Phase 14.2 验收报告：[phase14-2-report.md](acceptance/phase14-2-report.md)
- Phase 14.3 运行回放验收报告：[phase14-3-report.md](acceptance/phase14-3-report.md) · [事件能力矩阵](acceptance/phase14-3-event-matrix.md) · [脱敏样例](acceptance/phase14-3-sanitized-sample.json) · [20 轮性能样本](acceptance/phase14-3-perf-samples.json)
- Phase 14.4 变更影响分析验收报告：[phase14-4-report.md](acceptance/phase14-4-report.md) · [phase14-4-r-report.md](acceptance/phase14-4-r-report.md) · [历史样例摘要](acceptance/phase14-4-historical-sample.json) · [20 轮性能样本](acceptance/phase14-4-perf-samples.json)
- Phase 14.5 工作流能力发现与只读组合预演：[phase14-5-composition.md](contracts/phase14-5-composition.md) · [phase14-5-report.md](acceptance/phase14-5-report.md) · [phase14-5-r-report.md](acceptance/phase14-5-r-report.md)
- Phase 14.6 可复核临时交接（知识海洋 → 原工作流编辑器）：[phase14-6-handoff.md](contracts/phase14-6-handoff.md) · [phase14-6-report.md](acceptance/phase14-6-report.md) · [phase14-6-r2-report.md](acceptance/phase14-6-r2-report.md)
- Phase 14.7 个人工作流设计保存、版本比较与恢复（仅设计 · 不可运行）：[phase14-7-designs.md](contracts/phase14-7-designs.md) · [phase14-7-report.md](acceptance/phase14-7-report.md)
- Phase 14.7-R 前置修复验收报告：[phase14-7-r-report.md](acceptance/phase14-7-r-report.md)
- Phase 14.8 受控试运行与沙箱验证（默认关闭 · 零业务写入）：[phase14-8-trial.md](contracts/phase14-8-trial.md) · [phase14-8-report.md](acceptance/phase14-8-report.md) · [phase14-8-r-report.md](acceptance/phase14-8-r-report.md) · [性能样本](acceptance/phase14-8-perf-samples.json)
- Phase 14.9 发布候选（RC）与生产执行资格审核（默认关闭 · 未授权正式执行）：[phase14-9-releases.md](contracts/phase14-9-releases.md) · [release-candidate.schema.json](contracts/release-candidate.schema.json) · [release-eligibility.schema.json](contracts/release-eligibility.schema.json) · [phase14-9-report.md](acceptance/phase14-9-report.md) · [phase14-9-r-report.md](acceptance/phase14-9-r-report.md) · [策略对账矩阵](acceptance/phase14-9-policy-matrix.json) · [性能样本](acceptance/phase14-9-perf-samples.json) · [脱敏验收证据](acceptance/phase14-9-sanitized-evidence.json)
  - 样例：[valid-release-candidate-minimal.json](contracts/examples/valid-release-candidate-minimal.json)、[invalid-release-candidate-executable.json](contracts/examples/invalid-release-candidate-executable.json)、[valid-release-eligibility-minimal.json](contracts/examples/valid-release-eligibility-minimal.json)、[invalid-release-eligibility-forged.json](contracts/examples/invalid-release-eligibility-forged.json)
- Phase 15.0 企业工作流发布审批与合成授权控制面（默认关闭 · 生产执行硬禁用）：[phase15-0-current-state-audit.md](contracts/phase15-0-current-state-audit.md) · [phase15-0-enterprise-authorization.md](contracts/phase15-0-enterprise-authorization.md) · [phase15-0-golden-vectors.json](acceptance/phase15-0-golden-vectors.json) · [phase15-0-perf-samples.json](acceptance/phase15-0-perf-samples.json) · [phase15-0-sanitized-evidence.json](acceptance/phase15-0-sanitized-evidence.json) · [phase15-0-report.md](acceptance/phase15-0-report.md)
  - Schema：[enterprise-approval-artifact.schema.json](contracts/enterprise-approval-artifact.schema.json)、[enterprise-release-submission.schema.json](contracts/enterprise-release-submission.schema.json)、[enterprise-approval-decision.schema.json](contracts/enterprise-approval-decision.schema.json)、[enterprise-execution-authorization.schema.json](contracts/enterprise-execution-authorization.schema.json)、[enterprise-authorization-receipt.schema.json](contracts/enterprise-authorization-receipt.schema.json)
- Phase 14.4 契约与迁移：[MIGRATION-14.4.md](contracts/MIGRATION-14.4.md)、[impact-report.schema.json](contracts/impact-report.schema.json)、[impact-summary.schema.json](contracts/impact-summary.schema.json)
- Phase 14.2 契约迁移：[MIGRATION-14.2.md](contracts/MIGRATION-14.2.md)、[current-pointer.schema.json](contracts/current-pointer.schema.json)
- 离线构建集成：`pnpm --dir patmail-extension build:ci` 与 `pnpm --dir patmail-extension build:chrome108` 自动编译并缓存验证 `assets/knowledge-ocean/{business,engineering}/`（不含 E2E 测试钩子）。专用 E2E 构建命令为 `pnpm --dir patmail-extension build:e2e` 与 `pnpm --dir patmail-extension build:e2e:chrome108`。

## 一键命令

```powershell
# Phase 14.0：扫描、校验、测试、查询、对比
pnpm --dir patmail-extension ocean:scan
pnpm --dir patmail-extension ocean:check
pnpm --dir patmail-extension ocean:test
pnpm --dir patmail-extension ocean:query workflow publicationIntake --depth 4
pnpm --dir patmail-extension ocean:query workflow lawArticleRemarks --depth 4
pnpm --dir patmail-extension ocean:query impact "pdfjs-dist/legacy/build/pdf.mjs"
pnpm --dir patmail-extension ocean:query workflow qihu360Workspace --depth 3
pnpm --dir patmail-extension ocean:diff --base <旧快照目录> --head <新快照目录>

# Phase 14.4：资产反向影响分析、双版本对比与独立校验（退出码：0=正常, 2=输入错误, 3=校验失败, 4=严格完整裁剪）
pnpm --dir patmail-extension ocean:impact asset "external:pdfjs-dist/legacy/build/pdf.mjs" --in <快照目录> --json
pnpm --dir patmail-extension ocean:impact compare --base <旧快照目录> --head <新快照目录> --base-ref <BASE_SHA> --head-ref <HEAD_SHA> --out <输出目录>
pnpm --dir patmail-extension ocean:impact verify --in <输出目录> --base <旧快照目录> --head <新快照目录>

# Phase 14.1：确定性布局、校验、对比、基准、离线预览
pnpm --dir patmail-extension ocean:layout --in ../artifacts/knowledge-ocean/phase14-1/input-a --out ../artifacts/knowledge-ocean/phase14-1/layout-a
pnpm --dir patmail-extension ocean:layout:check --in ../artifacts/knowledge-ocean/phase14-1/layout-a
pnpm --dir patmail-extension ocean:layout:diff --base ../artifacts/knowledge-ocean/phase14-1/layout-a --head ../artifacts/knowledge-ocean/phase14-1/layout-b
pnpm --dir patmail-extension ocean:layout:bench --in ../artifacts/knowledge-ocean/phase14-1/input-a --out ../artifacts/knowledge-ocean/phase14-1/bench
pnpm --dir patmail-extension ocean:preview --in ../artifacts/knowledge-ocean/phase14-1/layout-a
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

Phase 14.1 布局产物目录（如 `artifacts/knowledge-ocean/phase14-1/layout-a/`）：

- `layout-manifest.json` — 算法版本、坐标系、双摘要（`geometryDigest` / `layoutDigest`）、数量与回退状态
- `projection.json` — 业务视图投影、折叠关系（`displayLinks`）、可达证据链（`proofs`）与工作流摘要
- `layout.json` — 确定性 3D 坐标、工作流锚点与簇边界
- `layout-check.json` — 布局校验结果

## 契约与文档

- Phase 14.0 Schema：[graph.schema.json](contracts/graph.schema.json)、[evidence.schema.json](contracts/evidence.schema.json)、[runtime-overlay.schema.json](contracts/runtime-overlay.schema.json)
- Phase 14.0 样例：[valid-minimal.json](contracts/examples/valid-minimal.json)、[invalid-dangling-edge.json](contracts/examples/invalid-dangling-edge.json)
- Phase 14.1 Schema：[layout-manifest.schema.json](contracts/layout-manifest.schema.json)、[projection.schema.json](contracts/projection.schema.json)、[layout.schema.json](contracts/layout.schema.json)
- Phase 14.1 样例：[valid-layout-minimal.json](contracts/examples/valid-layout-minimal.json)、[invalid-layout-dangling-link.json](contracts/examples/invalid-layout-dangling-link.json)
- Phase 14.1 迁移说明：[MIGRATION-14.1.md](contracts/MIGRATION-14.1.md)
- 验收报告：[phase14-0-report.md](acceptance/phase14-0-report.md)、[phase14-1-report.md](acceptance/phase14-1-report.md)
- 渲染复用矩阵：[rendering-reuse-matrix.md](acceptance/rendering-reuse-matrix.md)
- 接入模式决策记录：[adr-001-ocean-integration-mode.md](acceptance/adr-001-ocean-integration-mode.md)

## 工具边界

- 仅对 `patmail-extension/src` 做模块级与 AST 级扫描；对 `patmail-telemetry-server`、`patmail-observability-web`、`patmail-desktop-manager` 仅做边界级盘点。
- 不读取 `HAR/`、`DOM/`、`API/`、`UI/`、`data/`、`log/`、`.env` 与证书内容。
- 无网络请求、无 Chrome 监听、无后台常驻进程、不修改业务代码。
