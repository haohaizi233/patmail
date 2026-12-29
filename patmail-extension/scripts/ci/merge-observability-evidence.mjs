/**
 * Phase 10.3-R3 R705: Strict cross-job observability evidence merger (`schemaVersion: 3`).
 *
 * Enforces:
 * - Complete 40-char gitSha on root AND every individual entry (NO fallback `entry.gitSha || doc.gitSha`)
 * - Non-empty matching workflowRunId when --run-id / expectedWorkflowRunId is specified
 * - Optional jobName allowlist (--allowed-jobs)
 * - No wildcard '*' or empty workflowId entries
 * - No empty documents or empty results arrays
 * - Rejects skipped-only inputs, all-skipped results, and missing required workflows/browser workflows
 * - Rejects conflicting passed+failed within the same attempt (higher valid runAttempt records history cleanly)
 * - Rejects layer spoofing (e.g. browser-e2e with unit/mock/adapter executionMode)
 * - CLI supports --required-workflows-from-catalog <measurement-catalog.json> to avoid duplicating workflow lists
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const SHA40_RE = /^[0-9a-f]{40}$/i
const DIGEST16_RE = /^[0-9a-f]{16}$/i

function canonicalTargetDigest(tuples) {
  const ordered = [...tuples]
    .map(t => ({
      installationId: t.inst,
      organizationId: t.org,
      runId: t.rid,
      workflowId: t.wf,
    }))
    .sort(
      (a, b) =>
        a.organizationId.localeCompare(b.organizationId) ||
        a.installationId.localeCompare(b.installationId) ||
        a.workflowId.localeCompare(b.workflowId) ||
        a.runId.localeCompare(b.runId),
    )
  return createHash('sha256').update(JSON.stringify(ordered), 'utf8').digest('hex').slice(0, 16)
}
const DEFAULT_ALLOWED_JOBS = Object.freeze([
  'extension-telemetry',
  'chromium-observability-e2e',
  'telemetry-server',
  'telemetry-server-postgres',
  'observability-web',
  'observability-docker-smoke',
  'contract-compatibility',
])

const DEFAULT_ALLOWED_SERVER_JOBS = Object.freeze([
  'chromium-observability-e2e',
  'telemetry-server',
  'telemetry-server-postgres',
])

export function mergeObservabilityEvidence(inputs, options = {}) {
  const {
    expectedGitSha,
    expectedWorkflowRunId,
    requiredWorkflowIds = [],
    requiredBrowserWorkflowIds = [],
    requiredScenarioIds = [],
    requiredLayersByWorkflow = {},
    scenarioContracts = null,
    independentServerDocs = null,
    requireIndependentServerEvidence = false,
    allowedJobs = null,
    allowedServerJobs = null,
    requireEntries = true,
  } = options
  const errors = []
  const allowJobSet = Array.isArray(allowedJobs) && allowedJobs.length > 0 ? new Set(allowedJobs) : null
  const allowServerJobSet =
    Array.isArray(allowedServerJobs) && allowedServerJobs.length > 0
      ? new Set(allowedServerJobs)
      : allowJobSet
        ? new Set(DEFAULT_ALLOWED_SERVER_JOBS.filter(j => allowJobSet.has(j)))
        : new Set(DEFAULT_ALLOWED_SERVER_JOBS)

  if (!SHA40_RE.test(String(expectedGitSha || ''))) {
    errors.push(`invalid expectedGitSha: ${expectedGitSha}`)
  }
  if (!Array.isArray(inputs) || inputs.length === 0) {
    errors.push('no evidence inputs provided')
    return { ok: false, errors, merged: null }
  }

  const allEntries = []
  const attemptHistory = []
  const byKeyAttempt = new Map()
  const sources = []

  for (const doc of inputs) {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      errors.push('invalid evidence document (not an object)')
      continue
    }
    const jobName = String(doc.jobName || '').trim()
    if (!jobName) {
      errors.push('missing jobName in evidence document')
      continue
    }
    if (allowJobSet && !allowJobSet.has(jobName)) {
      errors.push(`disallowed source jobName: ${jobName}`)
      continue
    }
    if (!SHA40_RE.test(String(doc.gitSha || '')) || doc.gitSha !== expectedGitSha) {
      errors.push(`root gitSha mismatch in job=${jobName}: expected=${expectedGitSha} got=${doc.gitSha}`)
      continue
    }
    const docRunId = String(doc.workflowRunId ?? '').trim()
    if (expectedWorkflowRunId && docRunId !== String(expectedWorkflowRunId)) {
      errors.push(
        `workflowRunId mismatch in job=${jobName}: expected=${expectedWorkflowRunId} got=${doc.workflowRunId}`,
      )
      continue
    }
    if (!Array.isArray(doc.results) || doc.results.length === 0) {
      errors.push(`empty results array in job=${jobName}`)
      continue
    }
    const docAttempt =
      Number.isInteger(Number(doc.runAttempt)) && Number(doc.runAttempt) >= 1 ? Number(doc.runAttempt) : 1
    sources.push({
      jobName,
      workflowRunId: docRunId,
      runAttempt: docAttempt,
      gitSha: doc.gitSha,
      schemaVersion: doc.schemaVersion ?? null,
      resultCount: doc.results.length,
    })

    for (const entry of doc.results) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push(`invalid entry in job=${jobName}`)
        continue
      }
      if (!entry.workflowId || entry.workflowId === '*') {
        errors.push(`forbidden wildcard or empty workflowId in testId=${entry.testId || 'unknown'}`)
        continue
      }
      // R705.2: NEVER fall back to doc.gitSha when entry.gitSha is absent!
      if (!entry.gitSha || !SHA40_RE.test(String(entry.gitSha))) {
        errors.push(`missing or invalid per-entry gitSha for ${entry.workflowId}/${entry.testId || 'unknown'}`)
        continue
      }
      if (entry.gitSha !== expectedGitSha) {
        errors.push(`entry gitSha mismatch for ${entry.workflowId}/${entry.testId || 'unknown'}: got=${entry.gitSha}`)
        continue
      }
      if (!entry.layer || typeof entry.layer !== 'string') {
        errors.push(`missing layer for ${entry.workflowId}/${entry.testId || 'unknown'}`)
        continue
      }
      if (!['passed', 'failed', 'skipped'].includes(String(entry.result || ''))) {
        errors.push(`invalid result '${entry.result}' for ${entry.workflowId}/${entry.testId || 'unknown'}`)
        continue
      }
      if (
        entry.layer === 'browser-e2e' &&
        entry.executionMode &&
        /mock|unit|adapter/i.test(String(entry.executionMode))
      ) {
        errors.push(
          `layer spoofing rejected for ${entry.workflowId}/${entry.testId || 'unknown'}: mode=${entry.executionMode}`,
        )
        continue
      }
      if (
        entry.assertionCount !== undefined &&
        (!Number.isFinite(Number(entry.assertionCount)) || Number(entry.assertionCount) <= 0)
      ) {
        errors.push(
          `invalid assertionCount (${entry.assertionCount}) for ${entry.workflowId}/${entry.testId || 'unknown'}`,
        )
        continue
      }
      if (
        entry.expectedCounts &&
        typeof entry.expectedCounts === 'object' &&
        entry.actualCounts &&
        typeof entry.actualCounts === 'object'
      ) {
        const expKeys = new Set([...Object.keys(entry.expectedCounts), ...Object.keys(entry.actualCounts)])
        let mismatch = false
        for (const k of expKeys) {
          if (entry.expectedCounts[k] !== entry.actualCounts[k]) {
            errors.push(
              `count mismatch for ${entry.workflowId}/${entry.testId || 'unknown'} key=${k}: expected=${entry.expectedCounts[k]} actual=${entry.actualCounts[k]}`,
            )
            mismatch = true
          }
        }
        if (mismatch) continue
      }

      const entryAttempt =
        Number.isInteger(Number(entry.runAttempt)) && Number(entry.runAttempt) >= 1
          ? Number(entry.runAttempt)
          : docAttempt
      const enriched = {
        ...entry,
        gitSha: entry.gitSha,
        sourceJob: jobName,
        workflowRunId: docRunId,
        runAttempt: entryAttempt,
      }
      allEntries.push(enriched)

      const key = `${entry.workflowId}::${entry.layer}::${entry.scenarioId || entry.testId}`
      let byAttempt = byKeyAttempt.get(key)
      if (!byAttempt) {
        byAttempt = new Map()
        byKeyAttempt.set(key, byAttempt)
      }
      const list = byAttempt.get(entryAttempt) || []
      list.push(enriched)
      byAttempt.set(entryAttempt, list)
    }
  }

  // Evaluate authoritative outcome per scenario key (latest attempt if rerun exists, preserving earlier history).
  const authoritativeEntries = []
  for (const [key, byAttempt] of byKeyAttempt) {
    const attempts = [...byAttempt.keys()].sort((a, b) => a - b)
    const latestAttempt = attempts[attempts.length - 1]
    if (attempts.length > 1) {
      for (const att of attempts.slice(0, -1)) {
        for (const old of byAttempt.get(att)) {
          attemptHistory.push({ key, runAttempt: att, result: old.result, sourceJob: old.sourceJob })
        }
      }
    }
    const latestList = byAttempt.get(latestAttempt)
    const statuses = new Set(latestList.map(e => e.result))
    if (statuses.has('failed')) {
      errors.push(
        `conflict or failure recorded for ${key} (attempt=${latestAttempt}): statuses=${[...statuses].join(',')}`,
      )
    }
    authoritativeEntries.push(...latestList)
  }

  const passedCount = authoritativeEntries.filter(e => e.result === 'passed').length
  const skippedCount = authoritativeEntries.filter(e => e.result === 'skipped').length
  const failedCount = authoritativeEntries.filter(e => e.result === 'failed').length

  if (requireEntries && authoritativeEntries.length === 0) {
    errors.push('no valid evidence entries remained after validation')
  }
  if (requireEntries && passedCount === 0) {
    errors.push(`no passed evidence entries found (passed=0, skipped=${skippedCount}, failed=${failedCount})`)
  }
  if (requireEntries && authoritativeEntries.length > 0 && skippedCount === authoritativeEntries.length) {
    errors.push('all evidence entries are skipped')
  }

  for (const wfId of requiredWorkflowIds) {
    const hasPassed = authoritativeEntries.some(
      e => e.workflowId === wfId && e.result === 'passed' && e.layer !== 'skipped',
    )
    if (!hasPassed) {
      errors.push(`missing passed evidence for required workflow: ${wfId}`)
    }
  }
  for (const wfId of requiredBrowserWorkflowIds) {
    const hasE2e = authoritativeEntries.some(
      e => e.workflowId === wfId && e.result === 'passed' && e.layer === 'browser-e2e',
    )
    if (!hasE2e) {
      errors.push(`missing browser-e2e evidence for workflow: ${wfId}`)
    }
  }
  for (const scId of requiredScenarioIds) {
    const hasScenario = authoritativeEntries.some(
      e => (e.scenarioId === scId || e.testId === scId) && e.result === 'passed',
    )
    if (!hasScenario) {
      errors.push(`missing passed evidence for required scenario: ${scId}`)
    }
  }
  for (const [wfId, layers] of Object.entries(requiredLayersByWorkflow || {})) {
    for (const layer of layers || []) {
      const hasLayer = authoritativeEntries.some(
        e => e.workflowId === wfId && e.result === 'passed' && e.layer === layer,
      )
      if (!hasLayer) {
        errors.push(`missing passed '${layer}' evidence for workflow: ${wfId}`)
      }
    }
  }
  // E06: Validate independent server observation documents strictly (prevents self-reported / untrusted spoofing).
  const validatedIndependentObs = []
  const mustCheckIndependent = Boolean(requireIndependentServerEvidence) || Array.isArray(independentServerDocs)
  if (
    requireIndependentServerEvidence &&
    (!Array.isArray(independentServerDocs) || independentServerDocs.length === 0)
  ) {
    errors.push('independent server evidence required but no independentServerDocs provided')
  }
  if (Array.isArray(independentServerDocs)) {
    for (const sdoc of independentServerDocs) {
      if (!sdoc || typeof sdoc !== 'object' || Array.isArray(sdoc)) {
        errors.push('invalid independent server evidence document (not an object)')
        continue
      }
      if (sdoc.evidenceKind !== 'independent-server-observation') {
        errors.push(
          `invalid evidenceKind in independent server doc: expected=independent-server-observation got=${String(sdoc.evidenceKind)}`,
        )
        continue
      }
      const sJob = String(sdoc.jobName || '').trim()
      if (!sJob) {
        errors.push('missing jobName in independent server evidence doc')
        continue
      }
      if (allowServerJobSet && !allowServerJobSet.has(sJob)) {
        errors.push(`disallowed jobName in independent server evidence doc: ${sJob}`)
        continue
      }
      if (!SHA40_RE.test(String(sdoc.gitSha || '')) || sdoc.gitSha !== expectedGitSha) {
        errors.push(
          `gitSha mismatch in independent server doc job=${sJob}: expected=${expectedGitSha} got=${String(sdoc.gitSha)}`,
        )
        continue
      }
      const sRunId = String(sdoc.workflowRunId ?? '').trim()
      if (expectedWorkflowRunId && sRunId !== String(expectedWorkflowRunId)) {
        errors.push(
          `workflowRunId mismatch in independent server doc job=${sJob}: expected=${expectedWorkflowRunId} got=${String(sdoc.workflowRunId)}`,
        )
        continue
      }
      const sDocAttemptRaw = Number(sdoc.runAttempt)
      if (!Number.isInteger(sDocAttemptRaw) || sDocAttemptRaw < 1) {
        errors.push(
          `invalid or missing runAttempt in independent server doc job=${sJob}: got=${String(sdoc.runAttempt)}`,
        )
        continue
      }
      const sDocAttempt = sDocAttemptRaw
      if (!Array.isArray(sdoc.observations) || sdoc.observations.length === 0) {
        errors.push(`empty observations array in independent server doc job=${sJob}`)
        continue
      }
      for (const obs of sdoc.observations) {
        if (!obs || typeof obs !== 'object' || Array.isArray(obs)) {
          errors.push(`invalid observation entry in independent server doc job=${sJob}`)
          continue
        }
        if (obs.runAttempt !== undefined) {
          const obsAttemptRaw = Number(obs.runAttempt)
          if (!Number.isInteger(obsAttemptRaw) || obsAttemptRaw < 1 || obsAttemptRaw !== sDocAttempt) {
            errors.push(
              `runAttempt mismatch in independent server doc job=${sJob}: doc=${sDocAttempt} obs=${String(obs.runAttempt)}`,
            )
            continue
          }
        }
        validatedIndependentObs.push({
          ...obs,
          sourceJob: sJob,
          workflowRunId: sRunId,
          runAttempt: sDocAttempt,
        })
      }
    }
  }

  // B03 + A02: Strictly validate scenario contracts themselves and enforce complete evidence fields.
  if (scenarioContracts !== null && scenarioContracts !== undefined) {
    if (!scenarioContracts || typeof scenarioContracts !== 'object' || !Array.isArray(scenarioContracts.scenarios)) {
      errors.push('invalid scenarioContracts document: missing scenarios array')
    } else {
      const seenContractIds = new Set()
      const validLayers = new Set(['browser-e2e', 'server-integration', 'unit', 'integration', 'architecture'])
      for (const contract of scenarioContracts.scenarios) {
        if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
          errors.push('invalid scenario contract entry (not an object)')
          continue
        }
        const cid = String(contract.scenarioId || '').trim()
        if (!cid) {
          errors.push('invalid scenario contract: missing scenarioId')
          continue
        }
        if (seenContractIds.has(cid)) {
          errors.push(`duplicate scenarioId in scenarioContracts: ${cid}`)
          continue
        }
        seenContractIds.add(cid)
        if (contract.requiredLayer && !validLayers.has(String(contract.requiredLayer))) {
          errors.push(`invalid requiredLayer '${contract.requiredLayer}' in scenario contract ${cid}`)
          continue
        }
        if (
          contract.minAssertionCount !== undefined &&
          (typeof contract.minAssertionCount !== 'number' ||
            !Number.isSafeInteger(contract.minAssertionCount) ||
            contract.minAssertionCount < 1)
        ) {
          errors.push(`invalid minAssertionCount (${contract.minAssertionCount}) in scenario contract ${cid}`)
          continue
        }
        if (
          contract.allowedBackends !== undefined &&
          (!Array.isArray(contract.allowedBackends) || contract.allowedBackends.length === 0)
        ) {
          errors.push(`invalid allowedBackends in scenario contract ${cid}`)
          continue
        }

        const matching = authoritativeEntries.filter(
          e => (e.scenarioId === cid || e.testId === cid) && e.result === 'passed',
        )
        if (matching.length === 0) {
          errors.push(`scenario contract unmet (missing passed entry): ${cid}`)
          continue
        }
        const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)
        const isValidCountMap = (obj, requiredKeys) => {
          if (!isPlainObject(obj)) return false
          const keys = Object.keys(obj)
          if (keys.length === 0) return false
          for (const k of keys) {
            const val = obj[k]
            if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) return false
          }
          if (Array.isArray(requiredKeys)) {
            for (const rk of requiredKeys) {
              if (!Object.prototype.hasOwnProperty.call(obj, rk)) return false
            }
          }
          return true
        }
        const minAssert =
          typeof contract.minAssertionCount === 'number' && Number.isSafeInteger(contract.minAssertionCount)
            ? contract.minAssertionCount
            : 1
        const needsRunId = contract.requiresRunId !== undefined ? Boolean(contract.requiresRunId) : true
        const needsExpectedCounts =
          contract.requiresExpectedCounts !== undefined ? Boolean(contract.requiresExpectedCounts) : true
        const needsActualCounts =
          contract.requiresActualCounts !== undefined ? Boolean(contract.requiresActualCounts) : true
        const needsServerVerification =
          contract.requiresServerVerification !== undefined
            ? Boolean(contract.requiresServerVerification)
            : contract.requiredLayer === 'browser-e2e'

        const violationReasons = []
        const satisfied = matching.some(e => {
          if (contract.workflowId && e.workflowId !== contract.workflowId) {
            violationReasons.push(`workflowId=${e.workflowId}!=expected:${contract.workflowId}`)
            return false
          }
          if (contract.requiredLayer && e.layer !== contract.requiredLayer) {
            violationReasons.push(`layer=${e.layer}!=expected:${contract.requiredLayer}`)
            return false
          }
          if (contract.metricId) {
            const hasMetric =
              e.metricId === contract.metricId ||
              (Array.isArray(e.metricIds) && e.metricIds.includes(contract.metricId))
            if (!hasMetric) {
              violationReasons.push(`missing metricId=${contract.metricId}`)
              return false
            }
          }
          if (Array.isArray(contract.allowedBackends) && contract.allowedBackends.length > 0) {
            if (!contract.allowedBackends.includes(e.backend)) {
              violationReasons.push(`backend=${e.backend} not in [${contract.allowedBackends.join('|')}]`)
              return false
            }
          }
          if (needsRunId) {
            const rid = typeof e.runId === 'string' ? e.runId.trim() : ''
            if (!rid) {
              violationReasons.push('missing or empty runId')
              return false
            }
            if (
              (expectedWorkflowRunId && rid === String(expectedWorkflowRunId)) ||
              (e.workflowRunId && rid === String(e.workflowRunId))
            ) {
              violationReasons.push(`runId impersonates GitHub workflowRunId (${rid})`)
              return false
            }
            if (rid.startsWith('local-')) {
              violationReasons.push(`placeholder runId rejected (${rid})`)
              return false
            }
            if (needsServerVerification && (!Array.isArray(e.serverRuns) || e.serverRuns.length === 0)) {
              violationReasons.push('missing serverRuns verification evidence')
              return false
            }
            if (Array.isArray(e.serverRuns) && !e.serverRuns.includes(rid)) {
              violationReasons.push(`runId=${rid} not found in serverRuns`)
              return false
            }
          }
          if (
            typeof e.assertionCount !== 'number' ||
            !Number.isSafeInteger(e.assertionCount) ||
            e.assertionCount < minAssert
          ) {
            violationReasons.push(`invalid or missing assertionCount=${String(e.assertionCount)} (min=${minAssert})`)
            return false
          }
          if (needsExpectedCounts && !isValidCountMap(e.expectedCounts, contract.requiredCountKeys)) {
            violationReasons.push('missing or invalid expectedCounts')
            return false
          }
          if (needsActualCounts && !isValidCountMap(e.actualCounts, contract.requiredCountKeys)) {
            violationReasons.push('missing or invalid actualCounts')
            return false
          }
          if (needsExpectedCounts && needsActualCounts) {
            const allKeys = new Set([...Object.keys(e.expectedCounts), ...Object.keys(e.actualCounts)])
            for (const k of allKeys) {
              if (e.expectedCounts[k] !== e.actualCounts[k]) {
                violationReasons.push(
                  `count mismatch key=${k}: expected=${e.expectedCounts[k]} actual=${e.actualCounts[k]}`,
                )
                return false
              }
            }
          }
          if (
            needsActualCounts &&
            needsServerVerification &&
            !isValidCountMap(e.serverProjection, contract.requiredCountKeys)
          ) {
            violationReasons.push('missing or invalid serverProjection verification evidence')
            return false
          }
          if (needsActualCounts && isPlainObject(e.serverProjection)) {
            for (const k of Object.keys(e.actualCounts)) {
              if (
                !Object.prototype.hasOwnProperty.call(e.serverProjection, k) ||
                e.actualCounts[k] !== e.serverProjection[k]
              ) {
                violationReasons.push(
                  `serverProjection mismatch key=${k}: actual=${e.actualCounts[k]} server=${e.serverProjection[k]}`,
                )
                return false
              }
            }
          }
          // E06 + F2: Cross-check browser claims against strictly validated independent server DB observations.
          if (needsServerVerification && mustCheckIndependent) {
            if (!Array.isArray(independentServerDocs) || independentServerDocs.length === 0) {
              violationReasons.push(`missing independent server observation docs for scenario=${cid}`)
              return false
            }
            const candidateIndeps = validatedIndependentObs.filter(
              obs =>
                obs &&
                obs.scenarioId === cid &&
                obs.workflowId === e.workflowId &&
                obs.runId === e.runId &&
                obs.gitSha === expectedGitSha &&
                obs.runAttempt === e.runAttempt &&
                obs.source === 'independent-server-db',
            )
            if (candidateIndeps.length === 0) {
              violationReasons.push(
                `independent server observation missing or mismatched for scenario=${cid}, runId=${e.runId}, attempt=${e.runAttempt}, sha=${expectedGitSha}`,
              )
              return false
            }
            if (candidateIndeps.length > 1) {
              violationReasons.push(
                `duplicate or conflicting independent server observations (${candidateIndeps.length}) for scenario=${cid}, runId=${e.runId}`,
              )
              return false
            }
            const matchedIndep = candidateIndeps[0]
            if (matchedIndep.reconciliationConsistent !== true) {
              violationReasons.push(`independent server observation reconciliation not consistent for scenario=${cid}`)
              return false
            }
            if (
              !Array.isArray(matchedIndep.serverRuns) ||
              matchedIndep.serverRuns.length === 0 ||
              !matchedIndep.serverRuns.includes(e.runId)
            ) {
              violationReasons.push(`independent server observation missing or invalid serverRuns for runId=${e.runId}`)
              return false
            }
            const obsBackend = typeof matchedIndep.backend === 'string' ? matchedIndep.backend.trim() : ''
            if (!obsBackend) {
              violationReasons.push(`independent server observation missing backend for scenario=${cid}`)
              return false
            }
            if (e.backend && obsBackend !== String(e.backend).trim()) {
              violationReasons.push(
                `independent server backend mismatch for scenario=${cid}: browser=${e.backend} server=${obsBackend}`,
              )
              return false
            }

            // F2: Composite (organizationId, installationId, workflowId, runId) exact set equality & scopeMode validation.
            const obsScopeMode = typeof matchedIndep.scopeMode === 'string' ? matchedIndep.scopeMode.trim() : ''
            const entryScopeMode = typeof e.scopeMode === 'string' ? e.scopeMode.trim() : ''
            if (Array.isArray(contract.allowedScopeModes) && contract.allowedScopeModes.length > 0) {
              if (!obsScopeMode || !contract.allowedScopeModes.includes(obsScopeMode)) {
                violationReasons.push(
                  `invalid or missing scopeMode='${obsScopeMode}' on independent observation (allowed=[${contract.allowedScopeModes.join('|')}])`,
                )
                return false
              }
              if (entryScopeMode && entryScopeMode !== obsScopeMode) {
                violationReasons.push(`scopeMode mismatch: browser=${entryScopeMode} server=${obsScopeMode}`)
                return false
              }
            } else if (entryScopeMode && obsScopeMode && entryScopeMode !== obsScopeMode) {
              violationReasons.push(`scopeMode mismatch: browser=${entryScopeMode} server=${obsScopeMode}`)
              return false
            }

            const requireCompositeTargets = Boolean(
              contract.requiresCompositeTargets ||
              (Array.isArray(contract.allowedScopeModes) && contract.allowedScopeModes.length > 0) ||
              Array.isArray(matchedIndep.targetRuns) ||
              Array.isArray(matchedIndep.observedTargetRuns) ||
              Array.isArray(e.targetRuns),
            )
            if (requireCompositeTargets) {
              const parseTargetSet = (rawList, label, expectedOrg, expectedWf) => {
                if (!Array.isArray(rawList) || rawList.length === 0) {
                  violationReasons.push(`missing or empty ${label} for scenario=${cid}`)
                  return null
                }
                const set = new Set()
                const tuples = []
                for (const t of rawList) {
                  if (!isPlainObject(t)) {
                    violationReasons.push(`invalid ${label} entry (not object) for scenario=${cid}`)
                    return null
                  }
                  const org = typeof t.organizationId === 'string' ? t.organizationId.trim() : ''
                  const inst = typeof t.installationId === 'string' ? t.installationId.trim() : ''
                  const wf = typeof t.workflowId === 'string' ? t.workflowId.trim() : ''
                  const rid = typeof t.runId === 'string' ? t.runId.trim() : ''
                  if (!org || !inst || !wf || !rid) {
                    violationReasons.push(`empty identity field in ${label} for scenario=${cid}`)
                    return null
                  }
                  if (expectedOrg && org !== expectedOrg) {
                    violationReasons.push(`out-of-org target in ${label}: got=${org} expected=${expectedOrg}`)
                    return null
                  }
                  if (expectedWf && wf !== expectedWf) {
                    violationReasons.push(`out-of-workflow target in ${label}: got=${wf} expected=${expectedWf}`)
                    return null
                  }
                  const k = `${org}::${inst}::${wf}::${rid}`
                  if (set.has(k)) {
                    violationReasons.push(`duplicate targetRun key in ${label}: ${k}`)
                    return null
                  }
                  set.add(k)
                  tuples.push({ org, inst, wf, rid, k })
                }
                return { set, tuples }
              }
              const expOrg = typeof matchedIndep.organizationId === 'string' ? matchedIndep.organizationId.trim() : ''
              if (!expOrg) {
                violationReasons.push(`independent server observation missing organizationId for scenario=${cid}`)
                return false
              }
              const obsTargetRes = parseTargetSet(matchedIndep.targetRuns, 'server.targetRuns', expOrg, e.workflowId)
              const obsActualRes = parseTargetSet(
                matchedIndep.observedTargetRuns,
                'server.observedTargetRuns',
                expOrg,
                e.workflowId,
              )
              // CR P1-3: NO fallback to server.targetRuns when browser.targetRuns is missing.
              const browserTargetRes = parseTargetSet(e.targetRuns, 'browser.targetRuns', expOrg, e.workflowId)
              if (!obsTargetRes || !obsActualRes || !browserTargetRes) return false

              const expectedDigest = canonicalTargetDigest(obsTargetRes.tuples)
              const actualDigest = typeof matchedIndep.targetDigest === 'string' ? matchedIndep.targetDigest.trim() : ''
              if (!DIGEST16_RE.test(actualDigest) || actualDigest.toLowerCase() !== expectedDigest.toLowerCase()) {
                violationReasons.push(
                  `independent server targetDigest mismatch or missing for scenario=${cid}: expected=${expectedDigest} got=${actualDigest}`,
                )
                return false
              }

              const setsEqual = (a, b) => a.size === b.size && [...a].every(v => b.has(v))
              if (!setsEqual(obsTargetRes.set, obsActualRes.set)) {
                violationReasons.push(`server observedTargetRuns does not match server targetRuns for scenario=${cid}`)
                return false
              }
              if (!setsEqual(browserTargetRes.set, obsActualRes.set)) {
                violationReasons.push(
                  `browser targetRuns does not match server observedTargetRuns (missing, extra, or cross-paired) for scenario=${cid}`,
                )
                return false
              }
              // Verify installationIds, serverRuns, and observedRunIds match exact projections of observedTargetRuns.
              const expectedInsts = [...new Set(obsActualRes.tuples.map(t => t.inst))].sort()
              const actualInsts = Array.isArray(matchedIndep.installationIds)
                ? [...new Set(matchedIndep.installationIds.map(String))].sort()
                : null
              if (
                actualInsts === null ||
                actualInsts.length !== expectedInsts.length ||
                actualInsts.some((v, idx) => v !== expectedInsts[idx]) ||
                (Array.isArray(matchedIndep.installationIds) &&
                  matchedIndep.installationIds.length !== actualInsts.length)
              ) {
                violationReasons.push(
                  `installationIds mismatch for scenario=${cid}: expected=[${expectedInsts.join(',')}] got=${JSON.stringify(matchedIndep.installationIds)}`,
                )
                return false
              }
              const expectedRunProj = obsActualRes.tuples.map(t => t.rid).sort()
              const serverRunProj = [...matchedIndep.serverRuns.map(String)].sort()
              if (
                serverRunProj.length !== expectedRunProj.length ||
                serverRunProj.some((v, idx) => v !== expectedRunProj[idx])
              ) {
                violationReasons.push(`serverRuns projection mismatch against observedTargetRuns for scenario=${cid}`)
                return false
              }
              // CR P1-3: observedRunIds is mandatory in strict composite target mode.
              if (!Array.isArray(matchedIndep.observedRunIds) || matchedIndep.observedRunIds.length === 0) {
                violationReasons.push(`missing or empty observedRunIds on independent observation for scenario=${cid}`)
                return false
              }
              const obsRunProj = [...matchedIndep.observedRunIds.map(String)].sort()
              if (
                obsRunProj.length !== expectedRunProj.length ||
                obsRunProj.some((v, idx) => v !== expectedRunProj[idx])
              ) {
                violationReasons.push(
                  `observedRunIds projection mismatch against observedTargetRuns for scenario=${cid}`,
                )
                return false
              }
              if (obsScopeMode === 'single-run') {
                if (
                  obsActualRes.tuples.length !== 1 ||
                  expectedInsts.length !== 1 ||
                  actualInsts.length !== 1 ||
                  obsRunProj.length !== 1
                ) {
                  violationReasons.push(
                    `single-run scope requires exactly 1 observedTargetRun/installation/run, got targets=${obsActualRes.tuples.length} insts=${actualInsts.length} runs=${obsRunProj.length}`,
                  )
                  return false
                }
              }
              if (
                isPlainObject(matchedIndep.projection) &&
                Object.prototype.hasOwnProperty.call(matchedIndep.projection, 'totalRuns') &&
                matchedIndep.projection.totalRuns !== obsActualRes.tuples.length
              ) {
                violationReasons.push(
                  `projection.totalRuns=${matchedIndep.projection.totalRuns} != observedTargetRuns.length=${obsActualRes.tuples.length}`,
                )
                return false
              }
            }

            if (!isPlainObject(matchedIndep.projection)) {
              violationReasons.push(`independent server observation missing projection for scenario=${cid}`)
              return false
            }
            if (needsActualCounts && isPlainObject(e.actualCounts)) {
              for (const k of Object.keys(e.actualCounts)) {
                if (
                  !Object.prototype.hasOwnProperty.call(matchedIndep.projection, k) ||
                  matchedIndep.projection[k] !== e.actualCounts[k]
                ) {
                  violationReasons.push(
                    `independent server projection mismatch key=${k}: browser=${e.actualCounts[k]} server=${matchedIndep.projection[k]}`,
                  )
                  return false
                }
              }
            }
          }
          return true
        })
        if (!satisfied) {
          errors.push(
            `scenario contract violated for ${cid}: ${violationReasons.join('; ') || `expected layer=${contract.requiredLayer || '*'}`}`,
          )
        }
      }
      // C04: Prevent contract-deletion downgrade — every requiredScenarioId MUST have a contract entry.
      for (const scId of requiredScenarioIds) {
        if (!seenContractIds.has(scId)) {
          errors.push(`required scenario missing contract definition: ${scId}`)
        }
      }
    }
  }

  const merged = {
    schemaVersion: 3,
    gitSha: expectedGitSha,
    workflowRunId: expectedWorkflowRunId || '',
    generatedAt: new Date().toISOString(),
    sources,
    attemptHistory,
    summary: {
      entryCount: authoritativeEntries.length,
      totalEntriesReceived: allEntries.length,
      passedCount,
      skippedCount,
      failedCount,
      requiredWorkflowCount: requiredWorkflowIds.length,
      requiredBrowserWorkflowCount: requiredBrowserWorkflowIds.length,
      requiredScenarioCount: requiredScenarioIds.length,
    },
    entryCount: authoritativeEntries.length,
    results: authoritativeEntries,
  }
  return { ok: errors.length === 0, errors, merged }
}

function getArgValue(args, flag) {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const expectedGitSha = getArgValue(args, '--sha') || process.env.GITHUB_SHA || ''
  const expectedWorkflowRunId = getArgValue(args, '--run-id') ?? process.env.GITHUB_RUN_ID ?? ''
  const outPath =
    getArgValue(args, '--out') || resolve(process.cwd(), '../artifacts/observability/merged-evidence.json')
  const catalogPath = getArgValue(args, '--required-workflows-from-catalog')
  const requiredWorkflowsArg = getArgValue(args, '--required-workflows')
  const requiredBrowserArg = getArgValue(args, '--required-browser-workflows')
  const requiredBrowserManifestPath = getArgValue(args, '--required-browser-workflows-from-manifest')
  const requiredScenariosArg = getArgValue(args, '--required-scenarios')
  const requiredScenariosFromContracts = args.includes('--required-scenarios-from-contracts')
  const scenarioContractsPath = getArgValue(args, '--scenario-contracts')
  const allowedJobsArg = getArgValue(args, '--allowed-jobs')
  const allowedServerJobsArg = getArgValue(args, '--allowed-server-jobs')
  const requireIndependent = args.includes('--require-independent-server-evidence')
  const serverEvidencePaths = []
  const flagValueIndices = new Set()
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--server-evidence' && i + 1 < args.length) {
      for (const p of args[i + 1]
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)) {
        serverEvidencePaths.push(p)
      }
      flagValueIndices.add(i + 1)
    }
  }
  for (const flag of [
    '--sha',
    '--run-id',
    '--out',
    '--required-workflows-from-catalog',
    '--required-workflows',
    '--required-browser-workflows',
    '--required-browser-workflows-from-manifest',
    '--required-scenarios',
    '--scenario-contracts',
    '--allowed-jobs',
    '--allowed-server-jobs',
  ]) {
    const idx = args.indexOf(flag)
    if (idx >= 0) flagValueIndices.add(idx + 1)
  }
  const fileArgs = args.filter((a, idx) => a.endsWith('.json') && !flagValueIndices.has(idx))

  let requiredWorkflowIds = requiredWorkflowsArg
    ? requiredWorkflowsArg
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : []
  if (catalogPath) {
    if (!existsSync(catalogPath)) {
      console.error(`Observability evidence merge gate FAILED: missing catalog file ${catalogPath}`)
      process.exit(1)
    }
    const catDoc = JSON.parse(readFileSync(catalogPath, 'utf8'))
    const fromCat = (catDoc.workflows || []).map(w => String(w.workflowId || '')).filter(Boolean)
    requiredWorkflowIds = [...new Set([...requiredWorkflowIds, ...fromCat])]
  }
  let scenarioContracts = null
  if (scenarioContractsPath) {
    if (!existsSync(scenarioContractsPath)) {
      console.error(
        `Observability evidence merge gate FAILED: missing scenario contracts file ${scenarioContractsPath}`,
      )
      process.exit(1)
    }
    scenarioContracts = JSON.parse(readFileSync(scenarioContractsPath, 'utf8'))
  }

  let requiredBrowserWorkflowIds = requiredBrowserArg
    ? requiredBrowserArg
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : []
  let requiredScenarioIds = requiredScenariosArg
    ? requiredScenariosArg
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : []
  if (requiredScenariosFromContracts) {
    if (!scenarioContracts || !Array.isArray(scenarioContracts.scenarios) || scenarioContracts.scenarios.length === 0) {
      console.error(
        'Observability evidence merge gate FAILED: --required-scenarios-from-contracts requires a valid --scenario-contracts with non-empty scenarios',
      )
      process.exit(1)
    }
    const fromContracts = scenarioContracts.scenarios
      .map(s => String(s?.scenarioId || '').trim())
      .filter(Boolean)
    requiredScenarioIds = [...new Set([...requiredScenarioIds, ...fromContracts])]
  }
  if (requiredBrowserManifestPath) {
    if (!existsSync(requiredBrowserManifestPath)) {
      console.error(
        `Observability evidence merge gate FAILED: missing manifest file ${requiredBrowserManifestPath}`,
      )
      process.exit(1)
    }
    if (!scenarioContracts || !Array.isArray(scenarioContracts.scenarios)) {
      console.error(
        'Observability evidence merge gate FAILED: --required-browser-workflows-from-manifest requires --scenario-contracts',
      )
      process.exit(1)
    }
    const manifestDoc = JSON.parse(readFileSync(requiredBrowserManifestPath, 'utf8'))
    const minCount = Number(manifestDoc.minScenarioContractCount ?? 0)
    if (Number.isFinite(minCount) && scenarioContracts.scenarios.length < minCount) {
      console.error(
        `Observability evidence merge gate FAILED: scenario contract count ${scenarioContracts.scenarios.length} < minScenarioContractCount ${minCount} (possible contract deletion downgrade)`,
      )
      process.exit(1)
    }
    const syntheticSet = new Set((manifestDoc.syntheticWorkflowIds || []).map(String))
    const fromExtra = (manifestDoc.extraRequiredBrowserWorkflows || []).map(s => String(s || '').trim()).filter(Boolean)
    const fromContractsWf = scenarioContracts.scenarios
      .filter(s => s?.requiredLayer === 'browser-e2e' && s?.workflowId && !syntheticSet.has(String(s.workflowId)))
      .map(s => String(s.workflowId).trim())
      .filter(Boolean)
    requiredBrowserWorkflowIds = [...new Set([...requiredBrowserWorkflowIds, ...fromExtra, ...fromContractsWf])].sort()
  }
  const allowedJobs = allowedJobsArg
    ? allowedJobsArg
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : args.includes('--enforce-allowed-jobs')
      ? [...DEFAULT_ALLOWED_JOBS]
      : null
  const allowedServerJobs = allowedServerJobsArg
    ? allowedServerJobsArg
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : null

  const docs = []
  const parseErrors = []
  for (const f of fileArgs) {
    if (!existsSync(f)) {
      parseErrors.push(`missing evidence file: ${f}`)
      continue
    }
    try {
      docs.push(JSON.parse(readFileSync(f, 'utf8')))
    } catch (err) {
      parseErrors.push(`malformed JSON in ${f}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  let independentServerDocs = null
  if (serverEvidencePaths.length > 0) {
    independentServerDocs = []
    for (const f of serverEvidencePaths) {
      if (!existsSync(f)) {
        parseErrors.push(`missing independent server evidence file: ${f}`)
        continue
      }
      try {
        independentServerDocs.push(JSON.parse(readFileSync(f, 'utf8')))
      } catch (err) {
        parseErrors.push(`malformed JSON in server evidence ${f}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
  if (parseErrors.length > 0) {
    console.error('Observability evidence merge gate FAILED:\n- ' + parseErrors.join('\n- '))
    process.exit(1)
  }

  const res = mergeObservabilityEvidence(docs, {
    expectedGitSha,
    expectedWorkflowRunId,
    requiredWorkflowIds,
    requiredBrowserWorkflowIds,
    requiredScenarioIds,
    scenarioContracts,
    independentServerDocs,
    requireIndependentServerEvidence: requireIndependent,
    allowedJobs,
    allowedServerJobs,
  })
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
