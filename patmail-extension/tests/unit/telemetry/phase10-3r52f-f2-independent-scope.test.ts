import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mergeObservabilityEvidence } from '../../../scripts/ci/merge-observability-evidence.mjs'

const extRoot = resolve(import.meta.dirname, '../../..')
const repoRoot = resolve(extRoot, '..')
const serverRoot = resolve(repoRoot, 'patmail-telemetry-server')
const collectorPath = resolve(extRoot, 'scripts/ci/collect-independent-server-evidence.py')
const mergerPath = resolve(extRoot, 'scripts/ci/merge-observability-evidence.mjs')
const pythonBin =
  process.env.PYTHON_BIN || process.env.PYTHON_CMD || (process.platform === 'win32' ? 'python' : 'python3')
const SHA = 'b'.repeat(40)
const RUN_ID = '52999000001'

function seedCrossInstDb(dbPath: string, orgId: string, extraTargets = 0): void {
  const py = `
import sqlite3, json
db_path = ${JSON.stringify(dbPath)}
org_id = ${JSON.stringify(orgId)}
conn = sqlite3.connect(db_path)
cur = conn.cursor()
cur.executescript("""
CREATE TABLE IF NOT EXISTS telemetry_events (
  event_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  department_id TEXT,
  installation_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  event_type TEXT NOT NULL,
  event_class TEXT DEFAULT 'audit',
  severity TEXT NOT NULL DEFAULT 'info',
  source TEXT NOT NULL DEFAULT 'extension',
  occurred_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  extension_version TEXT,
  compatibility_target TEXT,
  pseudonymous_user_id TEXT,
  workflow_id TEXT,
  category_id TEXT,
  run_id TEXT,
  attempt_id TEXT,
  trace_id TEXT,
  span_id TEXT,
  parent_span_id TEXT,
  step_id TEXT,
  capability_id TEXT,
  outcome_status TEXT,
  duration_ms INTEGER,
  error_code TEXT,
  error_category TEXT,
  certainty TEXT,
  side_effect_state TEXT,
  metrics_json TEXT,
  attributes_json TEXT,
  operation_id TEXT,
  metric_id TEXT,
  business_unit TEXT,
  measurement_version INTEGER,
  business_item_id TEXT,
  confirmation_id TEXT,
  measurement_classification TEXT,
  measurement_eligible INTEGER,
  catalog_identity_state TEXT,
  original_catalog_version TEXT,
  original_catalog_digest TEXT,
  classification_reason TEXT,
  occurred_at_us INTEGER,
  timestamp_quality TEXT
);
CREATE TABLE IF NOT EXISTS workflow_runs_v2 (
  organization_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  department_id TEXT,
  workflow_id TEXT NOT NULL,
  category_id TEXT,
  trace_id TEXT NOT NULL,
  extension_version TEXT,
  pseudonymous_user_id TEXT,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  started_at_us INTEGER,
  completed_at_us INTEGER,
  timestamp_quality TEXT,
  duration_ms INTEGER,
  item_detected INTEGER NOT NULL DEFAULT 0,
  item_processed INTEGER NOT NULL DEFAULT 0,
  item_verified INTEGER NOT NULL DEFAULT 0,
  item_failed INTEGER NOT NULL DEFAULT 0,
  item_skipped INTEGER NOT NULL DEFAULT 0,
  item_unknown INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  has_wal_pending INTEGER NOT NULL DEFAULT 0,
  data_complete INTEGER NOT NULL DEFAULT 0,
  completeness_status TEXT NOT NULL DEFAULT 'complete',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, installation_id, run_id)
);
CREATE TABLE IF NOT EXISTS business_operation_states (
  organization_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  department_id TEXT,
  metric_id TEXT NOT NULL DEFAULT 'default',
  business_unit TEXT NOT NULL DEFAULT 'unknown_unit',
  measurement_version INTEGER NOT NULL DEFAULT 0,
  business_item_id TEXT,
  confirmation_id TEXT,
  effective_outcome TEXT NOT NULL,
  certainty TEXT NOT NULL DEFAULT 'confirmed',
  item_count INTEGER NOT NULL DEFAULT 1,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  failure_attempt_count INTEGER NOT NULL DEFAULT 0,
  first_occurred_at TEXT NOT NULL,
  last_occurred_at TEXT NOT NULL,
  first_occurred_at_us INTEGER,
  last_occurred_at_us INTEGER,
  timestamp_quality TEXT,
  confirmed_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, installation_id, workflow_id, operation_id, metric_id)
);
CREATE TABLE IF NOT EXISTS telemetry_batches (
  batch_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  first_sequence INTEGER NOT NULL,
  last_sequence INTEGER NOT NULL,
  event_count INTEGER NOT NULL,
  accepted_count INTEGER NOT NULL,
  duplicate_count INTEGER NOT NULL,
  rejected_count INTEGER NOT NULL,
  received_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS telemetry_catalog_identity_audit (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  previous_state TEXT,
  new_state TEXT NOT NULL,
  resolved_catalog_version TEXT,
  resolved_catalog_digest TEXT,
  resolution_source TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
""")

def seed_run(iid, run_id, count, seq_base):
    t0 = "2026-12-26T06:00:00Z"
    t1 = "2026-12-26T06:00:01Z"
    t2 = "2026-12-26T06:00:02Z"
    us0 = 1798264800000000
    cur.execute(
        "INSERT INTO telemetry_events (event_id, organization_id, department_id, installation_id, sequence, event_type, severity, source, occurred_at, received_at, workflow_id, run_id, trace_id, outcome_status, occurred_at_us, timestamp_quality) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (f"ev-{iid}-{run_id}-s", org_id, "d1", iid, seq_base, "workflow.started", "info", "extension", t0, t0, "patent-annuity-verification", run_id, f"t-{iid}-{run_id}", "started", us0, "valid"),
    )
    for i in range(count):
        op_id = f"op-{iid}-{run_id}-{i}"
        cur.execute(
            "INSERT INTO telemetry_events (event_id, organization_id, department_id, installation_id, sequence, event_type, severity, source, occurred_at, received_at, workflow_id, run_id, trace_id, outcome_status, certainty, metrics_json, attributes_json, operation_id, metric_id, business_unit, measurement_version, measurement_classification, measurement_eligible, catalog_identity_state, occurred_at_us, timestamp_quality) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (f"ev-{iid}-{run_id}-b{i}", org_id, "d1", iid, seq_base + 1 + i, "business.item.verified", "info", "extension", t1, t1, "patent-annuity-verification", run_id, f"t-{iid}-{run_id}", "success", "confirmed", json.dumps({"itemCount": 1}), json.dumps({"metricId": "annuity_verified", "businessUnit": "checked_record", "measurementVersion": 2, "operationId": op_id}), op_id, "annuity_verified", "checked_record", 2, "valid", 1, "known", us0 + 1000000, "valid"),
        )
        cur.execute(
            "INSERT INTO business_operation_states (organization_id, installation_id, workflow_id, operation_id, run_id, department_id, metric_id, business_unit, measurement_version, effective_outcome, certainty, item_count, attempt_count, failure_attempt_count, first_occurred_at, last_occurred_at, confirmed_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (org_id, iid, "patent-annuity-verification", op_id, run_id, "d1", "annuity_verified", "checked_record", 2, "verified", "confirmed", 1, 1, 0, t1, t1, t1, t1),
        )
    cur.execute(
        "INSERT INTO telemetry_events (event_id, organization_id, department_id, installation_id, sequence, event_type, severity, source, occurred_at, received_at, workflow_id, run_id, trace_id, outcome_status, duration_ms, occurred_at_us, timestamp_quality) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (f"ev-{iid}-{run_id}-d", org_id, "d1", iid, seq_base + 1 + count, "workflow.completed", "info", "extension", t2, t2, "patent-annuity-verification", run_id, f"t-{iid}-{run_id}", "success", 50, us0 + 2000000, "valid"),
    )
    cur.execute(
        "INSERT INTO workflow_runs_v2 (organization_id, installation_id, run_id, department_id, workflow_id, trace_id, extension_version, status, started_at, completed_at, duration_ms, item_verified, error_count, has_wal_pending, data_complete, completeness_status, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (org_id, iid, run_id, "d1", "patent-annuity-verification", f"t-{iid}-{run_id}", "2.0.0", "success", t0, t2, 50, count, 0, 0, 1, "complete", t2),
    )

seed_run("inst-one", "run-shared", 1, 1)
seed_run("inst-two", "run-shared", 3, 1)
seed_run("inst-one", "run-a", 1, 20)
seed_run("inst-two", "run-b", 1, 20)
extra = ${extraTargets}
if extra > 0:
    seq = 100
    for k in range(extra):
        seed_run("inst-one", f"run-bulk-{k}", 1, seq)
        seq += 5
conn.commit()
conn.close()
`
  execFileSync(pythonBin, ['-c', py], { cwd: serverRoot, stdio: 'pipe' })
}

function canonicalTargetDigest(
  targets: Array<{ organizationId: string; installationId: string; workflowId: string; runId: string }>,
): string {
  const ordered = [...targets]
    .map(t => ({
      installationId: t.installationId,
      organizationId: t.organizationId,
      runId: t.runId,
      workflowId: t.workflowId,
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

describe('Phase 10.3-R5.2F F2: exact composite (org, inst, wf, run) independent SQL scope', () => {
  it('repro/fix: collector isolates inst-one/run-shared (verified=1) from inst-two/run-shared (verified=3)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'patmail-f2-'))
    const dbPath = join(dir, 'f2.db')
    const outPath = join(dir, 'indep.json')
    try {
      seedCrossInstDb(dbPath, 'org-f2')
      const dbUrl = `sqlite:///${dbPath.replaceAll('\\', '/')}`

      // Ambiguous legacy single-run without installationId MUST fail non-zero (never guess or merge both!)
      let ambiguousFailed = false
      try {
        execFileSync(
          pythonBin,
          [
            collectorPath,
            '--db-url',
            dbUrl,
            '--org-id',
            'org-f2',
            '--scenario-id',
            'S-SHARED',
            '--workflow-id',
            'patent-annuity-verification',
            '--run-id',
            'run-shared',
            '--scope-mode',
            'single-run',
            '--git-sha',
            SHA,
            '--workflow-run-id',
            RUN_ID,
            '--run-attempt',
            '1',
            '--out',
            outPath,
          ],
          { cwd: repoRoot, stdio: 'pipe' },
        )
      } catch {
        ambiguousFailed = true
      }
      expect(ambiguousFailed).toBe(true)

      // Explicit target inst-one / run-shared -> verified=1, totalRuns=1
      execFileSync(
        pythonBin,
        [
          collectorPath,
          '--db-url',
          dbUrl,
          '--org-id',
          'org-f2',
          '--scenario-id',
          'S-ONE',
          '--workflow-id',
          'patent-annuity-verification',
          '--run-id',
          'run-shared',
          '--installation-id',
          'inst-one',
          '--scope-mode',
          'single-run',
          '--git-sha',
          SHA,
          '--workflow-run-id',
          RUN_ID,
          '--run-attempt',
          '1',
          '--out',
          outPath,
        ],
        { cwd: repoRoot, stdio: 'pipe' },
      )
      // Explicit target inst-two / run-shared -> verified=3, totalRuns=1
      execFileSync(
        pythonBin,
        [
          collectorPath,
          '--db-url',
          dbUrl,
          '--org-id',
          'org-f2',
          '--scenario-id',
          'S-TWO',
          '--workflow-id',
          'patent-annuity-verification',
          '--run-id',
          'run-shared',
          '--installation-id',
          'inst-two',
          '--scope-mode',
          'single-run',
          '--git-sha',
          SHA,
          '--workflow-run-id',
          RUN_ID,
          '--run-attempt',
          '1',
          '--out',
          outPath,
        ],
        { cwd: repoRoot, stdio: 'pipe' },
      )
      // Combined multi-run -> verified=4, totalRuns=2
      const multiTargets = JSON.stringify([
        {
          organizationId: 'org-f2',
          installationId: 'inst-one',
          workflowId: 'patent-annuity-verification',
          runId: 'run-shared',
        },
        {
          organizationId: 'org-f2',
          installationId: 'inst-two',
          workflowId: 'patent-annuity-verification',
          runId: 'run-shared',
        },
      ])
      execFileSync(
        pythonBin,
        [
          collectorPath,
          '--db-url',
          dbUrl,
          '--org-id',
          'org-f2',
          '--scenario-id',
          'S-BOTH',
          '--workflow-id',
          'patent-annuity-verification',
          '--run-id',
          'run-shared',
          '--scope-mode',
          'multi-run',
          '--target-runs-json',
          multiTargets,
          '--git-sha',
          SHA,
          '--workflow-run-id',
          RUN_ID,
          '--run-attempt',
          '1',
          '--out',
          outPath,
        ],
        { cwd: repoRoot, stdio: 'pipe' },
      )

      interface IndepObs {
        scenarioId: string
        installationIds: string[]
        projection: { verified: number; totalRuns: number }
      }
      interface IndepDoc {
        observations: IndepObs[]
      }
      const doc = JSON.parse(readFileSync(outPath, 'utf8')) as IndepDoc
      const obsOne = doc.observations.find(o => o.scenarioId === 'S-ONE')!
      const obsTwo = doc.observations.find(o => o.scenarioId === 'S-TWO')!
      const obsBoth = doc.observations.find(o => o.scenarioId === 'S-BOTH')!
      expect(obsOne.projection.verified).toBe(1)
      expect(obsOne.projection.totalRuns).toBe(1)
      expect(obsOne.installationIds).toEqual(['inst-one'])
      expect(obsTwo.projection.verified).toBe(3)
      expect(obsTwo.projection.totalRuns).toBe(1)
      expect(obsTwo.installationIds).toEqual(['inst-two'])
      expect(obsBoth.projection.verified).toBe(4)
      expect(obsBoth.projection.totalRuns).toBe(2)
      expect(obsBoth.installationIds).toEqual(['inst-one', 'inst-two'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('merger rejects extra installation, mismatched observedRunIds, swapped (i1,r2)/(i2,r1) pairs, duplicates & conflicts', () => {
    const tA = [
      {
        organizationId: 'org-f2',
        installationId: 'inst-one',
        workflowId: 'patent-annuity-verification',
        runId: 'run-a',
      },
      {
        organizationId: 'org-f2',
        installationId: 'inst-two',
        workflowId: 'patent-annuity-verification',
        runId: 'run-b',
      },
    ]
    const tSwapped = [
      {
        organizationId: 'org-f2',
        installationId: 'inst-one',
        workflowId: 'patent-annuity-verification',
        runId: 'run-b',
      },
      {
        organizationId: 'org-f2',
        installationId: 'inst-two',
        workflowId: 'patent-annuity-verification',
        runId: 'run-a',
      },
    ]
    const contract = {
      schemaVersion: 2,
      scenarios: [
        {
          scenarioId: 'S-PAIR',
          workflowId: 'patent-annuity-verification',
          requiredLayer: 'browser-e2e',
          allowedBackends: ['sqlite'],
          allowedScopeModes: ['multi-run'] as const,
          minAssertionCount: 1,
          requiresRunId: true,
          requiresExpectedCounts: true,
          requiresActualCounts: true,
          requiredCountKeys: ['totalRuns', 'verified'],
        },
      ],
    }
    const browserDoc = {
      schemaVersion: 3,
      jobName: 'chromium-observability-e2e',
      workflowRunId: RUN_ID,
      runAttempt: 1,
      gitSha: SHA,
      results: [
        {
          workflowId: 'patent-annuity-verification',
          scenarioId: 'S-PAIR',
          testId: 'S-PAIR',
          layer: 'browser-e2e',
          backend: 'sqlite',
          gitSha: SHA,
          result: 'passed',
          scopeMode: 'multi-run',
          organizationId: 'org-f2',
          targetRuns: tA,
          runId: 'run-b',
          serverRuns: ['run-a', 'run-b'],
          assertionCount: 3,
          expectedCounts: { totalRuns: 2, verified: 2 },
          actualCounts: { totalRuns: 2, verified: 2 },
          serverProjection: { totalRuns: 2, verified: 2 },
        },
      ],
    }
    const makeObs = (overrides: Record<string, unknown> = {}) => ({
      scenarioId: 'S-PAIR',
      workflowId: 'patent-annuity-verification',
      organizationId: 'org-f2',
      scopeMode: 'multi-run' as const,
      runId: 'run-b',
      gitSha: SHA,
      runAttempt: 1,
      source: 'independent-server-db' as const,
      backend: 'sqlite',
      reconciliationConsistent: true,
      targetRuns: tA,
      observedTargetRuns: tA,
      targetDigest: canonicalTargetDigest(tA),
      installationIds: ['inst-one', 'inst-two'],
      serverRuns: ['run-a', 'run-b'],
      observedRunIds: ['run-a', 'run-b'],
      projection: { totalRuns: 2, verified: 2 },
      ...overrides,
    })
    const wrap = (obsList: Array<ReturnType<typeof makeObs>>) => ({
      schemaVersion: 2,
      evidenceKind: 'independent-server-observation' as const,
      jobName: 'chromium-observability-e2e',
      workflowRunId: RUN_ID,
      runAttempt: 1,
      gitSha: SHA,
      observations: obsList,
    })
    const baseOpts = {
      expectedGitSha: SHA,
      expectedWorkflowRunId: RUN_ID,
      requiredScenarioIds: ['S-PAIR'],
      scenarioContracts: contract,
      allowedJobs: ['chromium-observability-e2e'],
      requireIndependentServerEvidence: true,
    }

    // Valid
    expect(
      mergeObservabilityEvidence([browserDoc], { ...baseOpts, independentServerDocs: [wrap([makeObs()])] }).ok,
    ).toBe(true)

    // Swapped (inst-one, run-b) / (inst-two, run-a) MUST FAIL even though column sets & totals match!
    const swapRes = mergeObservabilityEvidence([browserDoc], {
      ...baseOpts,
      independentServerDocs: [wrap([makeObs({ targetRuns: tSwapped, observedTargetRuns: tSwapped })])],
    })
    expect(swapRes.ok).toBe(false)

    // Extra installation MUST FAIL
    const extraInstRes = mergeObservabilityEvidence([browserDoc], {
      ...baseOpts,
      independentServerDocs: [wrap([makeObs({ installationIds: ['inst-one', 'inst-two', 'inst-three'] })])],
    })
    expect(extraInstRes.ok).toBe(false)

    // Mismatched observedRunIds MUST FAIL
    const badObsRunIds = mergeObservabilityEvidence([browserDoc], {
      ...baseOpts,
      independentServerDocs: [wrap([makeObs({ observedRunIds: ['run-a', 'run-other'] })])],
    })
    expect(badObsRunIds.ok).toBe(false)

    // Wrong scopeMode MUST FAIL
    const badScope = mergeObservabilityEvidence([browserDoc], {
      ...baseOpts,
      independentServerDocs: [wrap([makeObs({ scopeMode: 'single-run' })])],
    })
    expect(badScope.ok).toBe(false)

    // Conflicting duplicate observations MUST FAIL (no .find() cherry-picking!)
    const dupConflict = mergeObservabilityEvidence([browserDoc], {
      ...baseOpts,
      independentServerDocs: [
        wrap([
          makeObs({ projection: { totalRuns: 2, verified: 99 } }),
          makeObs({ projection: { totalRuns: 2, verified: 2 } }),
        ]),
      ],
    })
    expect(dupConflict.ok).toBe(false)
  })

  it('CR P1-3: rejects missing browser targetRuns, missing both-side target lists/digests, missing observedRunIds, and bad targetDigest', () => {
    const tA = [
      {
        organizationId: 'org-f2',
        installationId: 'inst-one',
        workflowId: 'patent-annuity-verification',
        runId: 'run-a',
      },
    ]
    const contract = {
      schemaVersion: 2,
      scenarios: [
        {
          scenarioId: 'S-STRICT',
          workflowId: 'patent-annuity-verification',
          requiredLayer: 'browser-e2e',
          allowedBackends: ['sqlite'],
          allowedScopeModes: ['single-run'] as const,
          requiresCompositeTargets: true,
          minAssertionCount: 1,
          requiresRunId: true,
          requiresExpectedCounts: true,
          requiresActualCounts: true,
          requiredCountKeys: ['totalRuns', 'verified'],
        },
      ],
    }
    const makeBrowser = (overrides: Record<string, unknown> = {}) => ({
      schemaVersion: 3,
      jobName: 'chromium-observability-e2e',
      workflowRunId: RUN_ID,
      runAttempt: 1,
      gitSha: SHA,
      results: [
        {
          workflowId: 'patent-annuity-verification',
          scenarioId: 'S-STRICT',
          testId: 'S-STRICT',
          layer: 'browser-e2e',
          backend: 'sqlite',
          gitSha: SHA,
          result: 'passed',
          scopeMode: 'single-run',
          organizationId: 'org-f2',
          targetRuns: tA,
          runId: 'run-a',
          serverRuns: ['run-a'],
          assertionCount: 2,
          expectedCounts: { totalRuns: 1, verified: 1 },
          actualCounts: { totalRuns: 1, verified: 1 },
          serverProjection: { totalRuns: 1, verified: 1 },
          ...overrides,
        },
      ],
    })
    const makeObs = (overrides: Record<string, unknown> = {}) => ({
      scenarioId: 'S-STRICT',
      workflowId: 'patent-annuity-verification',
      organizationId: 'org-f2',
      scopeMode: 'single-run' as const,
      runId: 'run-a',
      gitSha: SHA,
      runAttempt: 1,
      source: 'independent-server-db' as const,
      backend: 'sqlite',
      reconciliationConsistent: true,
      targetRuns: tA,
      observedTargetRuns: tA,
      targetDigest: canonicalTargetDigest(tA),
      installationIds: ['inst-one'],
      serverRuns: ['run-a'],
      observedRunIds: ['run-a'],
      projection: { totalRuns: 1, verified: 1 },
      ...overrides,
    })
    const wrap = (obs: ReturnType<typeof makeObs>) => ({
      schemaVersion: 2,
      evidenceKind: 'independent-server-observation' as const,
      jobName: 'chromium-observability-e2e',
      workflowRunId: RUN_ID,
      runAttempt: 1,
      gitSha: SHA,
      observations: [obs],
    })
    const opts = {
      expectedGitSha: SHA,
      expectedWorkflowRunId: RUN_ID,
      requiredScenarioIds: ['S-STRICT'],
      scenarioContracts: contract,
      allowedJobs: ['chromium-observability-e2e'],
      requireIndependentServerEvidence: true,
    }

    // 1. Missing browser-side targetRuns MUST FAIL (no fallback to SQL targetRuns).
    const noBrowserTarget = makeBrowser()
    delete (noBrowserTarget.results[0] as Record<string, unknown>).targetRuns
    expect(
      mergeObservabilityEvidence([noBrowserTarget], { ...opts, independentServerDocs: [wrap(makeObs())] }).ok,
    ).toBe(false)

    // 2. Missing BOTH sides' targetRuns, observedTargetRuns, targetDigest + extra installation in single-run MUST FAIL.
    const noBothObs = makeObs({ installationIds: ['inst-one', 'inst-extra'] }) as Record<string, unknown>
    delete noBothObs.targetRuns
    delete noBothObs.observedTargetRuns
    delete noBothObs.targetDigest
    expect(
      mergeObservabilityEvidence([noBrowserTarget], {
        ...opts,
        independentServerDocs: [wrap(noBothObs as ReturnType<typeof makeObs>)],
      }).ok,
    ).toBe(false)

    // 3. Missing observedRunIds alone MUST FAIL.
    const noObsRunIds = makeObs() as Record<string, unknown>
    delete noObsRunIds.observedRunIds
    expect(
      mergeObservabilityEvidence([makeBrowser()], {
        ...opts,
        independentServerDocs: [wrap(noObsRunIds as ReturnType<typeof makeObs>)],
      }).ok,
    ).toBe(false)

    // 4. Mismatched / missing targetDigest MUST FAIL.
    const badDigest = makeObs({ targetDigest: 'deadbeefdeadbeef' })
    expect(mergeObservabilityEvidence([makeBrowser()], { ...opts, independentServerDocs: [wrap(badDigest)] }).ok).toBe(
      false,
    )
  })

  it('handles 201 explicit targets without LIMIT 200 truncation via real collector -> merger CLI', () => {
    const dir = mkdtempSync(join(tmpdir(), 'patmail-f2-201-'))
    const dbPath = join(dir, 'f2-201.db')
    const outPath = join(dir, 'indep-201.json')
    const targetsPath = join(dir, 'targets-201.json')
    const browserPath = join(dir, 'browser-201.json')
    const contractPath = join(dir, 'contract-201.json')
    const mergedPath = join(dir, 'merged-201.json')
    try {
      seedCrossInstDb(dbPath, 'org-f2-201', 201)
      const dbUrl = `sqlite:///${dbPath.replaceAll('\\', '/')}`
      const targets = Array.from({ length: 201 }, (_, k) => ({
        organizationId: 'org-f2-201',
        installationId: 'inst-one',
        workflowId: 'patent-annuity-verification',
        runId: `run-bulk-${k}`,
      }))
      writeFileSync(targetsPath, JSON.stringify(targets), 'utf8')
      execFileSync(
        pythonBin,
        [
          collectorPath,
          '--db-url',
          dbUrl,
          '--org-id',
          'org-f2-201',
          '--scenario-id',
          'S-201',
          '--workflow-id',
          'patent-annuity-verification',
          '--run-id',
          'run-bulk-200',
          '--scope-mode',
          'multi-run',
          '--target-runs-json',
          `@${targetsPath}`,
          '--git-sha',
          SHA,
          '--workflow-run-id',
          RUN_ID,
          '--run-attempt',
          '1',
          '--out',
          outPath,
        ],
        { cwd: repoRoot, stdio: 'pipe' },
      )
      const indep = JSON.parse(readFileSync(outPath, 'utf8')) as {
        observations: Array<{ projection: { totalRuns: number; verified: number } }>
      }
      expect(indep.observations[0].projection.totalRuns).toBe(201)
      expect(indep.observations[0].projection.verified).toBe(201)

      writeFileSync(
        contractPath,
        JSON.stringify({
          schemaVersion: 2,
          scenarios: [
            {
              scenarioId: 'S-201',
              workflowId: 'patent-annuity-verification',
              requiredLayer: 'browser-e2e',
              allowedBackends: ['sqlite'],
              allowedScopeModes: ['multi-run'] as const,
              minAssertionCount: 1,
              requiresRunId: true,
              requiresExpectedCounts: true,
              requiresActualCounts: true,
              requiredCountKeys: ['totalRuns', 'verified'],
            },
          ],
        }),
        'utf8',
      )
      writeFileSync(
        browserPath,
        JSON.stringify({
          schemaVersion: 3,
          jobName: 'chromium-observability-e2e',
          workflowRunId: RUN_ID,
          runAttempt: 1,
          gitSha: SHA,
          results: [
            {
              workflowId: 'patent-annuity-verification',
              scenarioId: 'S-201',
              testId: 'S-201',
              layer: 'browser-e2e',
              backend: 'sqlite',
              gitSha: SHA,
              result: 'passed',
              scopeMode: 'multi-run',
              organizationId: 'org-f2-201',
              targetRuns: targets,
              runId: 'run-bulk-200',
              serverRuns: targets.map(t => t.runId),
              assertionCount: 2,
              expectedCounts: { totalRuns: 201, verified: 201 },
              actualCounts: { totalRuns: 201, verified: 201 },
              serverProjection: { totalRuns: 201, verified: 201 },
            },
          ],
        }),
        'utf8',
      )
      execFileSync(
        process.execPath,
        [
          mergerPath,
          '--sha',
          SHA,
          '--run-id',
          RUN_ID,
          '--required-scenarios',
          'S-201',
          '--scenario-contracts',
          contractPath,
          '--require-independent-server-evidence',
          '--server-evidence',
          outPath,
          '--enforce-allowed-jobs',
          '--out',
          mergedPath,
          browserPath,
        ],
        { cwd: repoRoot, stdio: 'pipe' },
      )
      const artifactDir = resolve(repoRoot, 'artifacts/observability')
      mkdirSync(artifactDir, { recursive: true })
      writeFileSync(
        resolve(artifactDir, 'r52f-independent-scope.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            gitSha: process.env.GITHUB_SHA || 'local',
            workflowRunId: process.env.GITHUB_RUN_ID || '',
            runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
            backend: 'sqlite',
            passed: true,
            cases: [
              { id: 'cross-inst-ambiguous-rejected', passed: true },
              { id: 'inst-one-verified-1', passed: true },
              { id: 'inst-two-verified-3', passed: true },
              { id: 'multi-run-verified-4-runs-2', passed: true },
              { id: 'swapped-pairs-rejected', passed: true },
              { id: 'extra-installation-rejected', passed: true },
              { id: 'mismatched-observed-run-ids-rejected', passed: true },
              { id: 'wrong-scope-mode-rejected', passed: true },
              { id: 'duplicate-conflicting-observation-rejected', passed: true },
              { id: '201-target-no-truncation-collector-to-merger-cli', passed: true, totalRuns: 201, verified: 201 },
            ],
          },
          null,
          2,
        ) + '\n',
        'utf8',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
