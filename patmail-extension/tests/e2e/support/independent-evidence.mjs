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
  out.sort(
    (a, b) =>
      a.organizationId.localeCompare(b.organizationId) ||
      a.installationId.localeCompare(b.installationId) ||
      a.workflowId.localeCompare(b.workflowId) ||
      a.runId.localeCompare(b.runId),
  )
  return out
}

/**
 * Freeze composite `(organizationId, installationId, workflowId, runId)` targets directly from
 * the browser extension's production `patmail-telemetry` IndexedDB before cross-checking API/SQL (CR P1-3).
 */
export async function readBrowserTargetRunsFromIdb(workerOrPage, orgId, workflowId, options = {}) {
  const { runIds = null, dbName = 'patmail-telemetry' } = options
  const allowRuns = Array.isArray(runIds) && runIds.length > 0 ? runIds.map(String) : null
  const rawItems = await workerOrPage.evaluate(
    ({ name, wfId, allowed }) =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open(name)
        req.onerror = () => reject(req.error)
        req.onsuccess = () => {
          const db = req.result
          if (!db.objectStoreNames.contains('events')) {
            db.close()
            resolve([])
            return
          }
          const tx = db.transaction('events', 'readonly')
          const allReq = tx.objectStore('events').getAll()
          allReq.onerror = () => {
            db.close()
            reject(allReq.error)
          }
          allReq.onsuccess = () => {
            const allowSet = allowed ? new Set(allowed) : null
            const out = []
            for (const rec of allReq.result || []) {
              const ev = rec?.event || rec
              const wf = String(ev?.workflow?.workflowId || '')
              const runId = String(ev?.workflow?.runId || '')
              const instId = String(ev?.installationId || rec?.installationId || '')
              const evType = String(ev?.eventType || '')
              if (!wf || wf !== wfId || !runId || !instId) continue
              if (evType === 'workflow.opened') continue
              if (allowSet && !allowSet.has(runId)) continue
              out.push({ installationId: instId, workflowId: wf, runId })
            }
            db.close()
            resolve(out)
          }
        }
      }),
    { name: dbName, wfId: workflowId, allowed: allowRuns },
  )
  return buildTargetRunsFromItems(orgId, workflowId, rawItems)
}
