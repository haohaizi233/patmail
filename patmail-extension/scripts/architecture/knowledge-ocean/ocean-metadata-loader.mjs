import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { scanRepositoryInventory } from './ocean-inventory.mjs'
import {
  SENSITIVE_ROOT_DIRS,
  assertWithinRoot,
  canonicalJson,
  isSensitiveFileName,
  normalizeRelPath,
  sha256Hex,
} from './ocean-privacy.mjs'

const require = createRequire(import.meta.url)
const ts = require('typescript')

function createMetadataBoundaryGuard(repoRoot, inventory) {
  return {
    repoRoot: resolve(repoRoot),
    rootMode: inventory?.rootMode ?? 'unknown',
    allowedRepoPathSet: new Set(inventory?.acceptedRepoPaths ?? []),
    rejectedBoundaryMap: new Map((inventory?.rejectedBoundaryPaths ?? []).map(r => [r.path, r.reason])),
  }
}

function assertAllowedMetadataPath(guard, absPath, purpose, { required = false, rejectUntracked = false } = {}) {
  const resolvedAbs = resolve(absPath)
  const rel = normalizeRelPath(guard.repoRoot, resolvedAbs)
  if (!rel || rel.startsWith('..')) {
    throw new Error(`[OCEAN_BOUNDARY_REJECTED] Refusing to read ${purpose}: path outside repository boundary`)
  }
  const rejectedReason = guard.rejectedBoundaryMap.get(rel)
  if (rejectedReason) {
    throw new Error(
      `[OCEAN_BOUNDARY_REJECTED] Refusing to read ${purpose} (${rel}): ${rejectedReason} outside repository boundary`,
    )
  }
  const firstSeg = rel.includes('/') ? rel.split('/')[0] : rel
  const fileName = rel.split('/').pop() ?? rel
  if (SENSITIVE_ROOT_DIRS.has(firstSeg) || (isSensitiveFileName(fileName) && !rel.startsWith('patmail-extension/src/'))) {
    throw new Error(`[OCEAN_BOUNDARY_REJECTED] Refusing to read sensitive ${purpose} (${rel}): outside allowed boundary`)
  }
  let st
  try {
    st = lstatSync(resolvedAbs)
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      if (required) {
        throw new Error(`[OCEAN_MISSING_REQUIRED_METADATA] Missing required ${purpose} (${rel})`)
      }
      return { status: 'missing', rel, abs: resolvedAbs }
    }
    throw err
  }
  if (st.isSymbolicLink() && !existsSync(resolvedAbs)) {
    throw new Error(
      `[OCEAN_BOUNDARY_REJECTED] Refusing to read ${purpose} (${rel}): broken symlink outside repository boundary`,
    )
  }
  try {
    assertWithinRoot(guard.repoRoot, resolvedAbs)
  } catch {
    throw new Error(
      `[OCEAN_BOUNDARY_REJECTED] Refusing to read ${purpose} (${rel}): symlink escape outside repository boundary`,
    )
  }
  if (!guard.allowedRepoPathSet.has(rel)) {
    if (required || rejectUntracked) {
      throw new Error(
        `[OCEAN_BOUNDARY_REJECTED] Refusing to read untracked ${purpose} (${rel}): outside allowed ${guard.rootMode} boundary`,
      )
    }
    return { status: 'skipped_untracked', rel, abs: resolvedAbs }
  }
  return { status: 'allowed', rel, abs: resolvedAbs }
}

function readAllowedMetadataFile(guard, absPath, purpose, opts) {
  const check = assertAllowedMetadataPath(guard, absPath, purpose, opts)
  if (check.status !== 'allowed') return null
  return readFileSync(check.abs, 'utf8')
}

function createSsrBoundaryGuardPlugin(guard) {
  return {
    name: 'ocean-ssr-boundary-guard',
    enforce: 'pre',
    load(id) {
      if (!id || id.startsWith('\0') || id.startsWith('virtual:')) return null
      const cleanId = id.split('?')[0].split('#')[0]
      if (!cleanId) return null
      let absPath = cleanId
      if (cleanId.startsWith('file://')) {
        try {
          absPath = fileURLToPath(cleanId)
        } catch {
          throw new Error('[OCEAN_BOUNDARY_REJECTED] Refusing to load invalid file URL in SSR metadata loader')
        }
      }
      const rel = normalizeRelPath(guard.repoRoot, resolve(absPath))
      if (!rel || rel.startsWith('..')) {
        throw new Error('[OCEAN_BOUNDARY_REJECTED] Refusing to load ssr-module: path outside repository boundary')
      }
      if (rel.split('/').includes('node_modules')) {
        try {
          assertWithinRoot(guard.repoRoot, absPath)
        } catch {
          throw new Error(
            `[OCEAN_BOUNDARY_REJECTED] Refusing to load ssr-module (${rel}): symlink escape outside repository boundary`,
          )
        }
        return null
      }
      assertAllowedMetadataPath(guard, absPath, 'ssr-module', { required: true, rejectUntracked: true })
      return null
    },
  }
}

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

function extractLegacyWorkflowMigrations(measurementCatalog) {
  const rawLegacy = measurementCatalog?.compatibility?.legacyWorkflows
  if (!rawLegacy || typeof rawLegacy !== 'object') return []
  const migrations = []
  for (const [key, entry] of Object.entries(rawLegacy)) {
    if (!entry || typeof entry !== 'object') continue
    migrations.push({
      legacyWorkflowId: String(entry.workflowId ?? key),
      canonicalWorkflowId: String(entry.canonicalWorkflowId ?? ''),
      canonicalMetricId: String(entry.canonicalMetricId ?? ''),
      unit: String(entry.unit ?? ''),
      ...(entry.unitLabel ? { unitLabel: String(entry.unitLabel) } : {}),
      ...(entry.sinceVersion ? { sinceVersion: String(entry.sinceVersion) } : {}),
    })
  }
  migrations.sort((a, b) => a.legacyWorkflowId.localeCompare(b.legacyWorkflowId))
  return migrations
}

function locateWorkflowDefinitions(extensionRoot, workflowIds, guard) {
  const locators = {}
  const candidates = [
    {
      repoRelativePath: 'patmail-extension/src/workflow/registry/metadata.ts',
      abs: join(extensionRoot, 'src', 'workflow', 'registry', 'metadata.ts'),
      objectName: 'SYSTEM_METADATA',
    },
    {
      repoRelativePath: 'patmail-extension/src/workflow/registry/presentation.ts',
      abs: join(extensionRoot, 'src', 'workflow', 'registry', 'presentation.ts'),
      objectName: null,
    },
    {
      repoRelativePath: 'patmail-extension/src/workflow/catalog.ts',
      abs: join(extensionRoot, 'src', 'workflow', 'catalog.ts'),
      objectName: null,
    },
    {
      repoRelativePath: 'patmail-extension/src/workflow/registry/registry.ts',
      abs: join(extensionRoot, 'src', 'workflow', 'registry', 'registry.ts'),
      objectName: null,
    },
  ]

  const remaining = new Set(workflowIds)
  for (const cand of candidates) {
    if (remaining.size === 0) continue
    const text = readAllowedMetadataFile(guard, cand.abs, 'workflow-locator', {
      required: false,
      rejectUntracked: false,
    })
    if (text === null) continue
    const sf = ts.createSourceFile(cand.repoRelativePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const walk = node => {
      if (cand.objectName) {
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === cand.objectName &&
          node.initializer &&
          ts.isObjectLiteralExpression(node.initializer)
        ) {
          for (const prop of node.initializer.properties) {
            if (!ts.isPropertyAssignment(prop)) continue
            const key = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : null
            if (key && remaining.has(key)) {
              const line = sf.getLineAndCharacterOfPosition(prop.name.getStart(sf)).line + 1
              locators[key] = { repoRelativePath: cand.repoRelativePath, lineStart: line, lineEnd: line }
              remaining.delete(key)
            }
          }
        }
      } else if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'id' &&
        ts.isStringLiteralLike(node.initializer) &&
        remaining.has(node.initializer.text)
      ) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        locators[node.initializer.text] = { repoRelativePath: cand.repoRelativePath, lineStart: line, lineEnd: line }
        remaining.delete(node.initializer.text)
      }
      ts.forEachChild(node, walk)
    }
    walk(sf)
  }
  return locators
}

function locateCapabilityDefinitions(extensionRoot, capabilityIds, guard) {
  const locators = {}
  const repoRelativePath = 'patmail-extension/src/workflow/capabilities/registry.ts'
  const abs = join(extensionRoot, 'src', 'workflow', 'capabilities', 'registry.ts')
  const remaining = new Set(capabilityIds)
  const text = readAllowedMetadataFile(guard, abs, 'capability-locator', {
    required: false,
    rejectUntracked: false,
  })
  if (text === null) return locators
  const sf = ts.createSourceFile(repoRelativePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const walk = node => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'id' &&
      ts.isStringLiteralLike(node.initializer) &&
      remaining.has(node.initializer.text)
    ) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      locators[node.initializer.text] = { repoRelativePath, lineStart: line, lineEnd: line }
      remaining.delete(node.initializer.text)
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return locators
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
  const legacyWorkflowMigrations = extractLegacyWorkflowMigrations(measurementCatalog)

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
    legacyWorkflowMigrations,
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
    const reconciliation = buildReconciliation(workflows, capabilities, catalog)
    return {
      workflows,
      capabilities,
      measurementCatalog: catalog,
      measurementCatalogRaw: catalog ? JSON.stringify(catalog, null, 2) : '',
      catalogDigest: catalog?.contentDigest ?? sha256Hex(canonicalJson(workflows)),
      toolPageMap: fx.toolPageMap ?? {},
      workflowLocators: {},
      capabilityLocators: {},
      legacyWorkflowMigrations: reconciliation.legacyWorkflowMigrations,
      reconciliation,
      metadataSource: 'fixture',
    }
  }

  const inventory = options.inventory ?? scanRepositoryInventory(repoRoot, options)
  const guard = createMetadataBoundaryGuard(repoRoot, inventory)

  const catalogPath = join(repoRoot, 'patmail-telemetry-server', 'app', 'catalog', 'measurement-catalog.json')
  const measurementCatalogRaw =
    readAllowedMetadataFile(guard, catalogPath, 'measurement-catalog', {
      required: false,
      rejectUntracked: true,
    }) ?? ''
  const measurementCatalog = measurementCatalogRaw ? JSON.parse(measurementCatalogRaw) : null

  const ssrEntries = [
    'src/workflow/registry/registry.ts',
    'src/workflow/capabilities/registry.ts',
    'src/telemetry/discovery/plan-builder.ts',
  ]
  for (const entry of ssrEntries) {
    assertAllowedMetadataPath(guard, join(extensionRoot, entry), 'ssr-entry', {
      required: true,
      rejectUntracked: true,
    })
  }

  const server = await createServer({
    root: extensionRoot,
    configFile: false,
    logLevel: 'silent',
    plugins: [createSsrBoundaryGuardPlugin(guard)],
    server: { middlewareMode: true, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true },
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

    const workflowLocators = locateWorkflowDefinitions(extensionRoot, workflows.map(w => w.id), guard)
    const capabilityLocators = locateCapabilityDefinitions(extensionRoot, capabilities.map(c => c.id), guard)
    const reconciliation = buildReconciliation(workflows, capabilities, measurementCatalog)

    return {
      workflows,
      capabilities,
      measurementCatalog,
      measurementCatalogRaw,
      catalogDigest: measurementCatalog?.contentDigest ?? sha256Hex(canonicalJson(workflows)),
      toolPageMap: {},
      workflowLocators,
      capabilityLocators,
      legacyWorkflowMigrations: reconciliation.legacyWorkflowMigrations,
      reconciliation,
      metadataSource: 'vite-ssr',
    }
  } finally {
    await server.close()
  }
}
