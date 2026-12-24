import { dispatchRecoveryRequest } from './recovery'
import { isRecord } from '../shared/guards'
import { isLawDigest, LAW_REMARKS_WORKFLOW_ID, type LawRemarkWrite } from '../shared/law-remarks'
import { isMessage, MessageType } from '../shared/message'
import { isWriteSwitchOpen } from '../settings/write-switch'
import { WorkflowWal } from '../workflow/wal'
import type { RunContext } from '../telemetry'

type LawWriteProgress = { phase: 'preflight' } | { phase: 'verify'; receipt: string }

function lawResult(result: unknown) {
  return isMessage(result) && result.type === MessageType.WriteLawRemarkResult ? result.payload : undefined
}

class LawRemarksWal extends WorkflowWal<{ result: unknown; verifyReceipt?: string; unsent?: boolean }, LawWriteProgress> {
  protected completed({ result }: { result: unknown }): boolean {
    const payload = lawResult(result)
    return payload?.ok === true && ['saved', 'verified'].includes(payload.data.status)
  }

  protected notSent({ result, verifyReceipt, unsent }: { result: unknown; verifyReceipt?: string; unsent?: boolean }): boolean {
    const payload = lawResult(result)
    return !!unsent || (!verifyReceipt && !!payload && (!payload.ok || ['stale', 'unsupported', 'failed'].includes(payload.data.status)))
  }
}

const wal = new LawRemarksWal(dispatchRecoveryRequest)

export async function runLawRemarksWrite(
  request: LawRemarkWrite,
  sameAccount: () => boolean,
  dispatch: (verifyReceipt?: string) => Promise<unknown>,
  runContext?: RunContext,
  operationId?: string,
): Promise<unknown> {
  const { easyOrigin, operatorId } = request.expectedScope
  const scope = JSON.stringify([LAW_REMARKS_WORKFLOW_ID, easyOrigin, operatorId.toLowerCase(), request.procId.toLowerCase()])
  const { result, verifyReceipt } = await wal.run(scope, false, 'save-proc-note',
    () => sameAccount() && (request.verifyOnly === true || isWriteSwitchOpen()),
    async (checkpoint, progress) => {
      if (progress?.phase === 'verify') {
        return { result: await dispatch(progress.receipt), verifyReceipt: progress.receipt }
      }
      if (request.verifyOnly) return { result: await dispatch(request.receipt), unsent: true }
      await checkpoint({ phase: 'verify', receipt: request.receipt })
      return { result: await dispatch() }
    }, {
      initial: { phase: 'preflight' },
      canResume: (value): value is LawWriteProgress => isRecord(value) && value.phase === 'preflight',
      verifyPending: value => isRecord(value) && value.phase === 'verify' && isLawDigest(value.receipt)
        ? { phase: 'verify', receipt: value.receipt }
        : undefined
    },
    runContext,
    operationId)
  const payload = lawResult(result)
  if (verifyReceipt && verifyReceipt !== request.receipt && payload?.ok && payload.data.status === 'verified') {
    return {
      type: MessageType.WriteLawRemarkResult,
      payload: { ok: true, data: { volume: request.volume, status: 'stale', message: '上次写入已核实，请重新预检本次变更。' } }
    }
  }
  return result
}
