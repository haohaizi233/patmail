import { createApp, nextTick } from 'vue'
import { describe, expect, it,vi } from 'vitest'
import HagueDiagnostics from '../../../src/app/components/HagueDiagnostics.vue'
import { clearDiagnosticEvents, collectTraceEvent, getCollectorStats, isDiagnosticModeEnabled, receiveCdpTrace, setDiagnosticMode } from '../../../src/hague/diagnostics/store'
async function openPanel(host:HTMLElement){const panel=host.querySelector('details')!;panel.open=true;panel.dispatchEvent(new Event('toggle'));await nextTick()}

async function selectFilter(host: HTMLElement, label: string, value: string) {
  const trigger = host.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label="${label}"]`)!
  trigger.click()
  await nextTick()
  const menu = document.getElementById(trigger.getAttribute('aria-controls') ?? '')
  const option = [...menu?.querySelectorAll<HTMLElement>('[role="option"]') ?? []]
    .find(item => item.textContent?.trim() === value)
  expect(option).toBeDefined()
  option?.click()
  await nextTick()
}

describe('Hague diagnostics panel', () => {
  it('starts collapsed and explains independent consent for CDP source reads', async () => {
    const host = document.createElement('div')
    const app = createApp(HagueDiagnostics)
    app.directive('hint', {})
    app.mount(host)
    await nextTick()
    expect(host.querySelector('details')?.open).toBe(false)
    expect(host.querySelector('.diagnostic-content')).toBeNull()
    await openPanel(host)
    expect(host.textContent).toContain('不会开启 CDP 深度脚本读取')
    expect(host.textContent).toContain('CDP 数据缺失')
    app.unmount()
  })
  it('collects safe live records after explicit toggle and reveals request details', async () => {
    clearDiagnosticEvents(); setDiagnosticMode(false)
    const host = document.createElement('div')
    const app = createApp(HagueDiagnostics); app.directive('hint', {}); app.mount(host); await openPanel(host)
    const checkbox = host.querySelector('input[type=checkbox]') as HTMLInputElement
    checkbox.checked = true; checkbox.dispatchEvent(new Event('change'))
    expect(isDiagnosticModeEnabled()).toBe(true)
    collectTraceEvent({ version: 1, source: 'application', phase: 'http.response', timestamp: new Date().toISOString(), traceId: 'trace-one', caseRunId: 'case-one', httpStatus: 403, body: 'PRIVATE_BODY', caseVolume: 'PRIVATE_CASE', headers: { Cookie: 'PRIVATE_COOKIE' } })
    await new Promise<void>(resolve => queueMicrotask(resolve)); await nextTick()
    await vi.waitFor(()=>expect(host.textContent).toContain('403'))
    const rowButton = host.querySelector('tbody button') as HTMLButtonElement
    rowButton.click(); await nextTick()
    expect(host.querySelector('pre')?.textContent).toContain('http.response')
    expect(host.textContent).not.toContain('PRIVATE_')
    expect(host.textContent).toContain('案件 1')
    app.unmount(); setDiagnosticMode(false); clearDiagnosticEvents()
  })
  it('bounds the timeline, filters safe fields and explains model evidence', async()=>{
    clearDiagnosticEvents();setDiagnosticMode(true)
    const timestamp=new Date().toISOString()
    for(let i=0;i<205;i++)collectTraceEvent({version:1,source:'application',traceId:'trace-one',caseRunId:'case-one',phase:'http.response',httpStatus:i===0?403:200,timestamp})
    collectTraceEvent({version:1,source:'application',traceId:'trace-one',caseRunId:'case-one',requestId:'req-model',phase:'dom.updated',domEvidenceSource:'application_model',timestamp,before:{designs:0},after:{designs:1}})
    const host=document.createElement('div');const app=createApp(HagueDiagnostics);app.directive('hint', {});app.mount(host);await openPanel(host);await nextTick()
    expect(host.querySelectorAll('tbody tr')).toHaveLength(200)
    const status=host.querySelector('[data-testid=research-status]')!
    expect(status.textContent).toContain('未采集')
    await selectFilter(host, 'HTTP 状态', '403')
    expect(host.querySelectorAll('tbody tr')).toHaveLength(1)
    await selectFilter(host, 'HTTP 状态', '全部')
    await selectFilter(host, '阶段', 'dom.updated')
    ;(host.querySelector('tbody button') as HTMLButtonElement).click();await nextTick()
    expect(host.textContent).toContain('DOM：application_model')
    expect(host.textContent).toContain('真实 DOM 变化须有同文档前后数值证据')
    app.unmount();setDiagnosticMode(false);clearDiagnosticEvents()
  })
  it('shows observed service status while application collection is off', async()=>{
    clearDiagnosticEvents();setDiagnosticMode(false)
    const host=document.createElement('div');const app=createApp(HagueDiagnostics);app.directive('hint', {});app.mount(host);await openPanel(host)
    receiveCdpTrace({version:1,source:'cdp',phase:'research.status',timestamp:new Date().toISOString(),mode:'research',researchState:'enabled',observerState:'connected',stats:{observedRequests:12,analyzedScripts:0}})
    await new Promise<void>(resolve=>queueMicrotask(resolve));await nextTick()
    await vi.waitFor(()=>expect(host.querySelector('[data-testid=research-status]')?.textContent).toContain('research'))
    expect(host.textContent).toContain('已观测请求12')
    expect(host.textContent).toContain('已分析脚本0')
    expect(host.textContent).toContain('AST 调用未采集')
    expect(host.querySelectorAll('tbody button')).toHaveLength(0)
    expect(host.querySelector('.diagnostic-empty')?.textContent).toContain('暂无请求记录')
    app.unmount()
  })
  it('shows runtime AST match results and skip reasons without heartbeat or static rows in execution', async()=>{
    clearDiagnosticEvents();setDiagnosticMode(true)
    const base={version:1,source:'cdp',timestamp:new Date().toISOString()}
    receiveCdpTrace({...base,phase:'research.status',mode:'basic',observerState:'connected',researchState:'off',businessStatus:'unknown',certainty:'unknown'})
    receiveCdpTrace({...base,phase:'correlation.resolved',cdpRequestId:'12.5',astCorrelationConfidence:'unmatched',unresolvedReasons:['missing_initiator']})
    receiveCdpTrace({...base,phase:'protocol.analyzed',astCallType:'PrimeFaces.ab',astConfidence:'static',sourceLocation:{scriptHash:'aca0fbee',line:24},form:'ApplicantForm'})
    receiveCdpTrace({...base,phase:'analysis.skipped',analysisKind:'ast',skipReason:'source_limit'})
    expect(getCollectorStats().events).toBe(3)
    const host=document.createElement('div');const app=createApp(HagueDiagnostics);app.directive('hint', {});app.mount(host);await openPanel(host)
    expect(host.querySelectorAll('tbody button')).toHaveLength(0)
    expect(host.textContent).toContain('基础监听仅采集网络事件')
    expect(host.textContent).toContain('请求没有脚本调用栈')
    expect(host.textContent).not.toContain('research.status')
    const buttons=[...host.querySelectorAll<HTMLButtonElement>('[aria-label="AST 证据类型"] button')]
    buttons[1].click();await nextTick()
    const call=host.querySelector<HTMLButtonElement>('.diagnostic-ast-list button')!
    expect(call.textContent).toBe('PrimeFaces.ab')
    call.click();await nextTick()
    expect(host.textContent).toContain('ApplicantForm')
    buttons[2].click();await nextTick()
    expect(host.textContent).toContain('达到脚本大小或数量上限')
    app.unmount();setDiagnosticMode(false);clearDiagnosticEvents()
  })
})
