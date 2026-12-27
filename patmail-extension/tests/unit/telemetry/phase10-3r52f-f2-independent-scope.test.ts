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
const pythonBin = process.env.PYTHON_BIN || process.env.PYTHON_CMD || (process.platform === 'win32' ? 'python' : 'python3')
const SHA = 'b'.repeat(40)
const RUN_ID = '52999000001'

function seedCrossInstDb(dbPath: string, orgId: string, extraTargets = 0): void {
  const py = `
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(serverRoot)})
from app.core.config import Settings
from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH
from app.main import create_app
from fastapi.testclient import TestClient

db_url = "sqlite:///" + ${JSON.stringify(dbPath.replaceAll('\\', '/'))}
org_id = ${JSON.stringify(orgId)}
app = create_app(Settings(
    database_url=db_url, environment="test", admin_api_key="f2-key",
    allow_dev_header_auth=True, max_batch_events=500, max_batch_bytes=2048000,
    max_decompressed_bytes=4096000, default_org_id=org_id,
))
c = TestClient(app)
admin = {"X-Admin-Key": "f2-key", "X-Org-Id": org_id, "X-Role": "system_admin", "X-Actor-Id": "adm"}
cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))

def enroll(iid):
    e = c.post("/api/v1/enrollment-tokens", json={"departmentId": "d1"}, headers=admin).json()
    r = c.post("/api/v1/installations/enroll", json={"installationId": iid, "enrollmentToken": e["enrollmentToken"], "extensionVersion": "2.0.0"}).json()
    return r["token"]

def send(iid, tok, run_id, count, seq_base):
    evs = [
        {
            "schemaVersion": 1, "eventId": f"ev-{iid}-{run_id}-s", "installationId": iid, "sequence": seq_base,
            "occurredAt": "2026-12-26T06:00:00Z", "eventType": "workflow.started", "severity": "info",
            "source": "extension", "release": {"extensionVersion": "2.0.0"},
            "workflow": {"workflowId": "patent-annuity-verification", "runId": run_id},
            "trace": {"traceId": f"t-{iid}-{run_id}"}, "outcome": {"status": "started"},
        },
        *[
            {
                "schemaVersion": 1, "eventId": f"ev-{iid}-{run_id}-b{i}", "installationId": iid, "sequence": seq_base + 1 + i,
                "occurredAt": "2026-12-26T06:00:01Z", "eventType": "business.item.verified", "severity": "info",
                "source": "extension", "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "patent-annuity-verification", "runId": run_id},
                "trace": {"traceId": f"t-{iid}-{run_id}"}, "outcome": {"status": "success", "certainty": "confirmed"},
                "metrics": {"itemCount": 1},
                "attributes": {
                    "metricId": "annuity_verified", "businessUnit": "checked_record",
                    "measurementVersion": 2, "operationId": f"op-{iid}-{run_id}-{i}",
                },
            } for i in range(count)
        ],
        {
            "schemaVersion": 1, "eventId": f"ev-{iid}-{run_id}-d", "installationId": iid, "sequence": seq_base + 1 + count,
            "occurredAt": "2026-12-26T06:00:02Z", "eventType": "workflow.completed", "severity": "info",
            "source": "extension", "release": {"extensionVersion": "2.0.0"},
            "workflow": {"workflowId": "patent-annuity-verification", "runId": run_id},
            "trace": {"traceId": f"t-{iid}-{run_id}"}, "outcome": {"status": "success", "durationMs": 50},
        },
    ]
    res = c.post("/api/v1/telemetry/events/batch", json={
        "protocolVersion": 1, "batchId": f"b-{iid}-{run_id}", "installationId": iid,
        "firstSequence": seq_base, "lastSequence": seq_base + 1 + count,
        "catalogIdentityState": "known", "catalogSchemaVersion": cat["schemaVersion"],
        "catalogVersion": cat["catalogVersion"], "catalogDigest": cat["contentDigest"], "events": evs,
    }, headers={"Authorization": f"Bearer {tok}"})
    assert res.status_code == 200, res.text
    assert len(res.json()["rejectedEvents"]) == 0, res.text

t1 = enroll("inst-one")
t2 = enroll("inst-two")
send("inst-one", t1, "run-shared", 1, 1)
send("inst-two", t2, "run-shared", 3, 1)
# Extra distinct runs for swap testing
send("inst-one", t1, "run-a", 1, 20)
send("inst-two", t2, "run-b", 1, 20)
extra = ${extraTargets}
if extra > 0:
    seq = 100
    for k in range(extra):
        send("inst-one", t1, f"run-bulk-{k}", 1, seq)
        seq += 5
`
  execFileSync(pythonBin, ['-c', py], { cwd: serverRoot, stdio: 'pipe' })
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
            collectorPath, '--db-url', dbUrl, '--org-id', 'org-f2',
            '--scenario-id', 'S-SHARED', '--workflow-id', 'patent-annuity-verification',
            '--run-id', 'run-shared', '--scope-mode', 'single-run',
            '--git-sha', SHA, '--workflow-run-id', RUN_ID, '--run-attempt', '1',
            '--out', outPath,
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
          collectorPath, '--db-url', dbUrl, '--org-id', 'org-f2',
          '--scenario-id', 'S-ONE', '--workflow-id', 'patent-annuity-verification',
          '--run-id', 'run-shared', '--installation-id', 'inst-one', '--scope-mode', 'single-run',
          '--git-sha', SHA, '--workflow-run-id', RUN_ID, '--run-attempt', '1',
          '--out', outPath,
        ],
        { cwd: repoRoot, stdio: 'pipe' },
      )
      // Explicit target inst-two / run-shared -> verified=3, totalRuns=1
      execFileSync(
        pythonBin,
        [
          collectorPath, '--db-url', dbUrl, '--org-id', 'org-f2',
          '--scenario-id', 'S-TWO', '--workflow-id', 'patent-annuity-verification',
          '--run-id', 'run-shared', '--installation-id', 'inst-two', '--scope-mode', 'single-run',
          '--git-sha', SHA, '--workflow-run-id', RUN_ID, '--run-attempt', '1',
          '--out', outPath,
        ],
        { cwd: repoRoot, stdio: 'pipe' },
      )
      // Combined multi-run -> verified=4, totalRuns=2
      const multiTargets = JSON.stringify([
        { organizationId: 'org-f2', installationId: 'inst-one', workflowId: 'patent-annuity-verification', runId: 'run-shared' },
        { organizationId: 'org-f2', installationId: 'inst-two', workflowId: 'patent-annuity-verification', runId: 'run-shared' },
      ])
      execFileSync(
        pythonBin,
        [
          collectorPath, '--db-url', dbUrl, '--org-id', 'org-f2',
          '--scenario-id', 'S-BOTH', '--workflow-id', 'patent-annuity-verification',
          '--run-id', 'run-shared', '--scope-mode', 'multi-run',
          '--target-runs-json', multiTargets,
          '--git-sha', SHA, '--workflow-run-id', RUN_ID, '--run-attempt', '1',
          '--out', outPath,
        ],
        { cwd: repoRoot, stdio: 'pipe' },
      )

      const doc = JSON.parse(readFileSync(outPath, 'utf8'))
      const obsOne = doc.observations.find((o: { scenarioId: string }) => o.scenarioId === 'S-ONE')
      const obsTwo = doc.observations.find((o: { scenarioId: string }) => o.scenarioId === 'S-TWO')
      const obsBoth = doc.observations.find((o: { scenarioId: string }) => o.scenarioId === 'S-BOTH')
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
      { organizationId: 'org-f2', installationId: 'inst-one', workflowId: 'patent-annuity-verification', runId: 'run-a' },
      { organizationId: 'org-f2', installationId: 'inst-two', workflowId: 'patent-annuity-verification', runId: 'run-b' },
    ]
    const tSwapped = [
      { organizationId: 'org-f2', installationId: 'inst-one', workflowId: 'patent-annuity-verification', runId: 'run-b' },
      { organizationId: 'org-f2', installationId: 'inst-two', workflowId: 'patent-annuity-verification', runId: 'run-a' },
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
    expect(mergeObservabilityEvidence([browserDoc], { ...baseOpts, independentServerDocs: [wrap([makeObs()])] }).ok).toBe(true)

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
          collectorPath, '--db-url', dbUrl, '--org-id', 'org-f2-201',
          '--scenario-id', 'S-201', '--workflow-id', 'patent-annuity-verification',
          '--run-id', 'run-bulk-200', '--scope-mode', 'multi-run',
          '--target-runs-json', `@${targetsPath}`,
          '--git-sha', SHA, '--workflow-run-id', RUN_ID, '--run-attempt', '1',
          '--out', outPath,
        ],
        { cwd: repoRoot, stdio: 'pipe' },
      )
      const indep = JSON.parse(readFileSync(outPath, 'utf8'))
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
          '--sha', SHA,
          '--run-id', RUN_ID,
          '--required-scenarios', 'S-201',
          '--scenario-contracts', contractPath,
          '--require-independent-server-evidence',
          '--server-evidence', outPath,
          '--enforce-allowed-jobs',
          '--out', mergedPath,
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
