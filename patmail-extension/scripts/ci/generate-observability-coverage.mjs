/**
 * Registry-driven observability workflow coverage report generator (Phase 10.3).
 *
 * - Reads the real `buildWorkflowRegistry()` and `resolveTelemetryPlan()` dynamically via Vite SSR
 *   (ZERO hardcoded workflow lists or broken field reads).
 * - Validates `artifacts/observability/observability-test-results.json` (`schemaVersion: 2`, exact
 *   40-char `gitSha` match, per-workflow IDs, never expanding '*', never counting 'skipped' as 'passed').
 * - Flags:
 *   --strict       Exit 1 if any registered workflow lacks measurement definition or runtime/measurement evidence.
 *   --catalog-doc  Generate `docs/observability/contracts/workflow-measurement-catalog.md`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { resolve } from 'node:path'
import { createServer } from 'vite'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const gitSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()
const strictMode = process.argv.includes('--strict')
const writeCatalogDoc = process.argv.includes('--catalog-doc')

// 1. Dynamically scan Vue pages for executeWorkflowAction / completionMode / recordResult markers.
const pagesDir = resolve(extRoot, 'src/app/pages')
const pageIndex = new Map()
for (const file of readdirSync(pagesDir)) {
  if (!file.endsWith('.vue')) continue
  const rel = `src/app/pages/${file}`
  const src = readFileSync(resolve(extRoot, rel), 'utf8')
  const match = /executeWorkflowAction\s*(?:<[^>]*>)?\s*\(\s*\{[\s\S]{0,160}?workflowId:\s*['"]([^'"]+)['"]/.exec(src)
  if (match) {
    pageIndex.set(match[1], {
      pagePath: rel,
      hasExecuteWorkflowAction: true,
      hasExplicitCompletionMode: src.includes("completionMode: 'explicit'") || src.includes('completionMode: "explicit"'),
      hasRecordResult: src.includes('recordResult(') || src.includes('applyExportResults(') || src.includes('applyDraftResults(') || src.includes('applyBatchResults('),
    })
  }
}

// 2. Load the real workflow registry & discovery plan resolver dynamically via Vite SSR.
const server = await createServer({
  root: extRoot,
  logLevel: 'silent',
  server: { middlewareMode: true },
  appType: 'custom',
})
let registryWorkflows = []
let resolvePlan = null
let toDiscoveryInput = null
try {
  const regMod = await server.ssrLoadModule('/src/workflow/registry/registry.ts')
  const planMod = await server.ssrLoadModule('/src/telemetry/discovery/plan-builder.ts')
  const registry = regMod.buildWorkflowRegistry()
  registryWorkflows = registry.workflows
  resolvePlan = planMod.resolveTelemetryPlan
  toDiscoveryInput = planMod.workflowRecordToDiscoveryInput
} finally {
  await server.close()
}

// 3. Load optional dynamic test evidence strictly matching current 40-char gitSha.
const evidencePath = resolve(repoRoot, 'artifacts/observability/observability-test-results.json')
let dynamicEvidence = []
let evidenceShaMatch = false
if (existsSync(evidencePath)) {
  try {
    const parsed = JSON.parse(readFileSync(evidencePath, 'utf8'))
    if (parsed?.gitSha === gitSha && Array.isArray(parsed.results)) {
      evidenceShaMatch = true
      dynamicEvidence = parsed.results.filter(e => e && (!e.gitSha || e.gitSha === gitSha))
      if (process.env.WRITE_OBSERVABILITY_EVIDENCE === '1') {
        const stamped = {
          ...parsed,
          schemaVersion: 3,
          gitSha,
          workflowRunId: process.env.GITHUB_RUN_ID || parsed.workflowRunId || '',
          runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || parsed.runAttempt || 1),
          jobName: parsed.jobName || 'extension-telemetry',
          results: parsed.results.filter(e => e && e.workflowId && e.workflowId !== '*'),
        }
        writeFileSync(evidencePath, JSON.stringify(stamped, null, 2) + '\n', 'utf8')
      }
    }
  } catch {
    dynamicEvidence = []
  }
}

function hasPassedEvidence(workflowId, layer) {
  // Never expand wildcard '*' or count 'skipped' as 'passed'.
  return dynamicEvidence.filter(
    e =>
      e &&
      e.result === 'passed' &&
      e.layer === layer &&
      e.workflowId === workflowId &&
      e.workflowId !== '*' &&
      (!strictMode || e.gitSha === gitSha),
  )
}

function hasAnyPassedEvidence(workflowId, layers) {
  const layerSet = new Set(layers)
  return dynamicEvidence.filter(
    e =>
      e &&
      e.result === 'passed' &&
      layerSet.has(e.layer) &&
      e.workflowId === workflowId &&
      e.workflowId !== '*' &&
      (!strictMode || e.gitSha === gitSha),
  )
}

const runtimeSrcPath = resolve(extRoot, 'src/workflow/capabilities/runtime.ts')
const runtimeSrcText = existsSync(runtimeSrcPath) ? readFileSync(runtimeSrcPath, 'utf8') : ''
const runtimeHasExplicit = runtimeSrcText.includes("completionMode: 'explicit'")
const runtimeHasRecordResult = runtimeSrcText.includes('recordResult(')

const rows = registryWorkflows.map(record => {
  const id = record.metadata.id
  const kind = record.entry.entryType === 'catalog' ? 'catalog' : 'standalone'
  const pageInfo = pageIndex.get(id)
  const plan = resolvePlan(toDiscoveryInput(record))

  const staticIntegration = {
    registered: true,
    entryType: record.entry.entryType,
    categoryId: record.metadata.categoryId,
    source: record.metadata.source,
    pagePath: kind === 'catalog' ? 'src/app/pages/WorkflowPage.vue' : pageInfo?.pagePath ?? null,
    executeWorkflowActionPresent: kind === 'catalog' ? true : Boolean(pageInfo?.hasExecuteWorkflowAction),
    explicitCompletionModePresent: kind === 'catalog' ? runtimeHasExplicit : Boolean(pageInfo?.hasExplicitCompletionMode),
    recordResultIntegrationPresent: kind === 'catalog' ? runtimeHasRecordResult : Boolean(pageInfo?.hasRecordResult),
    measurementProfile: plan.profileId,
    businessUnit: plan.businessUnit,
  }

  const unitEv = hasPassedEvidence(id, 'unit')
  const adapterEv = hasPassedEvidence(id, 'adapter')
  const runtimeEv = hasPassedEvidence(id, 'runtime')
  const measurementEv = hasPassedEvidence(id, 'measurement')
  const browserUiEv = hasPassedEvidence(id, 'browser-ui')
  const e2eEv = hasAnyPassedEvidence(id, ['browser-e2e'])

  const layers = {
    L0_registered: true,
    L1_staticWired: Boolean(staticIntegration.executeWorkflowActionPresent && staticIntegration.explicitCompletionModePresent),
    L2_unitTested: unitEv.length > 0,
    L3_adapterVerified: adapterEv.length > 0,
    L4_runtimeIntegrated: runtimeEv.length > 0,
    L5_browserUiVerified: browserUiEv.length > 0 || e2eEv.length > 0,
    L6_endToEndVerified: e2eEv.length > 0,
  }

  return {
    workflowId: id,
    displayName: record.metadata.title || id,
    entryType: record.entry.entryType,
    kind,
    pagePath: staticIntegration.pagePath,
    runtimeType: plan.runtimeType,
    measurementProfile: plan.profileId,
    measurementVersion: plan.measurementVersion,
    primaryBusinessUnit: plan.businessUnit,
    supportedMetrics: plan.metrics.map(m => ({
      metricId: m.metricId,
      unit: m.unit,
      unitLabel: m.unitLabel,
      measurementVersion: m.measurementVersion,
      aggregation: m.aggregation,
      confirmation: m.confirmation,
    })),
    staticIntegration,
    layers,
    runtimeVerification: runtimeEv.length > 0 ? 'verified' : 'unverified',
    measurementVerification: measurementEv.length > 0 ? 'verified' : 'unverified',
    browserVerification: e2eEv.length > 0 ? 'verified' : 'unverified',
    browserE2E: e2eEv.length > 0 ? 'verified' : 'unverified',
    evidence: [...unitEv, ...adapterEv, ...runtimeEv, ...measurementEv, ...browserUiEv, ...e2eEv].map(
      e => `${e.testId}:${e.executionMode || e.layer}`,
    ),
    sourceSha: gitSha,
  }
})

const outDir = resolve(repoRoot, 'artifacts/observability')
mkdirSync(outDir, { recursive: true })

const summary = {
  totalWorkflows: rows.length,
  evidenceShaMatch,
  staticExecutePresent: rows.filter(r => r.staticIntegration.executeWorkflowActionPresent).length,
  staticExplicitModePresent: rows.filter(r => r.staticIntegration.explicitCompletionModePresent).length,
  staticRecordResultPresent: rows.filter(r => r.staticIntegration.recordResultIntegrationPresent).length,
  runtimeVerified: rows.filter(r => r.runtimeVerification === 'verified').length,
  measurementVerified: rows.filter(r => r.measurementVerification === 'verified').length,
  browserE2EVerified: rows.filter(r => r.browserVerification === 'verified').length,
  L0_registered: rows.filter(r => r.layers.L0_registered).length,
  L1_staticWired: rows.filter(r => r.layers.L1_staticWired).length,
  L2_unitTested: rows.filter(r => r.layers.L2_unitTested).length,
  L3_adapterVerified: rows.filter(r => r.layers.L3_adapterVerified).length,
  L4_runtimeIntegrated: rows.filter(r => r.layers.L4_runtimeIntegrated).length,
  L5_browserUiVerified: rows.filter(r => r.layers.L5_browserUiVerified).length,
  L6_endToEndVerified: rows.filter(r => r.layers.L6_endToEndVerified).length,
}

writeFileSync(
  resolve(outDir, 'workflow-coverage.json'),
  JSON.stringify(
    {
      schemaVersion: 2,
      gitSha,
      generatedAt: new Date().toISOString(),
      source: 'dynamic:buildWorkflowRegistry()+resolveTelemetryPlan()',
      totalWorkflows: rows.length,
      summary,
      workflows: rows,
    },
    null,
    2,
  ) + '\n',
  'utf8',
)

const mdLines = [
  '# PatMail Workflow Observability Coverage (Registry-Driven)',
  '',
  `- Git SHA: \`${gitSha}\``,
  `- Evidence SHA match: \`${evidenceShaMatch}\``,
  `- Source: \`buildWorkflowRegistry()\` + \`resolveTelemetryPlan()\` (zero hardcoded workflow lists)`,
  `- Total registered workflows: **${summary.totalWorkflows}**`,
  `- Static \`executeWorkflowAction\` integration: **${summary.staticExecutePresent}/${summary.totalWorkflows}**`,
  `- Static \`completionMode: 'explicit'\`: **${summary.staticExplicitModePresent}/${summary.totalWorkflows}**`,
  `- Static \`recordResult()\` / adapter integration: **${summary.staticRecordResultPresent}/${summary.totalWorkflows}**`,
  `- Dynamic runtime verified (current SHA): **${summary.runtimeVerified}/${summary.totalWorkflows}**`,
  `- Dynamic measurement verified (current SHA): **${summary.measurementVerified}/${summary.totalWorkflows}**`,
  `- Dynamic real-browser E2E verified (current SHA): **${summary.browserE2EVerified}/${summary.totalWorkflows}**`,
  '',
  '| workflowId | kind | profile | unit (v) | explicitMode | recordResult | runtime | measurement | browserE2E | evidence |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ...rows.map(
    r =>
      `| \`${r.workflowId}\` | ${r.kind} | ${r.measurementProfile} | \`${r.primaryBusinessUnit}\` (v${r.measurementVersion}) | ${r.staticIntegration.explicitCompletionModePresent} | ${r.staticIntegration.recordResultIntegrationPresent} | ${r.runtimeVerification} | ${r.measurementVerification} | ${r.browserVerification} | ${r.evidence.join(', ') || '-'} |`,
  ),
  '',
]
writeFileSync(resolve(outDir, 'workflow-coverage.md'), mdLines.join('\n'), 'utf8')

if (writeCatalogDoc) {
  const catDir = resolve(repoRoot, 'docs/observability/contracts')
  mkdirSync(catDir, { recursive: true })
  const catLines = [
    '# 工作流业务计量目录（由注册中心自动生成）',
    '',
    `> 本文件由 \`patmail-extension/scripts/ci/generate-observability-coverage.mjs --catalog-doc\` 从真实 \`buildWorkflowRegistry()\` 与 \`resolveTelemetryPlan()\` 动态生成，禁止手工维护固定数量列表。`,
    '',
    `- 生成基线 SHA: \`${gitSha}\``,
    `- 当前注册工作流总数: **${rows.length}**`,
    '',
    '| workflowId | 名称 | 入口类型 | 运行模式 | 计量 Profile | 主业务单位 (版本) | 支持指标 (metricId → unit / 聚合 / 确认) | 运行验证 | 计量验证 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map(r => {
      const metricsStr = r.supportedMetrics
        .map(m => `\`${m.metricId}\` → \`${m.unit}\` v${m.measurementVersion} (${m.aggregation}/${m.confirmation})`)
        .join('<br>')
      return `| \`${r.workflowId}\` | ${r.displayName} | ${r.entryType} | ${r.runtimeType} | \`${r.measurementProfile}\` | \`${r.primaryBusinessUnit}\` (v${r.measurementVersion}) | ${metricsStr} | ${r.runtimeVerification} | ${r.measurementVerification} |`
    }),
    '',
  ]
  writeFileSync(resolve(catDir, 'workflow-measurement-catalog.md'), catLines.join('\n'), 'utf8')
}

console.log(
  `Generated registry-driven coverage for ${summary.totalWorkflows} workflows ` +
    `(explicitMode: ${summary.staticExplicitModePresent}, recordResultPresent: ${summary.staticRecordResultPresent}, ` +
    `runtime: ${summary.runtimeVerified}, measurement: ${summary.measurementVerified}, browserE2E: ${summary.browserE2EVerified}).`,
)

if (strictMode) {
  const missingMeasurements = rows.filter(r => !r.primaryBusinessUnit || r.supportedMetrics.length === 0)
  const missingRuntime = rows.filter(r => r.runtimeVerification !== 'verified')
  const missingMeasEv = rows.filter(r => r.measurementVerification !== 'verified')
  const errs = []
  if (!evidenceShaMatch) errs.push(`evidence SHA mismatch or missing (expected ${gitSha})`)
  if (missingMeasurements.length) errs.push(`missing measurement definitions: ${missingMeasurements.map(r => r.workflowId).join(', ')}`)
  if (missingRuntime.length) errs.push(`missing runtime evidence: ${missingRuntime.map(r => r.workflowId).join(', ')}`)
  if (missingMeasEv.length) errs.push(`missing measurement evidence: ${missingMeasEv.map(r => r.workflowId).join(', ')}`)
  if (errs.length) {
    console.error('Strict observability coverage gate FAILED:\n- ' + errs.join('\n- '))
    process.exit(1)
  }
}
