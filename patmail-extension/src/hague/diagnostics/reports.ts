import { sanitizeTraceEvent } from './schema.mjs'
import type { TraceEvent } from './trace'
import { analyzeEvidence } from './evidence/evidence-model.mjs'

export function isAstDiagnostic(event: TraceEvent): boolean {
  return event.phase === 'protocol.analyzed' || event.phase === 'correlation.resolved' ||
    (event.phase === 'analysis.skipped' && ['ast', 'correlation'].includes(event.analysisKind ?? ''))
}

function isExecutionEvent(event: TraceEvent): boolean {
  return !isAstDiagnostic(event) && !['research.status', 'cdp.connected', 'cdp.disconnected', 'cdp.script', 'diagnostics.dropped'].includes(event.phase)
}

export function groupDiagnosticRequests(events: readonly TraceEvent[]) {
  const groups = new Map<string, {id:string;events:TraceEvent[]}>()
  for (const event of events) {
    const id = JSON.stringify([event.sessionId, event.targetId, event.frameId, event.traceId, event.caseRunId, event.stepIndex, event.requestId ?? event.applicationRequestId, event.cdpRequestId])
    const group = groups.get(id) ?? { id, events: [] }
    group.events.push(event); groups.set(id, group)
  }
  return [...groups.values()]
}

export function safeDiagnosticEvents(input: readonly unknown[]): TraceEvent[] {
  return input.slice(0, 5000).flatMap(raw => {
    const event = sanitizeTraceEvent(raw)
    return event ? [event] : []
  }).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
}

export function buildDiagnosticReport(input: readonly unknown[]) {
  const events = safeDiagnosticEvents(input)
  const execution = events.filter(isExecutionEvent)
  const researchStatus = events.filter(event => event.phase === 'research.status').at(-1) ?? null
  const ast = events.filter(isAstDiagnostic)
  const cases = [...new Set(execution.flatMap(e => e.caseRunId ? [e.caseRunId] : []))]
  const aliases = new Map(cases.map((id,index)=>[id,`案件 ${index+1}`]))
  const alias = (event: TraceEvent) => event.caseRunId ? aliases.get(event.caseRunId)! : '未归属'
  const grouped = new Map<string,Map<string,{stepIndex:number|undefined;events:TraceEvent[]}>>()
  for (const event of execution) if(event.caseRunId) {
    const steps=grouped.get(event.caseRunId)??new Map<string,{stepIndex:number|undefined;events:TraceEvent[]}>()
    const key=JSON.stringify([event.traceId,event.stepIndex])
    const step=steps.get(key)??{stepIndex:event.stepIndex,events:[]}
    step.events.push(event);steps.set(key,step);grouped.set(event.caseRunId,steps)
  }
  const evidence = groupDiagnosticRequests(execution).map(group=>({id:group.id,...analyzeEvidence(group.events)}))
  const authoritative = (event:TraceEvent)=>event.source==='application' && event.phase==='business.validated' && ['confirmed','completed'].includes(event.businessStatus??'') && event.evidenceCodes?.some(code=>['BUSINESS_RECEIPT_VERIFIED','DRAFT_LIST_MATCHED'].includes(code))
  const protocolFailed = (event: TraceEvent) => ['invalid_xml', 'invalid_mime', 'empty', 'jsf_error', 'jsf_validation_failed', 'unsupported'].includes(event.protocolStatus ?? '')
  const failure = execution.find(e => e.businessStatus === 'rejected' || (e.httpStatus != null && e.httpStatus >= 400) || ['network_error', 'rpc_error', 'timeout', 'aborted'].includes(e.transportStatus ?? '') || protocolFailed(e))
  const isUncertain = (e: TraceEvent) => e.phase === 'step.uncertain' ||
    e.phase === 'jsf.parsed' && protocolFailed(e) ||
    (e.source !== 'cdp' || e.sideEffectMayHaveOccurred === true) &&
    (e.certainty === 'unknown' || ['unknown', 'unconfirmed'].includes(e.businessStatus ?? ''))
  const terminal = new Map<string,number>()
  const stepIdentity=(event:TraceEvent)=>JSON.stringify([event.caseRunId,event.traceId,event.stepIndex])
  execution.forEach((event,index)=>{if(event.traceId&&authoritative(event))terminal.set(stepIdentity(event),index)})
  const unresolved = execution.filter((e, index) => isUncertain(e) && (!e.traceId || (terminal.get(stepIdentity(e)) ?? -1) <= index))
  const cdpMissing = ![...execution, ...ast].some(e => e.source === 'cdp')
  const confirmedSuccess = execution.some(authoritative)
  const fingerprints = [...new Set(events.flatMap(e => e.protocolFingerprint ? [e.protocolFingerprint] : []))]
  // A failed body/XML analysis has no jsf.parsed event, but still prevents a
  // complete comparison. Successful body companions and AST skips do not.
  const missingObservation = (event: TraceEvent) => (event.phase === 'body.observed' && event.bodyStatus !== 'body_available') || (event.phase === 'analysis.skipped' && event.analysisKind === 'xml')
  const observations = events.filter(e => e.phase === 'jsf.parsed' || e.driftStatus || (e.protocolFingerprint && e.phase !== 'protocol.analyzed') || missingObservation(e))
  const compared = (event: TraceEvent) => event.driftCompared === true && !!event.baselineVersion && ['no_drift', 'drift_detected'].includes(event.driftStatus ?? '')
  const baselineVersions = [...new Set(observations.flatMap(e => e.baselineVersion ? [e.baselineVersion] : []))].sort()
  const statuses = observations.map(e => missingObservation(e) ? 'unresolved' : compared(e) ? e.driftStatus : e.baselineVersion || (e.driftStatus && e.driftStatus !== 'baseline_missing') ? 'unresolved' : 'baseline_missing')
  const driftPartial = baselineVersions.length > 1 || statuses.some(status => status === 'unresolved' || status === 'baseline_missing')
  const driftStatus = statuses.includes('drift_detected') ? 'drift_detected'
    : !statuses.length || statuses.every(status => status === 'baseline_missing') ? 'baseline_missing'
      : driftPartial ? 'unresolved' : 'no_drift'
  const baselineVersion = baselineVersions.length === 1 ? baselineVersions[0] : undefined

  return {
    version: 1 as const,
    events,
    researchStatus,
    ast,
    evidence,
    summary: {
      eventCount: events.length, caseCount: cases.length, executionCount: execution.length,
      preflightBlocked: execution.filter(e => e.phase === 'preflight.blocked').length,
      firstProvenFailure: failure ?? null,
      firstUncertainEvent: unresolved[0] ?? null,
      hasUncertainty: unresolved.length > 0,
      unresolvedWrite: unresolved.some(e => e.sideEffectMayHaveOccurred === true),
      confirmedSuccess,
      cdpMissing,
      sideEffectMayHaveOccurred: execution.some(e => e.sideEffectMayHaveOccurred === true),
      recoveryDecision: execution.filter(e => e.recoveryDecision).at(-1)?.recoveryDecision ?? 'unknown',
      missingEvidence: [cdpMissing ? 'CDP 数据缺失' : '', cases.length && !confirmedSuccess ? '权威业务回执证据缺失' : ''].filter(Boolean),
      protocolFingerprints: fingerprints,
      driftStatus,
      driftPartial,
      baselineVersions,
      baselineVersion: baselineVersion ?? null
    },
    timeline: execution.map(event => ({ alias: alias(event), event })),
    tree: [...grouped].map(([caseRunId,steps]) => ({ alias: aliases.get(caseRunId)!, caseRunId,
      steps: [...steps.values()].map(step=>({...step,requests:groupDiagnosticRequests(step.events),evidence:analyzeEvidence(step.events,{traceId:step.events[0]?.traceId,caseRunId,stepIndex:step.stepIndex})})),
    })),
  }
}

export function exportDiagnostics(input: readonly unknown[], format: 'json' | 'jsonl' | 'markdown', provenance: 'observed' | 'offline-replay' = 'observed'): string {
  const report = buildDiagnosticReport(input)
  if (format === 'jsonl') return report.events.map(e => JSON.stringify(e)).join('\n')
  if (format === 'json') return JSON.stringify({ ...report, provenance }, null, 2)
  return ['# Hague 诊断报告', '', '证据来源：应用内事件 / CDP 事件（各事件 source 字段）；静态分析不是运行结果。',
    `查看来源：${provenance === 'offline-replay' ? '离线回放（不执行业务）' : '观测记录'}`, `事件：${report.summary.eventCount}；案件：${report.summary.caseCount}`, `CDP：${report.summary.cdpMissing ? '数据缺失' : '有观测记录'}`,
    `首个已证明失败：${report.summary.firstProvenFailure?.phase ?? '未采集到'}`, `存在不确定结果：${report.summary.hasUncertainty}`,
    `协议指纹：${report.summary.protocolFingerprints.join(', ') || '未采集'}；漂移状态：${report.summary.driftStatus}`,
    `基线版本：${report.summary.baselineVersions.join(', ') || '无'}；部分或不可比结论：${report.summary.driftPartial}`,
    `恢复决定：${report.summary.recoveryDecision} · 本地预检拦截：${report.summary.preflightBlocked}`,
    `AST：静态调用 ${report.ast.filter(e=>e.phase==='protocol.analyzed').length} · 请求关联 ${report.ast.filter(e=>e.phase==='correlation.resolved').length} · 分析跳过 ${report.ast.filter(e=>e.phase==='analysis.skipped').length}`,
    '', '| 案件 | 阶段 | HTTP | 协议 | 业务 | 关联置信度 |', '| --- | --- | --- | --- | --- | --- |',
    ...report.timeline.map(({ alias, event: e }) => `| ${alias} | ${e.phase} | ${e.httpStatus ?? '—'} | ${e.protocolStatus ?? '—'} | ${e.businessStatus ?? '—'} | ${e.correlationConfidence ?? (e.source === 'application' ? 'application-trace' : '—')} |`),
    '', '## 分层证据与缺失证据', ...report.evidence.map(item=>item.explanation),
  ].join('\n')
}

