/**
 * Registry-driven observability workflow coverage report generator (R209).
 *
 * - Reads the real `buildWorkflowRegistry()` dynamically via Vite SSR loader (ZERO hardcoded workflow lists).
 * - Scans `src/app/pages/*.vue` dynamically to correlate workflowId -> pagePath and static integration markers.
 * - Combines static integration facts with executed dynamic test evidence from
 *   `artifacts/observability/observability-test-results.json` ONLY when `gitSha` matches HEAD.
 * - Strictly separates staticIntegration, runtimeVerification, measurementVerification, and browserE2E.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { resolve } from 'node:path'
import { createServer } from 'vite'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const gitSha = execSync('git rev-parse --short HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()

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
      hasRecordResult: src.includes('recordResult('),
    })
  }
}

// 2. Load the real workflow registry dynamically via Vite SSR module loader (never hardcode workflow lists).
const server = await createServer({
  root: extRoot,
  logLevel: 'silent',
  server: { middlewareMode: true },
  appType: 'custom',
})
let registryWorkflows = []
try {
  const mod = await server.ssrLoadModule('/src/workflow/registry/registry.ts')
  const registry = mod.buildWorkflowRegistry()
  registryWorkflows = registry.workflows
} finally {
  await server.close()
}

// 3. Load optional dynamic test evidence strictly matching current gitSha.
const evidencePath = resolve(repoRoot, 'artifacts/observability/observability-test-results.json')
let dynamicEvidence = []
if (existsSync(evidencePath)) {
  try {
    const parsed = JSON.parse(readFileSync(evidencePath, 'utf8'))
    if (parsed?.gitSha === gitSha && Array.isArray(parsed.results)) {
      dynamicEvidence = parsed.results
    }
  } catch {
    dynamicEvidence = []
  }
}

function hasPassedEvidence(workflowId, layer) {
  // R311: Never expand shared wildcard '*' evidence into per-workflow verified claims.
  return dynamicEvidence.filter(e => e && e.result === 'passed' && e.layer === layer && e.workflowId === workflowId)
}

const rows = registryWorkflows.map(record => {
  const id = record.metadata.id
  const kind = record.entry.entryType === 'catalog' ? 'catalog' : 'standalone'
  const pageInfo = pageIndex.get(id)
  const runtimeSrcPath = resolve(extRoot, 'src/workflow/capabilities/runtime.ts')
  const runtimeSrcText = existsSync(runtimeSrcPath) ? readFileSync(runtimeSrcPath, 'utf8') : ''
  const runtimeHasExplicit = runtimeSrcText.includes("completionMode: 'explicit'")
  const runtimeHasRecordResult = runtimeSrcText.includes('recordResult(')

  const staticIntegration = {
    registered: true,
    entryType: record.entry.entryType,
    categoryId: record.metadata.categoryId,
    source: record.metadata.source,
    pagePath: kind === 'catalog' ? 'src/app/pages/WorkflowPage.vue' : pageInfo?.pagePath ?? null,
    executeWorkflowActionPresent: kind === 'catalog' ? true : Boolean(pageInfo?.hasExecuteWorkflowAction),
    explicitCompletionModePresent: kind === 'catalog' ? runtimeHasExplicit : Boolean(pageInfo?.hasExplicitCompletionMode),
    recordResultIntegrationPresent: kind === 'catalog' ? runtimeHasRecordResult : Boolean(pageInfo?.hasRecordResult),
    measurementProfile: record.metadata.measurement?.profileId ?? 'generic',
    businessUnit: record.metadata.measurement?.businessUnit ?? 'workflow_run',
  }

  const runtimeEv = hasPassedEvidence(id, 'runtime')
  const measurementEv = hasPassedEvidence(id, 'measurement')
  const e2eEv = hasPassedEvidence(id, 'browser-e2e')

  return {
    workflowId: id,
    kind,
    staticIntegration,
    runtimeVerification: runtimeEv.length > 0 ? 'verified' : 'unverified',
    measurementVerification: measurementEv.length > 0 ? 'verified' : 'unverified',
    browserE2E: e2eEv.length > 0 ? 'verified' : 'unverified',
    evidence: [...runtimeEv, ...measurementEv, ...e2eEv].map(e => `${e.testId}:${e.executionMode}`),
  }
})

const outDir = resolve(repoRoot, 'artifacts/observability')
mkdirSync(outDir, { recursive: true })

const summary = {
  totalWorkflows: rows.length,
  staticExecutePresent: rows.filter(r => r.staticIntegration.executeWorkflowActionPresent).length,
  staticExplicitModePresent: rows.filter(r => r.staticIntegration.explicitCompletionModePresent).length,
  staticRecordResultPresent: rows.filter(r => r.staticIntegration.recordResultIntegrationPresent).length,
  runtimeVerified: rows.filter(r => r.runtimeVerification === 'verified').length,
  measurementVerified: rows.filter(r => r.measurementVerification === 'verified').length,
  browserE2EVerified: rows.filter(r => r.browserE2E === 'verified').length,
}

writeFileSync(
  resolve(outDir, 'workflow-coverage.json'),
  JSON.stringify(
    {
      gitSha,
      generatedAt: new Date().toISOString(),
      source: 'dynamic:buildWorkflowRegistry()',
      totalWorkflows: rows.length,
      summary,
      workflows: rows,
    },
    null,
    2
  ) + '\n',
  'utf8'
)

const mdLines = [
  '# PatMail Workflow Observability Coverage (Registry-Driven)',
  '',
  `- Git SHA: \`${gitSha}\``,
  `- Source: \`buildWorkflowRegistry()\` (no hardcoded workflow lists)`,
  `- Total registered workflows: **${summary.totalWorkflows}**`,
  `- Static \`executeWorkflowAction\` integration: **${summary.staticExecutePresent}/${summary.totalWorkflows}**`,
  `- Static \`completionMode: 'explicit'\`: **${summary.staticExplicitModePresent}/${summary.totalWorkflows}**`,
  `- Static \`recordResult()\` integration present: **${summary.staticRecordResultPresent}/${summary.totalWorkflows}**`,
  `- Dynamic runtime verified (current SHA): **${summary.runtimeVerified}/${summary.totalWorkflows}**`,
  `- Dynamic measurement verified (current SHA): **${summary.measurementVerified}/${summary.totalWorkflows}**`,
  `- Dynamic real-browser E2E verified (current SHA): **${summary.browserE2EVerified}/${summary.totalWorkflows}**`,
  '',
  '| workflowId | kind | profile | explicitMode | recordResultPresent | runtime | measurement | browserE2E | evidence |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ...rows.map(
    r =>
      `| \`${r.workflowId}\` | ${r.kind} | ${r.staticIntegration.measurementProfile} | ${r.staticIntegration.explicitCompletionModePresent} | ${r.staticIntegration.recordResultIntegrationPresent} | ${r.runtimeVerification} | ${r.measurementVerification} | ${r.browserE2E} | ${r.evidence.join(', ') || '-'} |`
  ),
  '',
]
writeFileSync(resolve(outDir, 'workflow-coverage.md'), mdLines.join('\n'), 'utf8')
console.log(
  `Generated registry-driven coverage for ${summary.totalWorkflows} workflows ` +
    `(explicitMode: ${summary.staticExplicitModePresent}, recordResultPresent: ${summary.staticRecordResultPresent}, browserE2E: ${summary.browserE2EVerified}).`
)
