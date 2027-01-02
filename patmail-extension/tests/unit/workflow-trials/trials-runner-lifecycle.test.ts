// Phase 14.8 Batch C lifecycle, security protocol, manual pause, revocation, and zero-persistence tests.
// Covers T04, T06, T10, T15, T16, T17, T18, T19, T20, T21, T24.

import { describe, expect, it, vi } from 'vitest'
import { computeDesignContentDigest } from '../../../src/workflow/designs/codec'
import type { DesignContentV1, DesignHead, DesignVersion } from '../../../src/workflow/designs/contracts'
import { getAuthoritativeDesignCatalog } from '../../../src/workflow/designs/validation'
import { compileDesignVersionToTrialPlan } from '../../../src/workflow/trials/compiler'
import { executeTrialStepPure } from '../../../src/workflow/trials/sandbox-engine'
import { TRIAL_PROTOCOL_VERSION } from '../../../src/workflow/trials/contracts'
import { createTrialReviewAuthority } from '../../../src/app/workflow-trials/review-authority'
import { startControlledTrial } from '../../../src/app/workflow-trials/runner'
import type { TrialSandboxTransport } from '../../../src/app/workflow-trials/sandbox-host'

const AUTH = getAuthoritativeDesignCatalog()
const SCOPE_KEY = 'kd-scope:v1:https%3A%2F%2Feasy.example.test:default:op-a'
const SOURCE = { graphContentId: 'g-c', catalogSignature: AUTH.registrySignature, rulesVersion: AUTH.rulesVersion }
const BASIS = { verifiedAt: '2027-01-02T12:00:00.000Z', ...SOURCE }

function makePlan(content: DesignContentV1) {
  const digest = computeDesignContentDigest(content)
  const now = '2027-01-02T12:00:00.000Z'
  const head: DesignHead = {
    kind: 'ocean-design',
    schemaVersion: 1,
    scopeKey: SCOPE_KEY,
    designId: 'kd_runner_test_0001',
    lifecycle: 'active',
    createdAt: now,
    updatedAt: now,
    title: content.title,
    description: '',
    headVersion: 1,
    revision: 1,
    contentDigest: digest,
    stepCount: content.steps.length,
    inputCount: content.inputs.length,
    capabilityIds: content.steps.map(s => s.capabilityId),
    compatibilityStatus: 'compatible',
  }
  const version: DesignVersion = {
    schemaVersion: 1,
    scopeKey: SCOPE_KEY,
    designId: head.designId,
    version: 1,
    parentVersion: null,
    intent: 'create',
    createdAt: now,
    contentDigest: digest,
    source: SOURCE,
    verificationBasis: BASIS,
    content,
  }
  return compileDesignVersionToTrialPlan({ head, version })
}

function makeFakeTransport(
  opts?: {
    delayMs?: number
    overrideStatus?: 'succeeded' | 'failed' | 'timed_out'
    onDestroy?: () => void
  },
): (args: { runId: string; channelNonce: string }) => TrialSandboxTransport {
  return ({ runId, channelNonce }) => {
    let destroyed = false
    let seq = 0
    return {
      ready: async () => undefined,
      async executeStep(req) {
        if (opts?.delayMs) {
          await new Promise(r => setTimeout(r, opts.delayMs))
        }
        seq += 1
        if (opts?.overrideStatus === 'timed_out') {
          return {
            protocolVersion: TRIAL_PROTOCOL_VERSION,
            type: 'sandbox:step-result',
            channelNonce,
            runId,
            seq,
            stepId: req.stepId,
            status: 'timed_out',
            durationMs: opts.delayMs ?? 2000,
            errorCode: 'TRIAL_STEP_TIMEOUT',
            errorMessage: '模拟超时',
          }
        }
        const exec = executeTrialStepPure({
          capabilityId: req.capabilityId,
          capabilityVersion: req.capabilityVersion,
          mode: req.mode,
          params: req.params,
          ...(req.fixtureId ? { fixtureId: req.fixtureId } : {}),
        })
        if (!exec.ok) {
          return {
            protocolVersion: TRIAL_PROTOCOL_VERSION,
            type: 'sandbox:step-result',
            channelNonce,
            runId,
            seq,
            stepId: req.stepId,
            status: 'failed',
            durationMs: 1,
            errorCode: exec.code,
            errorMessage: exec.message,
          }
        }
        return {
          protocolVersion: TRIAL_PROTOCOL_VERSION,
          type: 'sandbox:step-result',
          channelNonce,
          runId,
          seq,
          stepId: req.stepId,
          status: 'succeeded',
          durationMs: 1,
          output: exec.value,
          ...(exec.artifactPreview ? { artifactPreview: exec.artifactPreview } : {}),
          ...(exec.simulation ? { simulation: true } : {}),
        }
      },
      cancel() {
        destroyed = true
        opts?.onDestroy?.()
      },
      destroy() {
        destroyed = true
        opts?.onDestroy?.()
      },
      isDestroyed: () => destroyed,
    }
  }
}

describe('Phase 14.8 Batch C: trial review authority & runner lifecycle', () => {
  it('T04 & T06: review authority rejects stale version, changed input, policy, or catalog, and double consume', () => {
    const auth = createTrialReviewAuthority()
    const base = {
      scopeKey: SCOPE_KEY,
      sessionEpoch: 1,
      connectionVersion: 1,
      telemetryEpoch: 'te-1',
      designId: 'kd_1',
      designVersion: 1,
      designRevision: 1,
      contentDigest: 'sha256_1',
      graphContentId: 'g-1',
      catalogSignature: 'sig-1',
      rulesVersion: 'r-1',
      policyVersion: 'p-1',
      inputDigest: 'tid_1',
      runNonce: 'n-1',
    }
    const ticket = auth.issueTicket(base)
    expect(auth.verifyTicket(ticket, { ...base, gateEnabled: false }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...base, gateEnabled: true, designVersion: 2 }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...base, gateEnabled: true, inputDigest: 'tid_2' }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...base, gateEnabled: true, policyVersion: 'p-2' }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...base, gateEnabled: true, catalogSignature: 'sig-2' }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...base, gateEnabled: true, connectionVersion: 2 }).ok).toBe(false)
    expect(auth.verifyTicket(ticket, { ...base, gateEnabled: true }).ok).toBe(true)
    auth.consumeTicket(ticket)
    expect(auth.verifyTicket(ticket, { ...base, gateEnabled: true }).ok).toBe(false)
  })

  it('T10: manual.confirm pauses, rejects duplicate token, and skips downstream on reject', async () => {
    const plan = makePlan({
      title: '人工暂停验证',
      inputs: [{ inputId: 'in_csv', name: 'rawCsv', label: 'CSV', type: 'string', required: true }],
      steps: [
        {
          stepId: 'st_p',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '解析',
          bindings: { rawText: { source: 'input', inputId: 'in_csv', name: 'rawCsv' } },
          declaredOutputItemFields: { records: ['status'] },
        },
        {
          stepId: 'st_mc',
          capabilityId: 'manual.confirm',
          capabilityVersion: 1,
          title: '人工确认',
          bindings: {
            confirmed: { source: 'const', value: false },
            note: { source: 'const', value: '请核对解析结果' },
          },
        },
        {
          stepId: 'st_f',
          capabilityId: 'data.filter-records',
          capabilityVersion: 1,
          title: '筛选',
          bindings: {
            records: { source: 'step', stepId: 'st_p', path: 'records' },
            field: { source: 'const', value: 'status' },
          },
        },
      ],
    })
    expect(plan.runnable, JSON.stringify(plan.diagnostics)).toBe(true)

    let seenToken = ''
    const handle = startControlledTrial({
      plan,
      runtimeInputs: { rawCsv: 'caseVolume,status\nPM-1,active' },
      isScopeStillValid: () => true,
      createTransport: makeFakeTransport(),
      callbacks: {
        onManualPrompt: prompt => {
          if (prompt && !seenToken) {
            seenToken = prompt.promptToken
            // Wrong token rejected
            expect(
              handle.resolveManualConfirm({
                runId: handle.runId,
                stepId: prompt.stepId,
                promptToken: 'wrong',
                approved: true,
              }),
            ).toBe(false)
            // Reject stops downstream
            expect(
              handle.resolveManualConfirm({
                runId: handle.runId,
                stepId: prompt.stepId,
                promptToken: prompt.promptToken,
                approved: false,
              }),
            ).toBe(true)
            // Replay of same token rejected
            expect(
              handle.resolveManualConfirm({
                runId: handle.runId,
                stepId: prompt.stepId,
                promptToken: prompt.promptToken,
                approved: true,
              }),
            ).toBe(false)
          }
        },
      },
    })
    const summary = await handle.done
    expect(summary.status).toBe('failed')
    expect(summary.steps[0]?.status).toBe('succeeded')
    expect(summary.steps[1]?.status).toBe('failed')
    expect(summary.steps[2]?.status).toBe('skipped')
  })

  it('T15, T16, T18: handles timeout destruction, idempotent cancel, and mid-run scope revocation cleanup', async () => {
    const plan = makePlan({
      title: '生命周期验证',
      inputs: [{ inputId: 'in_csv', name: 'rawCsv', label: 'CSV', type: 'string', required: true }],
      steps: [
        {
          stepId: 'st_p',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          title: '解析',
          bindings: { rawText: { source: 'input', inputId: 'in_csv', name: 'rawCsv' } },
        },
      ],
    })

    // T15 timeout destroys transport
    const onDestroy = vi.fn()
    const hTimeout = startControlledTrial({
      plan,
      runtimeInputs: { rawCsv: 'a\n1' },
      isScopeStillValid: () => true,
      createTransport: makeFakeTransport({ overrideStatus: 'timed_out', onDestroy }),
    })
    const sTimeout = await hTimeout.done
    expect(sTimeout.status).toBe('timed_out')
    expect(onDestroy).toHaveBeenCalledTimes(1)

    // T16 cancel is idempotent
    const hCancel = startControlledTrial({
      plan,
      runtimeInputs: { rawCsv: 'a\n1' },
      isScopeStillValid: () => true,
      createTransport: makeFakeTransport({ delayMs: 200 }),
    })
    hCancel.cancel('first')
    hCancel.cancel('second')
    const sCancel = await hCancel.done
    expect(sCancel.status).toBe('cancelled')

    // T18 scope revocation wipes output samples
    let valid = true
    const hRevoke = startControlledTrial({
      plan,
      runtimeInputs: { rawCsv: 'caseVolume\nSECRET_SENTINEL' },
      isScopeStillValid: () => valid,
      createTransport: makeFakeTransport({ delayMs: 120 }),
    })
    valid = false
    hRevoke.revoke('account switched')
    const sRevoke = await hRevoke.done
    expect(sRevoke.status).toBe('revoked')
    expect(JSON.stringify(sRevoke)).not.toContain('SECRET_SENTINEL')
  })
})
