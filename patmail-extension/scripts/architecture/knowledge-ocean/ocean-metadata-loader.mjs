import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'vite'
import { sha256Hex, canonicalJson } from './ocean-privacy.mjs'

function extractWorkflowMetrics(wfRecord, plan) {
  const rawMetrics = plan?.metrics ?? wfRecord?.metadata?.measurement?.metrics ?? []
  if (Array.isArray(rawMetrics) && rawMetrics.length > 0) {
    return rawMetrics.map(m => ({
      metricId: String(m.metricId ?? 'default'),
      unit: String(m.unit ?? plan?.businessUnit ?? 'item'),
      measurementVersion: Number(m.measurementVersion ?? plan?.measurementVersion ?? 1),
    }))
  }
  if (plan?.businessUnit) {
    return [
      {
        metricId: String(plan.primaryMetric ?? 'default'),
        unit: String(plan.businessUnit),
        measurementVersion: Number(plan.measurementVersion ?? 1),
      },
    ]
  }
  return []
}

function buildReconciliation(workflows, capabilities, measurementCatalog) {
  const seenIds = new Set()
  const duplicateRegistryIds = []
  const legacyAliases = []
  const usedCaps = new Set()
  const unresolvedEntryWorkflowIds = []
  let entryCount = 0

  for (const wf of workflows) {
    if (seenIds.has(wf.id)) duplicateRegistryIds.push(wf.id)
    seenIds.add(wf.id)
    for (const cap of wf.requiredCapabilities ?? []) usedCaps.add(cap)
    for (const alias of wf.aliases ?? []) {
      legacyAliases.push({ workflowId: wf.id, alias })
    }
    if (wf.entryType && wf.target) entryCount += 1
    else unresolvedEntryWorkflowIds.push(wf.id)
  }

  const registryWorkflowIds = [...seenIds].sort()
  const catalogWorkflows = measurementCatalog?.workflows ?? []
  const catalogIds = [...new Set(catalogWorkflows.map(w => String(w.workflowId)))].sort()
  const catalogSet = new Set(catalogIds)

  const missingInCatalog = registryWorkflowIds.filter(id => !catalogSet.has(id))
  const missingInRegistry = catalogIds.filter(id => !seenIds.has(id))
  const capabilityIds = capabilities.map(c => c.id).sort()
  const declaredCapabilitiesUsed = [...usedCaps].sort()
  const unusedCapabilities = capabilityIds.filter(id => !usedCaps.has(id))

  return {
    registryWorkflowIds,
    catalogWorkflowIds: catalogIds,
    missingInCatalog,
    missingInRegistry,
    duplicateRegistryIds: [...new Set(duplicateRegistryIds)].sort(),
    capabilityIds,
    declaredCapabilitiesUsed,
    unusedCapabilities,
    entryCount,
    unresolvedEntryWorkflowIds: unresolvedEntryWorkflowIds.sort(),
    legacyAliases: legacyAliases.sort((a, b) => a.workflowId.localeCompare(b.workflowId) || a.alias.localeCompare(b.alias)),
  }
}

export async function loadExtensionMetadata(extensionRoot, repoRoot, options = {}) {
  if (options.fixtureMetadata) {
    const fx = options.fixtureMetadata
    const workflows = fx.workflows.map(w => ({
      ...w,
      aliases: [...(w.aliases ?? [])],
      requiredCapabilities: [...(w.requiredCapabilities ?? [])],
      metrics: [...(w.metrics ?? [])],
    }))
    const capabilities = fx.capabilities.map(c => ({ ...c }))
    const catalog = fx.measurementCatalog ?? null
    const duplicateCheck = new Set()
    for (const wf of workflows) {
      if (duplicateCheck.has(wf.id)) {
        throw new Error(`Duplicate workflow ID: ${wf.id}`)
      }
      duplicateCheck.add(wf.id)
    }
    return {
      workflows,
      capabilities,
      measurementCatalog: catalog,
      catalogDigest: catalog?.contentDigest ?? sha256Hex(canonicalJson(workflows)),
      toolPageMap: fx.toolPageMap ?? {},
      reconciliation: buildReconciliation(workflows, capabilities, catalog),
      metadataSource: 'fixture',
    }
  }

  const catalogPath = join(repoRoot, 'patmail-telemetry-server', 'app', 'catalog', 'measurement-catalog.json')
  const measurementCatalog = existsSync(catalogPath)
    ? JSON.parse(readFileSync(catalogPath, 'utf8'))
    : null

  const server = await createServer({
    root: extensionRoot,
    logLevel: 'silent',
    server: { middlewareMode: true },
    appType: 'custom',
  })
  try {
    const regMod = await server.ssrLoadModule('/src/workflow/registry/registry.ts')
    const capMod = await server.ssrLoadModule('/src/workflow/capabilities/registry.ts')
    const planMod = await server.ssrLoadModule('/src/telemetry/discovery/plan-builder.ts')

    const registry = regMod.buildWorkflowRegistry()
    const rawCaps = capMod.listCapabilities()
    const capabilities = rawCaps.map(c => ({
      id: String(c.id),
      title: String(c.title),
      categoryId: String(c.categoryId),
      version: Number(c.version ?? 1),
      executorId: c.executorId ? String(c.executorId) : undefined,
      operationType: c.operationType ? String(c.operationType) : undefined,
    }))

    const workflows = registry.workflows.map(record => {
      const discoveryInput = planMod.workflowRecordToDiscoveryInput(record)
      const plan = planMod.resolveTelemetryPlan(discoveryInput)
      return {
        id: String(record.metadata.id),
        title: String(record.metadata.title),
        categoryId: String(record.metadata.categoryId),
        source: String(record.metadata.source),
        entryType: String(record.entry.entryType),
        target: String(record.entry.target),
        aliases: [...(record.metadata.aliases ?? [])].map(String),
        requiredCapabilities: [...(record.entry.requiredCapabilities ?? [])].map(String),
        metrics: extractWorkflowMetrics(record, plan),
      }
    })

    return {
      workflows,
      capabilities,
      measurementCatalog,
      catalogDigest: measurementCatalog?.contentDigest ?? sha256Hex(canonicalJson(workflows)),
      toolPageMap: {},
      reconciliation: buildReconciliation(workflows, capabilities, measurementCatalog),
      metadataSource: 'vite-ssr',
    }
  } finally {
    await server.close()
  }
}
