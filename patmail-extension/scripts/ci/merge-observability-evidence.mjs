/**
 * Phase 10.3-R2 R610: Strict cross-job observability evidence merger (`schemaVersion: 3`).
 *
 * Rejects:
 * - Missing or mismatched 40-char gitSha (at root OR per entry)
 * - Missing/mismatched workflowRunId when --workflow-run-id is specified
 * - Wildcard '*' workflowId entries
 * - Empty results arrays
 * - Conflicting 'passed' + 'failed' outcomes for the same (workflowId, scenarioId/testId, layer)
 * - Treating 'skipped' as 'passed'
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const SHA40_RE = /^[0-9a-f]{40}$/i

export function mergeObservabilityEvidence(inputs, options) {
  const { expectedGitSha, expectedWorkflowRunId, requiredWorkflowIds = [], requiredBrowserWorkflowIds = [] } = options
  const errors = []
  if (!SHA40_RE.test(String(expectedGitSha || ''))) {
    errors.push(`invalid expectedGitSha: ${expectedGitSha}`)
  }
  if (!Array.isArray(inputs) || inputs.length === 0) {
    errors.push('no evidence inputs provided')
    return { ok: false, errors, merged: null }
  }

  const allEntries = []
  const byKey = new Map()

  for (const doc of inputs) {
    if (!doc || typeof doc !== 'object') {
      errors.push('invalid evidence document (not an object)')
      continue
    }
    if (doc.gitSha !== expectedGitSha) {
      errors.push(`root gitSha mismatch in job=${doc.jobName || 'unknown'}: expected=${expectedGitSha} got=${doc.gitSha}`)
      continue
    }
    if (expectedWorkflowRunId && String(doc.workflowRunId || '') !== String(expectedWorkflowRunId)) {
      errors.push(
        `workflowRunId mismatch in job=${doc.jobName || 'unknown'}: expected=${expectedWorkflowRunId} got=${doc.workflowRunId}`,
      )
      continue
    }
    if (!Array.isArray(doc.results) || doc.results.length === 0) {
      errors.push(`empty results array in job=${doc.jobName || 'unknown'}`)
      continue
    }
    for (const entry of doc.results) {
      if (!entry || typeof entry !== 'object') {
        errors.push(`invalid entry in job=${doc.jobName || 'unknown'}`)
        continue
      }
      if (entry.workflowId === '*' || !entry.workflowId) {
        errors.push(`forbidden wildcard or empty workflowId in testId=${entry.testId || 'unknown'}`)
        continue
      }
      const entrySha = entry.gitSha || doc.gitSha
      if (entrySha !== expectedGitSha) {
        errors.push(`entry gitSha mismatch for ${entry.workflowId}/${entry.testId}: got=${entrySha}`)
        continue
      }
      if (entry.layer === 'browser-e2e' && entry.executionMode && /mock|unit|adapter/i.test(String(entry.executionMode))) {
        errors.push(`layer spoofing rejected for ${entry.workflowId}/${entry.testId}: mode=${entry.executionMode}`)
        continue
      }
      allEntries.push({ ...entry, gitSha: entrySha, sourceJob: doc.jobName || 'unknown' })
      const key = `${entry.workflowId}::${entry.layer}::${entry.scenarioId || entry.testId}`
      const statuses = byKey.get(key) || new Set()
      statuses.add(entry.result)
      byKey.set(key, statuses)
    }
  }

  for (const [key, statuses] of byKey) {
    if (statuses.has('failed')) {
      errors.push(`conflict or failure recorded for ${key}: statuses=${[...statuses].join(',')}`)
    }
  }

  for (const wfId of requiredWorkflowIds) {
    const hasPassed = allEntries.some(e => e.workflowId === wfId && e.result === 'passed' && e.layer !== 'skipped')
    if (!hasPassed) {
      errors.push(`missing passed evidence for required workflow: ${wfId}`)
    }
  }
  for (const wfId of requiredBrowserWorkflowIds) {
    const hasE2e = allEntries.some(e => e.workflowId === wfId && e.result === 'passed' && e.layer === 'browser-e2e')
    if (!hasE2e) {
      errors.push(`missing browser-e2e evidence for workflow: ${wfId}`)
    }
  }

  const merged = {
    schemaVersion: 3,
    gitSha: expectedGitSha,
    workflowRunId: expectedWorkflowRunId || '',
    generatedAt: new Date().toISOString(),
    entryCount: allEntries.length,
    results: allEntries,
  }
  return { ok: errors.length === 0, errors, merged }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const expectedGitSha = args[args.indexOf('--sha') + 1] || process.env.GITHUB_SHA || ''
  const expectedWorkflowRunId = args.includes('--run-id') ? args[args.indexOf('--run-id') + 1] : process.env.GITHUB_RUN_ID
  const outIdx = args.indexOf('--out')
  const outPath = outIdx >= 0 ? args[outIdx + 1] : resolve(process.cwd(), '../artifacts/observability/merged-evidence.json')
  const fileArgs = args.filter((a, idx) => a.endsWith('.json') && idx !== outIdx + 1)
  const docs = fileArgs.filter(f => existsSync(f)).map(f => JSON.parse(readFileSync(f, 'utf8')))
  const res = mergeObservabilityEvidence(docs, { expectedGitSha, expectedWorkflowRunId })
  if (res.merged) {
    mkdirSync(resolve(outPath, '..'), { recursive: true })
    writeFileSync(outPath, JSON.stringify(res.merged, null, 2) + '\n', 'utf8')
  }
  if (!res.ok) {
    console.error('Observability evidence merge gate FAILED:\n- ' + res.errors.join('\n- '))
    process.exit(1)
  }
  console.log(`Merged ${res.merged.entryCount} verified evidence entries for ${expectedGitSha.slice(0, 8)}`)
}
