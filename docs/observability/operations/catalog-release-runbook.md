# PatMail 可信计量契约与发布操作手册（Catalog Release Runbook）

> 适用阶段：Phase 10.3-R3 起
> 单一事实来源：`patmail-extension/src/workflow/registry/metadata.ts` → `buildWorkflowRegistry()` → `resolveTelemetryPlan()`
> 生成器：`patmail-extension/scripts/ci/generate-measurement-catalog.mjs`
> 语义差异工具：`patmail-extension/scripts/ci/measurement-catalog-diff.mjs`

## 一、新增工作流标准流程

1. 在 `patmail-extension/src/workflow/registry/presentation.ts` 与 `patmail-extension/src/workflow/registry/metadata.ts` 注册工作流与 `measurement` 描述符（如需多指标，明确 `metricId`、`unit`、`measurementVersion`、`aggregation`、`confirmation` 与 `primaryMetric`）。
2. 如为旧工作流合并/重命名，必须在目标工作流的 `measurement.legacyWorkflowIds` 中声明历史兼容映射（保留旧 `workflowId`、`unit`、`measurementVersion` 与 `canonicalWorkflowId`），禁止删除历史身份或直接改写历史事件。
3. 在扩展目录执行：

```bash
pnpm --dir patmail-extension observability:catalog:diff --format markdown
pnpm --dir patmail-extension observability:catalog:generate
pnpm --dir patmail-extension observability:catalog:check
```

4. 提交同步后的 `patmail-telemetry-server/app/catalog/measurement-catalog.json`（`schemaVersion: 2`，不含动态时间戳或 Git SHA）。

## 二、目录与来源证明分离

- **稳定业务契约**（受 Git 管理）：`patmail-telemetry-server/app/catalog/measurement-catalog.json`
  - `contentDigest` 仅哈希 `{ schemaVersion, catalogVersion, workflows, metrics, compatibility }`。
  - 避免因提交 Git SHA 造成无限循环。
- **动态发布来源**（由 CI / 构建输出）：`artifacts/observability/measurement-catalog-manifest.json`
  - 包含 `sourceRevision`、`buildWorkflowRunId`、`buildRunAttempt`、`generatorVersion`、`generatedAt`、`contentDigest`。

## 三、语义差异与阻断策略

| 变化类型 | 级别 | CI 行为 |
| --- | --- | --- |
| 新增工作流 / 新增指标 | `ADDITIVE` | 允许（需同步服务端目录资产） |
| 修改中文展示名 / 升级版本号 | `COMPATIBLE` | 允许 |
| 工作流数量相同但 ID 被替换 | `REQUIRES_COMPATIBILITY_RULE` | 无 `legacyWorkflows` 声明时阻断 |
| 删除仍被依赖的工作流且无兼容声明 | `REQUIRES_COMPATIBILITY_RULE` | 阻断 |
| 未升级 `measurementVersion` 修改单位 / 聚合方式 / 确认方式 | `BREAKING` | 阻断 |
| 删除指标 / 缩小数量范围 / 版本降级 | `BREAKING` | 阻断 |

## 四、受控发布顺序

1. 构建最新扩展（`pnpm build:ci` 与 `pnpm build:chrome108`）并生成确定性目录。
2. 执行 `pnpm observability:catalog:check` 与跨端契约兼容矩阵（`test_phase10_3r3_contract_matrix.py`）。
3. 构建服务端镜像（Dockerfile 内置启动校验 `TrustedMeasurementCatalog.from_file()`，若目录缺失或摘要不符直接失败）。
4. 发布新目录或滚动升级服务端。
5. 通过 `GET /api/v1/telemetry/config` 验证服务端实际加载的 `catalogVersion`、`catalogDigest`、`workflowCount`、`metricCount`。
6. 对因服务端目录落后暂存的事件执行 `POST /api/v1/measurements/reclassify`（仅 `policy:write` 管理员权限可调用，普通安装终端返回 403）。
7. 执行 `GET /api/v1/reconciliation` 确认 `consistent: true`。
8. 兼容验证通过后，再放量发布对应扩展版本。

## 五、回滚与故障恢复

- 若新目录激活校验失败（摘要不匹配、重复 `workflowId`/`metricId`、非法聚合/确认模式），服务保持原有效目录继续运行，返回 HTTP 400。
- 如需回滚已激活目录：调用 `POST /api/v1/measurement-catalog/rollback`（仅 `policy:write` 权限），将原子切回上一版本。
- `POST /api/v1/measurements/reclassify` 幂等：重复执行不会重复晋升或重复累计业务量。

## 六、数据库持久化与运维诊断（Phase 10.3-R4）

- 服务端通过 `migrations/007_phase10_3r4_catalog_state.sql`（`measurement_catalog_versions` 表）持久化管理员激活或回滚的可信目录；服务重启时优先从数据库恢复当前激活目录，不再静默回退至镜像内置旧目录。
- `/api/v1/telemetry/config` 返回 `supportsCatalogQuarantine: true`，用于区分支持暂存协议的旧目录服务端与完全不支持新版协议的旧二进制服务端。
- 管理员可通过租户隔离接口 `GET /api/v1/diagnostics/catalog` 查看当前激活目录摘要前缀、扩展版本分布、待重分类暂存数量、最早暂存时间、未分类历史事件数与近期目录操作审计。
- 试点前执行只读预检查脚本：`python deploy/observability/preflight-observability.py --server-url <URL> --database-url <DB_URL>`，验证 HTTPS、健康状态、目录摘要、`supportsCatalogQuarantine` 及 `measurement_catalog_versions` 表存在性。
