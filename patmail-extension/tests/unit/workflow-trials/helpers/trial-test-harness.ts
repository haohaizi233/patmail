// Deterministic test harness for Phase 14.8-R trial session fencing, authoritative start,
// runner deadlines, aggregate input validation, and live memory budget tests.
// Uses real Vue mount + real useDesignTrials + real compiler + real pure ops;
// only repository load timing and sandbox transport are controllable doubles.

import { createApp, defineComponent, h, ref, type Ref } from 'vue'
import { computeDesignContentDigest } from '../../../../src/workflow/designs/codec'
import type {
  DesignContentV1,
  DesignHead,
  DesignVersion,
} from '../../../../src/workflow/designs/contracts'
import type {
  DesignLoadedRecord,
  DesignRepository,
} from '../../../../src/workflow/designs/repository'
import {
  buildTrustedDesignScope,
  type TrustedDesignScope,
} from '../../../../src/workflow/designs/scope'
import { getAuthoritativeDesignCatalog } from '../../../../src/workflow/designs/validation'
import {
  setKnowledgeOceanDesignsEnabled,
  setKnowledgeOceanExplorerEnabled,
  setKnowledgeOceanTrialsEnabled,
} from '../../../../src/knowledge-ocean/explorer-gate'
import { compileDesignVersionToTrialPlan } from '../../../../src/workflow/trials/compiler'
import {
  TRIAL_PROTOCOL_VERSION,
  type TrialPlan,
  type TrialPolicySnapshot,
} from '../../../../src/workflow/trials/contracts'
import { executeTrialStepPure } from '../../../../src/workflow/trials/sandbox-engine'
import type { SandboxStepResultMessage } from '../../../../src/workflow/trials/sandbox-protocol'
import type { CapabilityCatalogIndex } from '../../../../src/knowledge-ocean/composition/types'
import { useDesignTrials } from '../../../../src/app/composables/useDesignTrials'
import type {
  TrialSandboxStepRequest,
  TrialSandboxTransport,
} from '../../../../src/app/workflow-trials/sandbox-host'

export interface Deferred<T> {
  readonly promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export const TEST_ORIGIN = 'https://easy.example.test'

export function makeTrustedScope(
  operatorId = 'op-a',
  overrides?: {
    origin?: string
    tenantId?: string
    connectionVersion?: number
    accountEpoch?: number
    authEpoch?: number
    telemetryScopeEpoch?: string
  },
): TrustedDesignScope {
  const scope = buildTrustedDesignScope(
    {
      sessionStatus: 'authenticated',
      easyOrigin: overrides?.origin ?? TEST_ORIGIN,
      operatorId,
      connectionVersion: overrides?.connectionVersion ?? 1,
    },
    {
      tenantId: overrides?.tenantId,
      accountEpoch: overrides?.accountEpoch ?? 0,
      authEpoch: overrides?.authEpoch ?? 0,
      telemetryScopeEpoch: overrides?.telemetryScopeEpoch ?? '',
    },
  )
  if (!scope) {
    throw new Error(`Failed to build synthetic trusted scope for ${operatorId}`)
  }
  return scope
}

export function makeSimpleCsvContent(title = '合成试运行设计'): DesignContentV1 {
  return {
    title,
    inputs: [{ inputId: 'in_csv', name: 'rawCsv', label: 'CSV', type: 'string', required: true }],
    steps: [
      {
        stepId: 'st_p',
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        title: '解析表格',
        bindings: { rawText: { source: 'input', inputId: 'in_csv', name: 'rawCsv' } },
      },
    ],
  }
}

export function makeSyntheticHeadVersion(
  content: DesignContentV1,
  designId = 'kd_qa148r_0001',
  options?: {
    scopeKey?: string
    headOverrides?: Partial<DesignHead>
    versionOverrides?: Partial<DesignVersion>
    graphContentId?: string
  },
): { head: DesignHead; version: DesignVersion } {
  const auth = getAuthoritativeDesignCatalog()
  const scopeKey = options?.scopeKey ?? makeTrustedScope('op-a').scopeKey
  const digest = computeDesignContentDigest(content)
  const now = '2027-01-02T12:00:00.000Z'
  const source = {
    graphContentId: options?.graphContentId ?? 'g-qa148r',
    catalogSignature: auth.registrySignature,
    rulesVersion: auth.rulesVersion,
  }
  const basis = {
    verifiedAt: now,
    ...source,
  }
  const head: DesignHead = {
    kind: 'ocean-design',
    schemaVersion: 1,
    scopeKey,
    designId,
    lifecycle: 'active',
    createdAt: now,
    updatedAt: now,
    title: content.title,
    description: content.description ?? '',
    headVersion: 1,
    revision: 1,
    contentDigest: digest,
    stepCount: content.steps.length,
    inputCount: content.inputs.length,
    capabilityIds: content.steps.map(s => s.capabilityId),
    compatibilityStatus: 'compatible',
    ...options?.headOverrides,
  }
  const version: DesignVersion = {
    schemaVersion: 1,
    scopeKey,
    designId,
    version: 1,
    parentVersion: null,
    intent: 'create',
    createdAt: now,
    contentDigest: digest,
    source,
    verificationBasis: basis,
    content,
    ...options?.versionOverrides,
  }
  return { head, version }
}

export function makeLoadedOk(
  designId: string,
  content: DesignContentV1 = makeSimpleCsvContent(designId),
  options?: Parameters<typeof makeSyntheticHeadVersion>[2],
): { ok: true; data: DesignLoadedRecord } {
  const { head, version } = makeSyntheticHeadVersion(content, designId, options)
  return { ok: true, data: { head, version, health: { status: 'ok' } } }
}

export function compileSyntheticPlan(
  content: DesignContentV1,
  designId = 'kd_qa148r_plan_0001',
  options?: Parameters<typeof makeSyntheticHeadVersion>[2],
): TrialPlan {
  const { head, version } = makeSyntheticHeadVersion(content, designId, options)
  return compileDesignVersionToTrialPlan({ head, version })
}

export interface ControlledTransportOptions {
  readonly delayMs?: number
  readonly overrideStatus?: 'succeeded' | 'failed' | 'timed_out'
  readonly overrideOutput?: (req: TrialSandboxStepRequest, seq: number) => unknown
  readonly onReady?: (ctx: { runId: string; channelNonce: string }) => Promise<void> | void
  readonly onExecuteStep?: (
    req: TrialSandboxStepRequest,
    runDefault: () => Promise<SandboxStepResultMessage>,
    ctx: { runId: string; channelNonce: string; seq: number },
  ) => Promise<SandboxStepResultMessage>
  readonly onDestroy?: (ctx: { runId: string }) => void
}

export function makeControlledTransportFactory(
  opts?: ControlledTransportOptions,
): (args: { runId: string; channelNonce: string }) => TrialSandboxTransport {
  return ({ runId, channelNonce }) => {
    let destroyed = false
    let seq = 0
    return {
      ready: async () => {
        if (opts?.onReady) {
          await opts.onReady({ runId, channelNonce })
        }
      },
      async executeStep(req) {
        const runDefault = async (): Promise<SandboxStepResultMessage> => {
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
          if (opts?.overrideOutput) {
            return {
              protocolVersion: TRIAL_PROTOCOL_VERSION,
              type: 'sandbox:step-result',
              channelNonce,
              runId,
              seq,
              stepId: req.stepId,
              status: 'succeeded',
              durationMs: 1,
              output: opts.overrideOutput(req, seq),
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
        }
        if (opts?.onExecuteStep) {
          seq += 1
          const currentSeq = seq
          return opts.onExecuteStep(req, runDefault, { runId, channelNonce, seq: currentSeq })
        }
        return runDefault()
      },
      cancel() {
        destroyed = true
        opts?.onDestroy?.({ runId })
      },
      destroy() {
        destroyed = true
        opts?.onDestroy?.({ runId })
      },
      isDestroyed: () => destroyed,
    }
  }
}

export interface MountDesignTrialsResult {
  readonly trials: ReturnType<typeof useDesignTrials>
  readonly trustedScope: Ref<TrustedDesignScope | null>
  readonly scopeEpoch: Ref<number>
  readonly telemetryEpoch: Ref<string>
  readonly activeRoute: Ref<string>
  readonly unmount: () => void
}

export function mountDesignTrialsComposable(options: {
  readonly load: DesignRepository['load']
  readonly createTransport?: (args: { runId: string; channelNonce: string }) => TrialSandboxTransport
  readonly initialScope?: TrustedDesignScope | null
  readonly initialRoute?: string
  readonly getCatalog?: () => CapabilityCatalogIndex
  readonly getTrialPolicy?: () => TrialPolicySnapshot
  readonly currentGraphContentId?: Ref<string>
}): MountDesignTrialsResult {
  setKnowledgeOceanExplorerEnabled(true)
  setKnowledgeOceanDesignsEnabled(true)
  setKnowledgeOceanTrialsEnabled(true)

  const trustedScope = ref<TrustedDesignScope | null>(
    options.initialScope === undefined ? makeTrustedScope('op-a') : options.initialScope,
  )
  const scopeEpoch = ref(1)
  const telemetryEpoch = ref('te-1')
  const activeRoute = ref(options.initialRoute ?? '/workflow')

  let trials!: ReturnType<typeof useDesignTrials>
  const app = createApp(
    defineComponent({
      setup() {
        const repo = { load: options.load } as DesignRepository
        const composableOptions = {
          trustedScope,
          scopeEpoch,
          telemetryEpoch,
          activeRoute,
          repo,
          createTransport: options.createTransport ?? makeControlledTransportFactory(),
          ...(options.getCatalog ? { getCatalog: options.getCatalog } : {}),
          ...(options.getTrialPolicy ? { getTrialPolicy: options.getTrialPolicy } : {}),
          ...(options.currentGraphContentId ? { currentGraphContentId: options.currentGraphContentId } : {}),
        }
        trials = useDesignTrials(composableOptions)
        return () => h('div')
      },
    }),
  )
  const el = document.createElement('div')
  document.body.append(el)
  app.mount(el)
  return {
    trials,
    trustedScope,
    scopeEpoch,
    telemetryEpoch,
    activeRoute,
    unmount: () => {
      app.unmount()
      el.remove()
    },
  }
}
