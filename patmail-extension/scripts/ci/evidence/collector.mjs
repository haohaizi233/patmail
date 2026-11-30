/**
 * Evidence Collector（P0-01 + P1-05 Phase 2.1）。
 *
 * 从下载后的报告根目录收集证据文件，要求「独立命名空间」布局：
 *
 *   test-results/reports/
 *   ├── report-static/steps/*.json        ← 每个 Job 的 artifact 下载进以 artifact 名
 *   ├── report-python/steps/*.json          命名的独立目录（merge-multiple: false）
 *   └── ...
 *
 * 职责：
 *   - 递归发现全部证据记录（steps/*.json 与顶层检查 JSON）；
 *   - 平铺与嵌套双布局兼容读取（本地执行无命名空间目录）；
 *   - 拒绝同名报告被静默覆盖：同一 checkId 的证据若出现在多个命名空间，
 *     只允许其中一个是 pass，否则判定「未经授权的重复成功证据」并阻断；
 *   - 损坏 JSON 记录为阻断性异常，绝不静默跳过。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateEvidence, validateEvidenceCollection } from './validator.mjs'

const readJsonSafe = path => {
  try {
    return { value: JSON.parse(readFileSync(path, 'utf8')) }
  } catch (error) {
    return { error: error.message }
  }
}

/**
 * vitest 夹具工作区前缀（各测试用 mkdtempSync 在 test-results/ 下创建的临时仓库根）。
 * 测试进程被信号终止时 afterEach 清理不会执行，残留目录会带旧身份的夹具证据留在
 * 报告根里；收集器跳过它们 —— 跳过方向安全：只会让对应检查变成 NOT RUN（fail-closed），
 * 绝不会把残留夹具当作通过依据。
 */
const TEST_WORKSPACE_DIR = /^(evidence|cov-gate|ruff-ratchet|lint-gate)-/

/**
 * 判断一个 JSON 对象是否是证据记录（由 writer 产出）。
 */
export const isEvidenceRecord = value =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  typeof value.schemaVersion === 'number' &&
  typeof value.checkId === 'string' &&
  !!value.identity &&
  !!value.execution

/**
 * 递归收集目录下的全部证据记录。
 * @param {string} reportsRoot 下载后的报告根（含命名空间子目录，或平铺布局）
 * @returns {{ entries: Array<{record:object, sourcePath:string, namespace:string}>, corrupted: string[] }}
 */
export function collectEvidence(reportsRoot) {
  const entries = []
  const corrupted = []
  if (!existsSync(reportsRoot)) return { entries, corrupted }
  const walk = (dir, namespace) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '__pycache__' || entry.name === 'coverage' || entry.name === '.git') continue
        if (TEST_WORKSPACE_DIR.test(entry.name)) continue
        walk(abs, namespace)
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        // 只把「steps 步骤报告」与「顶层检查 JSON」视为证据；coverage-summary 等数据文件不是证据。
        const isStep = /(^|[/\\])steps[/\\]/.test(abs.slice(reportsRoot.length))
        const isCheckJson =
          !isStep &&
          /^(ci-check|secret-scan|license-report|manifest-report|dist-report|repro-report|unittest-structured)\.json$/.test(
            entry.name,
          )
        if (!isStep && !isCheckJson) continue
        const parsed = readJsonSafe(abs)
        if (parsed.error) {
          corrupted.push(`${abs}（JSON 解析失败：${parsed.error}）`)
          continue
        }
        if (isEvidenceRecord(parsed.value)) {
          entries.push({ record: parsed.value, sourcePath: abs, namespace })
        } else if (isStep) {
          // steps 目录下出现非证据结构的 JSON：旧格式或损坏，一律视为不可信。
          corrupted.push(`${abs}（不是合法证据记录：缺少 schemaVersion/identity/execution）`)
        }
      }
    }
  }
  // 布局判定：reportsRoot 下若有命名空间子目录，逐个作为命名空间遍历；否则整体作为单一命名空间。
  const hasNamespaces = readdirSync(reportsRoot, { withFileTypes: true }).some(
    e => e.isDirectory() && e.name.startsWith('report-'),
  )
  if (hasNamespaces) {
    for (const entry of readdirSync(reportsRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('report-')) walk(join(reportsRoot, entry.name), entry.name)
    }
    // 布局冲突：命名空间布局下根层不得再有平铺证据（flat/nested 混入即视为来源不明，阻断而非静默取舍）。
    const straySteps = join(reportsRoot, 'steps')
    if (existsSync(straySteps)) {
      corrupted.push(`${straySteps}（布局冲突：命名空间布局下混入根层平铺 steps，来源不明）`)
    }
    const strayTop = readdirSync(reportsRoot, { withFileTypes: true }).filter(
      e => e.isFile() && e.name.endsWith('.json') && isEvidenceRecordName(e.name),
    )
    for (const item of strayTop)
      corrupted.push(`${join(reportsRoot, item.name)}（布局冲突：命名空间布局下混入根层检查 JSON，来源不明）`)
  } else {
    walk(reportsRoot, 'flat')
  }
  return { entries, corrupted }
}

const EVIDENCE_TOP_JSON =
  /^(ci-check|secret-scan|license-report|manifest-report|dist-report|repro-report|unittest-structured)\.json$/
const isEvidenceRecordName = name => EVIDENCE_TOP_JSON.test(name)

/**
 * 汇总校验：身份矛盾 + 重复成功证据 + 损坏文件。
 * @param {{ entries: Array, corrupted: string[] }} collection collectEvidence 输出
 * @param {object} expected validateEvidence 的期望身份（repository/commitSha/runId/…；可选）
 */
export function validateCollectedEvidence(collection, expected = {}) {
  const violations = []
  for (const item of collection.corrupted) violations.push(`证据损坏或格式不明：${item}`)
  const collectionResult = validateEvidenceCollection(collection.entries)
  violations.push(...collectionResult.violations)
  // 可选：对每条证据执行完整身份校验（repository/commitSha/runId/attempt/jobInstanceId）。
  if (expected.commitSha || expected.repository) {
    for (const { record, sourcePath } of collection.entries) {
      const result = validateEvidence(record, {
        ...expected,
        checkId: record.checkId,
        jobInstanceIds: expected.jobInstanceIds,
      })
      for (const v of result.violations) violations.push(`[${sourcePath}] ${v}`)
    }
  }
  return { ok: violations.length === 0, violations }
}
