/**
 * Pure semantic diff & compatibility analyzer for PatMail Trusted Measurement Catalogs.
 *
 * Compares sets of workflow IDs, metric definitions, units, aggregations, confirmations,
 * count constraints, measurement versions, and legacy compatibility declarations.
 * Never relies on workflow counts alone.
 */

export function canonicalJson(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value ?? null)
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`
  }
  const keys = Object.keys(value).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

function stableSet(values) {
  return [...new Set(values || [])].map(String).sort()
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false
  return a.every((v, i) => v === b[i])
}

function normalizeConstraints(raw) {
  const c = raw || {}
  return {
    min: Number(c.min ?? 0),
    max: Number(c.max ?? 100000),
    integerOnly: c.integerOnly !== false,
  }
}

export function diffMeasurementCatalogs(baseline, candidate) {
  const changes = []
  const errors = []

  if (!candidate || typeof candidate !== 'object' || !Array.isArray(candidate.workflows)) {
    return {
      ok: false,
      breaking: true,
      hasDifferences: true,
      summary: { total: 1, additive: 0, compatible: 0, requiresCompatibilityRule: 0, breaking: 1, invalid: 1 },
      changes: [{ code: 'INVALID_CANDIDATE_CATALOG', severity: 'INVALID', message: 'candidate catalog missing workflows array' }],
      errors: ['invalid_candidate_catalog'],
    }
  }
  if (!baseline || typeof baseline !== 'object' || !Array.isArray(baseline.workflows)) {
    return {
      ok: false,
      breaking: true,
      hasDifferences: true,
      summary: { total: 1, additive: 0, compatible: 0, requiresCompatibilityRule: 0, breaking: 1, invalid: 1 },
      changes: [{ code: 'INVALID_BASELINE_CATALOG', severity: 'INVALID', message: 'baseline catalog missing workflows array' }],
      errors: ['invalid_baseline_catalog'],
    }
  }

  const baseWfs = new Map()
  for (const w of baseline.workflows) {
    if (!w?.workflowId) continue
    if (baseWfs.has(w.workflowId)) {
      changes.push({ code: 'DUPLICATE_WORKFLOW_ID', severity: 'INVALID', workflowId: w.workflowId, scope: 'baseline' })
      errors.push(`duplicate_baseline_workflow:${w.workflowId}`)
    }
    baseWfs.set(w.workflowId, w)
  }

  const candWfs = new Map()
  for (const w of candidate.workflows) {
    if (!w?.workflowId) continue
    if (candWfs.has(w.workflowId)) {
      changes.push({ code: 'DUPLICATE_WORKFLOW_ID', severity: 'INVALID', workflowId: w.workflowId, scope: 'candidate' })
      errors.push(`duplicate_candidate_workflow:${w.workflowId}`)
    }
    candWfs.set(w.workflowId, w)
  }

  const candLegacy = candidate.compatibility?.legacyWorkflows || {}

  // Check added workflows
  for (const wfId of [...candWfs.keys()].sort()) {
    if (!baseWfs.has(wfId)) {
      changes.push({
        code: 'WORKFLOW_MISSING_ON_SERVER',
        changeType: 'WORKFLOW_ADDED',
        severity: 'ADDITIVE',
        workflowId: wfId,
        message: `workflow '${wfId}' present in candidate but missing from baseline`,
      })
    }
  }

  // Check removed / renamed / retired workflows
  for (const wfId of [...baseWfs.keys()].sort()) {
    if (!candWfs.has(wfId)) {
      const legacyRule = candLegacy[wfId]
      if (legacyRule && legacyRule.canonicalWorkflowId && candWfs.has(legacyRule.canonicalWorkflowId)) {
        changes.push({
          code: 'WORKFLOW_RENAMED_WITH_COMPAT',
          changeType: 'WORKFLOW_RENAMED',
          severity: 'COMPATIBLE',
          workflowId: wfId,
          canonicalWorkflowId: legacyRule.canonicalWorkflowId,
          message: `workflow '${wfId}' migrated to '${legacyRule.canonicalWorkflowId}' with legacy compatibility declaration`,
        })
      } else {
        changes.push({
          code: 'WORKFLOW_RETIRED_ON_CLIENT',
          changeType: 'WORKFLOW_REMOVED',
          severity: 'REQUIRES_COMPATIBILITY_RULE',
          workflowId: wfId,
          message: `workflow '${wfId}' exists in baseline but is missing from candidate without compatibility.legacyWorkflows entry`,
        })
      }
    }
  }

  // Detect same-count ID swaps explicitly
  const addedIds = [...candWfs.keys()].filter(id => !baseWfs.has(id)).sort()
  const removedIds = [...baseWfs.keys()].filter(id => !candWfs.has(id)).sort()
  if (addedIds.length > 0 && removedIds.length > 0 && baseWfs.size === candWfs.size) {
    changes.push({
      code: 'WORKFLOW_ID_SWAP_SAME_COUNT',
      changeType: 'IDENTITY_DRIFT',
      severity: 'REQUIRES_COMPATIBILITY_RULE',
      baselineCount: baseWfs.size,
      candidateCount: candWfs.size,
      addedIds,
      removedIds,
      message: `same workflow count (${candWfs.size}) masks identity drift: added=[${addedIds.join(',')}] removed=[${removedIds.join(',')}]`,
    })
  }

  // Compare workflows present in both
  for (const wfId of [...candWfs.keys()].sort()) {
    const bw = baseWfs.get(wfId)
    const cw = candWfs.get(wfId)
    if (!bw) continue

    if (String(bw.displayName || '') !== String(cw.displayName || '')) {
      changes.push({
        code: 'DISPLAY_NAME_CHANGED',
        changeType: 'METADATA_UPDATED',
        severity: 'COMPATIBLE',
        workflowId: wfId,
        from: bw.displayName,
        to: cw.displayName,
      })
    }

    if (String(bw.measurementProfile || '') !== String(cw.measurementProfile || '')) {
      changes.push({
        code: 'PROFILE_MISMATCH',
        changeType: 'PROFILE_CHANGED',
        severity: 'BREAKING',
        workflowId: wfId,
        from: bw.measurementProfile,
        to: cw.measurementProfile,
      })
    }

    if (String(bw.primaryMetricId || '') !== String(cw.primaryMetricId || '')) {
      changes.push({
        code: 'PRIMARY_METRIC_CHANGED',
        changeType: 'PRIMARY_METRIC_CHANGED',
        severity: 'BREAKING',
        workflowId: wfId,
        from: bw.primaryMetricId,
        to: cw.primaryMetricId,
      })
    }

    const baseMetrics = new Map((bw.metrics || []).map(m => [m.metricId, m]))
    const candMetrics = new Map((cw.metrics || []).map(m => [m.metricId, m]))

    for (const mId of [...candMetrics.keys()].sort()) {
      if (!baseMetrics.has(mId)) {
        changes.push({
          code: 'METRIC_MISSING_ON_SERVER',
          changeType: 'METRIC_ADDED',
          severity: 'ADDITIVE',
          workflowId: wfId,
          metricId: mId,
          unit: candMetrics.get(mId).unit,
        })
      }
    }

    for (const mId of [...baseMetrics.keys()].sort()) {
      if (!candMetrics.has(mId)) {
        changes.push({
          code: 'METRIC_REMOVED',
          changeType: 'METRIC_REMOVED',
          severity: 'BREAKING',
          workflowId: wfId,
          metricId: mId,
          unit: baseMetrics.get(mId).unit,
        })
        continue
      }
      const bm = baseMetrics.get(mId)
      const cm = candMetrics.get(mId)
      const baseVer = Number(bm.measurementVersion ?? 1)
      const candVer = Number(cm.measurementVersion ?? 1)
      const versionBumped = candVer > baseVer

      if (candVer < baseVer) {
        changes.push({
          code: 'UNSUPPORTED_MEASUREMENT_VERSION',
          changeType: 'VERSION_DOWNGRADED',
          severity: 'BREAKING',
          workflowId: wfId,
          metricId: mId,
          from: baseVer,
          to: candVer,
        })
      } else if (candVer > baseVer) {
        changes.push({
          code: 'VERSION_CHANGED',
          changeType: 'VERSION_UPGRADED',
          severity: 'COMPATIBLE',
          workflowId: wfId,
          metricId: mId,
          from: baseVer,
          to: candVer,
        })
      }

      if (String(bm.unit || '') !== String(cm.unit || '')) {
        changes.push({
          code: 'UNIT_MISMATCH',
          changeType: 'UNIT_CHANGED',
          severity: versionBumped ? 'REQUIRES_COMPATIBILITY_RULE' : 'BREAKING',
          workflowId: wfId,
          metricId: mId,
          from: bm.unit,
          to: cm.unit,
          versionBumped,
        })
      }

      if (String(bm.aggregation || 'sum') !== String(cm.aggregation || 'sum')) {
        changes.push({
          code: 'AGGREGATION_MISMATCH',
          changeType: 'AGGREGATION_CHANGED',
          severity: versionBumped ? 'REQUIRES_COMPATIBILITY_RULE' : 'BREAKING',
          workflowId: wfId,
          metricId: mId,
          from: bm.aggregation,
          to: cm.aggregation,
          versionBumped,
        })
      }

      if (String(bm.confirmation || 'immediate') !== String(cm.confirmation || 'immediate')) {
        changes.push({
          code: 'CONFIRMATION_MISMATCH',
          changeType: 'CONFIRMATION_CHANGED',
          severity: versionBumped ? 'REQUIRES_COMPATIBILITY_RULE' : 'BREAKING',
          workflowId: wfId,
          metricId: mId,
          from: bm.confirmation,
          to: cm.confirmation,
          versionBumped,
        })
      }

      const bc = normalizeConstraints(bm.countConstraints)
      const cc = normalizeConstraints(cm.countConstraints)
      if (bc.min !== cc.min || bc.max !== cc.max || bc.integerOnly !== cc.integerOnly) {
        const expanded = cc.min < bc.min || cc.max > bc.max
        const shrunk = cc.min > bc.min || cc.max < bc.max
        changes.push({
          code: 'COUNT_CONSTRAINT_MISMATCH',
          changeType: shrunk ? 'COUNT_CONSTRAINT_SHRUNK' : expanded ? 'COUNT_CONSTRAINT_EXPANDED' : 'COUNT_CONSTRAINT_CHANGED',
          severity: shrunk ? 'BREAKING' : 'COMPATIBLE',
          workflowId: wfId,
          metricId: mId,
          from: bc,
          to: cc,
        })
      }

      const baseOutcomes = stableSet(bm.allowedOutcomes)
      const candOutcomes = stableSet(cm.allowedOutcomes)
      if (!arraysEqual(baseOutcomes, candOutcomes)) {
        const removedOutcome = baseOutcomes.some(o => !candOutcomes.includes(o))
        changes.push({
          code: 'OUTCOMES_CHANGED',
          changeType: removedOutcome ? 'OUTCOME_REMOVED' : 'OUTCOME_ADDED',
          severity: removedOutcome ? 'BREAKING' : 'COMPATIBLE',
          workflowId: wfId,
          metricId: mId,
          from: baseOutcomes,
          to: candOutcomes,
        })
      }
    }
  }

  const summary = {
    total: changes.length,
    additive: changes.filter(c => c.severity === 'ADDITIVE').length,
    compatible: changes.filter(c => c.severity === 'COMPATIBLE').length,
    requiresCompatibilityRule: changes.filter(c => c.severity === 'REQUIRES_COMPATIBILITY_RULE').length,
    breaking: changes.filter(c => c.severity === 'BREAKING').length,
    invalid: changes.filter(c => c.severity === 'INVALID').length,
  }
  const hasBreakingOrInvalid = summary.breaking > 0 || summary.invalid > 0
  const hasUnresolvedCompat = changes.some(c => c.code === 'WORKFLOW_RETIRED_ON_CLIENT')

  return {
    ok: !hasBreakingOrInvalid && !hasUnresolvedCompat && errors.length === 0,
    breaking: hasBreakingOrInvalid,
    hasDifferences: changes.length > 0,
    baselineWorkflowCount: baseWfs.size,
    candidateWorkflowCount: candWfs.size,
    summary,
    changes,
    errors,
  }
}

export function formatCatalogDiffMarkdown(diff) {
  const lines = [
    '# Measurement Catalog Semantic Diff',
    '',
    `- Baseline workflows: ${diff.baselineWorkflowCount ?? 0}`,
    `- Candidate workflows: ${diff.candidateWorkflowCount ?? 0}`,
    `- Total changes: ${diff.summary.total}`,
    `- Additive: ${diff.summary.additive} | Compatible: ${diff.summary.compatible} | Requires compat rule: ${diff.summary.requiresCompatibilityRule} | Breaking: ${diff.summary.breaking} | Invalid: ${diff.summary.invalid}`,
    `- Status: ${diff.ok ? 'COMPATIBLE' : 'DRIFT_OR_BREAKING'}`,
    '',
  ]
  if (diff.changes.length === 0) {
    lines.push('No semantic differences detected.')
    return lines.join('\n') + '\n'
  }
  lines.push('| Severity | Code | Workflow | Metric | Detail |')
  lines.push('| --- | --- | --- | --- | --- |')
  for (const c of diff.changes) {
    const detail = c.message || (c.from !== undefined || c.to !== undefined ? `${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}` : '')
    lines.push(`| ${c.severity} | ${c.code} | ${c.workflowId || '-'} | ${c.metricId || '-'} | ${detail} |`)
  }
  return lines.join('\n') + '\n'
}
