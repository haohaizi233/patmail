import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_ENABLED,
  KNOWLEDGE_OCEAN_PRODUCTION_EXECUTION_ENABLED,
  KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_ENABLED,
  isKnowledgeOceanProductionExecutionEnabled,
} from '../../../src/knowledge-ocean/explorer-gate'
import { validateApprovalArtifact } from '../../../src/workflow/enterprise-control/artifact'
import {
  canonicalizeEnterpriseJson,
  computeEnterpriseDomainDigest,
  parseJsonStrict,
} from '../../../src/workflow/enterprise-control/canonical'
import {
  OCEAN_ERROR_CODES,
  PRODUCTION_EXEC_PURPOSE,
  SYNTHETIC_AUTH_PURPOSE,
} from '../../../src/workflow/enterprise-control/contracts'
import { decodeAuthorizationReceipt } from '../../../src/workflow/enterprise-control/decoder'
import { createDenyingEnterpriseExecutionAdapter } from '../../../src/workflow/enterprise-control/execution-boundary'

interface GoldenValidVector {
  id: string
  domainTag: string
  input: unknown
  expectedCanonical: string
  expectedDigest: string
}

interface GoldenInvalidVector {
  id: string
  kind: 'canonical_raw_json' | 'canonical_value' | 'artifact' | 'artifact_policy'
  rawJson?: string
  input?: unknown
}

function loadGoldenVectors(): { validVectors: GoldenValidVector[]; invalidVectors: GoldenInvalidVector[] } {
  const path = resolve(process.cwd(), '../docs/knowledge-ocean/acceptance/phase15-0-golden-vectors.json')
  return JSON.parse(readFileSync(path, 'utf8')) as {
    validVectors: GoldenValidVector[]
    invalidVectors: GoldenInvalidVector[]
  }
}

describe('Phase 15.0 Batch A fail-first tests (W0/W1/W2)', () => {
  it('defaults all enterprise control gates to false and hard-locks production execution off', () => {
    expect(KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_ENABLED).toBe(false)
    expect(KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_ENABLED).toBe(false)
    expect(KNOWLEDGE_OCEAN_PRODUCTION_EXECUTION_ENABLED).toBe(false)
    expect(isKnowledgeOceanProductionExecutionEnabled()).toBe(false)
  })

  it('matches all 15 valid cross-language canonical JSON and SHA-256 golden vectors', () => {
    const { validVectors } = loadGoldenVectors()
    expect(validVectors).toHaveLength(15)
    for (const vec of validVectors) {
      const canon = canonicalizeEnterpriseJson(vec.input)
      expect(canon.ok, vec.id).toBe(true)
      if (!canon.ok) continue
      expect(canon.json, vec.id).toBe(vec.expectedCanonical)
      expect(computeEnterpriseDomainDigest(vec.domainTag, vec.input), vec.id).toBe(vec.expectedDigest)
    }
  })

  it('rejects all invalid canonical and structural artifact golden vectors', () => {
    const { invalidVectors } = loadGoldenVectors()
    expect(invalidVectors).toHaveLength(10)
    for (const vec of invalidVectors) {
      if (vec.kind === 'canonical_raw_json') {
        const parsed = parseJsonStrict(vec.rawJson ?? '')
        expect(parsed.ok && canonicalizeEnterpriseJson(parsed.value).ok, vec.id).toBe(false)
      } else if (vec.kind === 'canonical_value') {
        expect(canonicalizeEnterpriseJson(vec.input).ok, vec.id).toBe(false)
      } else if (vec.kind === 'artifact') {
        expect(validateApprovalArtifact(vec.input).ok, vec.id).toBe(false)
      }
    }
  })

  it('blocks enterprise objects in denying execution adapter and strict receipt decoder', async () => {
    const adapter = createDenyingEnterpriseExecutionAdapter()
    for (const obj of [
      { id: 'ers_test_001', kind: 'ocean-enterprise-submission', executionAllowed: true },
      { id: 'eap_test_001', kind: 'ocean-enterprise-approval', executionAllowed: true },
      { id: 'eau_test_001', kind: 'ocean-execution-authorization', purpose: PRODUCTION_EXEC_PURPOSE },
      { id: 'ear_test_001', kind: 'ocean-authorization-receipt', purpose: SYNTHETIC_AUTH_PURPOSE },
    ]) {
      const res = await adapter.execute(obj)
      expect(res.ok).toBe(false)
      expect(res.code).toBe(OCEAN_ERROR_CODES.OCEAN_PRODUCTION_EXECUTION_FORBIDDEN)
      expect(res.executionAllowed).toBe(false)
      expect(res.executorInvocations).toBe(0)
    }
    expect(adapter.getStats().executorInvocations).toBe(0)
    expect(decodeAuthorizationReceipt({ schemaVersion: 1, executionOccurred: true }).ok).toBe(false)
  })
})
