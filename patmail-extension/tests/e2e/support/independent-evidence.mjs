/**
 * Shared E2E helper for building exact composite target identity tuples
 * `(organizationId, installationId, workflowId, runId)` for independent SQL evidence collection (F2).
 */
export function buildTargetRunsFromItems(orgId, workflowId, items) {
  const seen = new Set()
  const out = []
  for (const item of items || []) {
    const instId = String(item.installation_id ?? item.installationId ?? '').trim()
    const runId = String(item.run_id ?? item.runId ?? '').trim()
    const wfId = String(item.workflow_id ?? item.workflowId ?? workflowId ?? '').trim()
    const oId = String(item.organization_id ?? item.organizationId ?? orgId ?? '').trim()
    if (!oId || !instId || !wfId || !runId) continue
    if (oId !== orgId || wfId !== workflowId) continue
    const key = `${oId}::${instId}::${wfId}::${runId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      organizationId: oId,
      installationId: instId,
      workflowId: wfId,
      runId,
    })
  }
  out.sort((a, b) =>
    a.organizationId.localeCompare(b.organizationId) ||
    a.installationId.localeCompare(b.installationId) ||
    a.workflowId.localeCompare(b.workflowId) ||
    a.runId.localeCompare(b.runId),
  )
  return out
}
