<script setup lang="ts">
import { downloadNamedBlob } from '../../utils/download-blob'
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import { restoreDiagnosticEvents, clearDiagnosticEvents, getDiagnosticEvents, getResearchStatus, getCollectorStats, isDiagnosticModeEnabled, setDiagnosticMode, subscribeDiagnostics } from '../../hague/diagnostics/store'
import { buildDiagnosticReport, exportDiagnostics, isAstDiagnostic } from '../../hague/diagnostics/reports'
import { replayDiagnostics } from '../../hague/diagnostics/replay'
import { diffFingerprints, fingerprintProtocol } from '../../hague/diagnostics/fingerprint'
import type { TraceEvent } from '../../hague/diagnostics/trace'
import { analyzeEvidence } from '../../hague/diagnostics/evidence/evidence-model.mjs'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'

defineProps<{ skippedBeforeDraft?: boolean }>()
void restoreDiagnosticEvents()
const panelOpen = ref(false)
const enabled = ref(isDiagnosticModeEnabled())
const events = shallowRef(getDiagnosticEvents())
const researchStatus = ref(getResearchStatus())
const collectorStats = ref(getCollectorStats())
const filterKeys = ['operation','caseRunId','phase','httpStatus','errorStage','correlationConfidence','businessStatus'] as const
const filterLabels = {
  operation: '操作', caseRunId: '案件运行编号', phase: '阶段', httpStatus: 'HTTP 状态',
  errorStage: '失败阶段', correlationConfidence: '关联置信度', businessStatus: '业务状态',
} as const
const filters = ref<Record<string,string>>({})
const page = ref(0)
const expandedCases = ref(new Set<string>())
const expandedRequests = ref(new Set<string>())
function trackOpen(event: Event, key: string, expanded: Set<string>) {
  if ((event.target as HTMLDetailsElement).open) expanded.add(key)
  else expanded.delete(key)
}
const replay = shallowRef<TraceEvent[] | null>(null)
const replayName = ref('')
const selected = shallowRef<TraceEvent | null>(null)
function isSelected(event: TraceEvent): boolean {
  return selected.value === event || !!event.eventId && selected.value?.eventId === event.eventId
}
const replayError = ref('')
const report = computed(() => buildDiagnosticReport(replay.value ?? events.value))
const displayedStatus = computed(() => replay.value ? report.value.researchStatus : researchStatus.value)
const featureState = computed(() => {
  const status = displayedStatus.value
  if (!status) return '未收到服务状态。'
  if (status.observerState !== 'connected') return '当前没有连接到浏览器的 CDP 服务。'
  if (status.mode === 'basic') return '基础监听仅采集网络事件。AST 源码分析需要已授权的深度或研究模式。'
  if (status.researchState !== 'enabled' || !status.targetId) return '等待已授权的 eHague 目标。'
  return status.mode === 'research'
    ? '已启用 AST 源码分析、JSF 解析和请求关联。'
    : '已启用 AST 源码分析。请求关联和 JSF 解析需要研究模式。'
})
const filteredTimeline = computed(()=>report.value.timeline.filter(({event})=>filterKeys.every(key=>!filters.value[key] || String(event[key]??'')===filters.value[key])))
const pageCount = computed(()=>Math.max(1,Math.ceil(filteredTimeline.value.length/200)))
const currentPage = computed(()=>Math.min(page.value,pageCount.value-1))
const visibleTimeline = computed(()=>filteredTimeline.value.slice(currentPage.value*200,(currentPage.value+1)*200))
const filterOptions = computed(() => Object.fromEntries(filterKeys.map(key => [
  key,
  [{ value: '', label: '全部' }, ...[...new Set(report.value.timeline.flatMap(({event}) =>
    event[key] === undefined ? [] : [String(event[key])]
  ))].map(value => ({ value, label: value }))],
])))
const hasFilters = computed(() => filterKeys.some(key => Boolean(filters.value[key])))

function updateFilter(key: typeof filterKeys[number], value: string) {
  filters.value[key] = value
  page.value = 0
}

function resetFilters() {
  filters.value = {}
  page.value = 0
}

function leaveReplay() {
  replay.value = null
  selected.value = null
  replayName.value = ''
  replayError.value = ''
  resetFilters()
}
const selectedEvidence = computed(()=>selected.value && !isAstDiagnostic(selected.value) ? analyzeEvidence(report.value.events,selected.value) : null)
function phaseLabel(phase: TraceEvent['phase']): string {
  return phase === 'preflight.blocked' ? '草稿预检拦截' : phase
}
const statLabels = {observedRequests:'已观测请求',analyzedScripts:'已分析脚本',astCalls:'AST 调用',parsedResponses:'已解析 JSF 响应',exactCorrelations:'AST 源码精确关联',probableCorrelations:'AST 源码可能关联',ambiguousCorrelations:'AST 源码歧义关联',unmatchedEvents:'AST 源码未匹配',droppedDiagnostics:'丢弃的诊断事件'} as const
const astViews = {correlation: '请求关联', static: '静态调用', skipped: '跳过的分析'} as const
type AstView = keyof typeof astViews
const astGroups = computed(() => {
  const groups: Record<AstView, TraceEvent[]> = {correlation: [], static: [], skipped: []}
  for (const event of report.value.ast) {
    const group = event.phase === 'correlation.resolved' ? groups.correlation : event.phase === 'protocol.analyzed' ? groups.static : groups.skipped
    group.push(event)
  }
  return groups
})
const astView = ref<AstView|null>(null)
const selectedAstView = computed(() => astView.value ?? (astGroups.value.correlation.length ? 'correlation' : astGroups.value.static.length ? 'static' : astGroups.value.skipped.length ? 'skipped' : 'correlation'))
const confidenceLabels: Record<string,string> = {exact:'精确匹配',probable:'可能匹配',ambiguous:'多个候选',unmatched:'未匹配',static:'静态可解析',unresolved:'部分字段待解析',dynamic:'动态字段'}
const reasonLabels: Record<string,string> = {
  missing_initiator:'请求没有脚本调用栈', missing_ast_call:'采集到的脚本中没有匹配调用', source_location_missing:'调用位置未匹配已分析源码',
  script_identity_missing:'调用栈脚本缺少可核验的源码身份',
  multiple_candidates:'调用栈对应多个源码候选', dynamic_code:'调用含动态生成的代码', source_limit:'达到脚本大小或数量上限',
  time_limit:'分析超时', queue_limit:'分析队列达到上限', target_detached:'目标已断开', session_changed:'已切换浏览器会话',
  parse_error:'脚本无法解析', analysis_error:'分析过程失败', disabled:'研究模式未开启',
}
function astReasons(event: TraceEvent): string[] {
  return [...new Set([...(event.unresolvedReasons ?? []), ...(event.skipReason ? [event.skipReason] : [])])]
    .map(reason => reasonLabels[reason] ?? reason)
}
const astOutcomes = computed(() => {
  const counts = new Map<string,number>()
  for (const event of astGroups.value.correlation) {
    const label = confidenceLabels[event.astCorrelationConfidence ?? ''] ?? '未记录关联结果'
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return [...counts]
})
const selectedRuntime = computed(() => {
  const anchor = selected.value
  if (anchor?.phase !== 'correlation.resolved' || !anchor.sessionId || !anchor.cdpRequestId) return null
  const matching = report.value.timeline.map(({event})=>event).filter(event =>
    event.source === 'cdp' && event.sessionId === anchor.sessionId && event.cdpRequestId === anchor.cdpRequestId &&
    (['targetId','frameId','loaderId'] as const).every(key=>!event[key] || !anchor[key] || event[key] === anchor[key]))
  return {
    request:matching.find(event=>event.httpMethod && event.urlPath),
    response:matching.filter(event=>event.httpStatus != null).at(-1),
    protocol:matching.filter(event=>event.protocolStatus && event.protocolStatus !== 'not_observed').at(-1),
    found:matching.length>0,
  }
})
const fingerprintChange = computed(() => {
  const structures = report.value.events.filter(e => e.before || e.after)
  const first = structures[0]?.before
  const last = structures.at(-1)?.after
  if (!first || !last) return null
  return diffFingerprints(fingerprintProtocol({ forms: first.forms, components: first.components }), fingerprintProtocol({ forms: last.forms, components: last.components }))
})
const stop = subscribeDiagnostics(next => { events.value = next as TraceEvent[]; enabled.value = isDiagnosticModeEnabled(); researchStatus.value = getResearchStatus(); collectorStats.value = getCollectorStats() })
onBeforeUnmount(stop)
function toggle(event: Event) { enabled.value = (event.target as HTMLInputElement).checked; setDiagnosticMode(enabled.value) }
function download(format: 'json' | 'jsonl' | 'markdown') {
  const records = !replay.value && displayedStatus.value ? [...report.value.events.slice(-4999), displayedStatus.value] : report.value.events
  const content = exportDiagnostics(records, format, replay.value ? 'offline-replay' : 'observed')
  const { extension, mime } = {
    json: { extension: 'json', mime: 'application/json' },
    jsonl: { extension: 'jsonl', mime: 'application/x-ndjson' },
    markdown: { extension: 'md', mime: 'text/markdown' },
  }[format]
  downloadNamedBlob(new Blob([content], { type: mime }), `hague-${replay.value ? 'offline-replay' : 'diagnostics'}.${extension}`)
}
async function importReplay(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  input.value = ''
  replayError.value = ''
  if (file.size > 2_000_000) { replayError.value = '回放文件超过上限'; return }
  try {
    replay.value = replayDiagnostics(await file.text()).report.events
    replayName.value = file.name
    selected.value = null
    resetFilters()
  }
  catch { replayError.value = '回放数据无效、版本不支持或超过上限' }
}
</script>

<template>
  <details class="hague-diagnostics" @toggle.self="panelOpen = ($event.target as HTMLDetailsElement).open">
    <summary class="diagnostic-heading">
      <span class="diagnostic-chevron" aria-hidden="true"></span>
      <span class="diagnostic-title">协议诊断</span>
      <span class="diagnostic-chip">{{ (replay ?? events).length }} 个事件</span>
    </summary>
    <div v-if="panelOpen" class="diagnostic-content">
      <div class="diagnostic-overview">
        <section class="diagnostic-card">
          <header class="diagnostic-section-heading">
            <h4>采集概览</h4>
            <label class="diagnostic-toggle">
              <input type="checkbox" role="switch" :checked="enabled" @change="toggle">
              应用内诊断采集
            </label>
          </header>
          <p class="diagnostic-muted">此开关不会开启 CDP 深度脚本读取。研究模式随已授权 CDP 服务开启，事件仅保留结构信息。</p>
          <div class="diagnostic-status" role="status">
            <span class="diagnostic-chip">{{ replay ? '离线回放' : '当前应用观测记录' }}</span>
            <span class="diagnostic-chip" :class="{ 'diagnostic-chip--muted': report.summary.cdpMissing }">
              {{ report.summary.cdpMissing ? 'CDP 数据缺失' : '存在 CDP 观测记录' }}
            </span>
          </div>
          <p v-if="replay" class="diagnostic-muted">离线回放仅重建分析状态，不执行业务请求。</p>
          <dl class="diagnostic-metrics">
            <div><dt>应用事件</dt><dd>{{ collectorStats.events }}</dd></div>
            <div><dt>采集字节</dt><dd>{{ collectorStats.bytes }}</dd></div>
            <div><dt>应用丢弃事件</dt><dd>{{ collectorStats.droppedEvents }}</dd></div>
          </dl>
        </section>
        <section class="diagnostic-card">
          <header class="diagnostic-section-heading"><h4>CDP 服务</h4></header>
          <p class="diagnostic-status" data-testid="research-status">
            <span class="diagnostic-chip">模式 {{ displayedStatus?.mode ?? '未采集' }}</span>
            <span class="diagnostic-chip">研究 {{ displayedStatus?.researchState ?? '未采集' }}</span>
            <span class="diagnostic-chip">连接 {{ displayedStatus?.observerState ?? '未采集' }}</span>
          </p>
          <p class="diagnostic-muted diagnostic-wrap">目标 {{ displayedStatus?.targetId ?? '未指定' }} · 更新 {{ displayedStatus?.timestamp ?? '未采集' }}</p>
          <p class="diagnostic-muted">{{ featureState }}</p>
          <p v-if="displayedStatus?.statsScope === 'last_session'" class="diagnostic-muted">下方计数来自最近一次研究会话。</p>
        </section>
        <dl class="diagnostic-metrics research-stats" aria-label="CDP 服务统计">
          <div v-for="(label,key) in statLabels" :key="key"><dt>{{ label }}</dt><dd>{{ displayedStatus?.stats?.[key] ?? '未采集' }}</dd></div>
        </dl>
      </div>
      <div class="diagnostic-toolbar">
        <div class="diagnostic-actions" role="group" aria-label="导出诊断">
          <button v-for="format in (['jsonl', 'json', 'markdown'] as const)" :key="format" class="ghost" type="button" @click="download(format)">导出 {{ format }}</button>
        </div>
        <div class="diagnostic-actions">
          <label class="ghost diagnostic-upload">
            <input type="file" accept=".json,.jsonl" aria-label="选择离线回放文件" @change="importReplay">
            离线回放
          </label>
          <span v-if="replayName" class="diagnostic-file" :title="replayName">{{ replayName }}</span>
          <button v-if="replay" class="ghost" type="button" @click="leaveReplay">返回当前观测</button>
          <button class="ghost diagnostic-clear" type="button" @click="clearDiagnosticEvents(); selected = null">清空应用记录</button>
        </div>
      </div>
      <p v-if="replayError" class="diagnostic-alert" role="alert">{{ replayError }}</p>
      <section class="diagnostic-card">
        <header class="diagnostic-section-heading"><h4>故障与证据</h4></header>
        <p v-if="skippedBeforeDraft && !replay" class="diagnostic-muted">最近一批全部跳过，未开始草稿写入。请在案件卡片查看预检原因。</p>
        <p v-if="!report.summary.executionCount" class="diagnostic-muted">尚未采集到草稿执行或请求记录。CDP 服务状态与 AST 静态调用见各自面板。</p>
        <dl v-else class="diagnostic-evidence">
          <div><dt>首个可证明失败</dt><dd>{{ report.summary.firstProvenFailure?.errorCode ?? report.summary.firstProvenFailure?.phase ?? '未发现失败证据' }} <template v-if="report.summary.firstProvenFailure?.operation">· {{ report.summary.firstProvenFailure.operation }}</template></dd></div>
          <div><dt>尚待核对的业务事件</dt><dd>{{ report.summary.firstUncertainEvent?.phase ?? '未发现待核对事件' }}</dd></div>
          <div><dt>业务回执</dt><dd>{{ report.summary.confirmedSuccess ? '已核验至少一个步骤' : '未采集权威回执' }}</dd></div>
          <div><dt>恢复决定</dt><dd>{{ {completed:'已核验完成',retry:'已授权重试',unknown:'尚无恢复决定'}[report.summary.recoveryDecision] ?? '尚无恢复决定' }}</dd></div>
        </dl>
        <p v-if="report.summary.unresolvedWrite" class="diagnostic-muted">存在结果待确认的写入。请到 WIPO Draft(s) 或 Summary 核对检查点。</p>
        <p v-if="report.summary.preflightBlocked" class="diagnostic-muted">有 {{ report.summary.preflightBlocked }} 次草稿在本地预检时被拦截。打开对应案件可查看原因。</p>
      </section>
      <section class="diagnostic-card diagnostic-timeline">
        <header class="diagnostic-section-heading">
          <h4>请求时间线</h4>
          <button v-if="hasFilters" class="ghost" type="button" @click="resetFilters">清除筛选</button>
        </header>
        <div class="diagnostic-filters">
          <div v-for="key in filterKeys" :key="key" class="diagnostic-filter">
            <span>{{ filterLabels[key] }}</span>
            <ThemeSelect :model-value="filters[key] ?? ''" :options="filterOptions[key]" :aria-label="filterLabels[key]" @update:model-value="updateFilter(key, $event)" />
          </div>
        </div>
        <div class="diagnostic-scroll" role="region" aria-label="请求时间线表格，可横向滚动" tabindex="0"><table>
        <thead><tr><th>案件 / 步骤</th><th>时间 / 耗时</th><th>阶段 / 请求</th><th>HTTP / 类型</th><th>协议 / 业务</th><th>证据关联</th></tr></thead>
        <tbody><tr v-for="({alias, event}, index) in visibleTimeline" :key="index">
          <td>{{ event.caseRunId ? alias : '仅观测' }}<template v-if="event.stepIndex !== undefined"> / {{ event.stepIndex }}</template></td><td>{{ event.timestamp }}<template v-if="event.durationMs !== undefined"> · {{ event.durationMs }} ms</template></td>
          <td><button class="diagnostic-request" type="button" :aria-pressed="isSelected(event)" @click="selected = event">{{ phaseLabel(event.phase) }}</button><span v-if="event.urlPath" class="diagnostic-path">{{ event.httpMethod }} {{ event.urlPath }}</span></td>
          <td>{{ event.httpStatus ?? (event.phase === 'request.failed' ? '无 HTTP 回执' : '—') }}<template v-if="event.responseType && event.responseType !== 'unknown'"> · {{ event.responseType }}</template></td>
          <td>{{ event.protocolStatus && event.protocolStatus !== 'not_observed' ? event.protocolStatus : '—' }}<template v-if="event.businessStatus && event.businessStatus !== 'unknown'"> · {{ event.businessStatus }}</template></td>
          <td>{{ event.source === 'application' ? '应用内 Trace' : event.source === 'fixture' ? '离线样本' : 'CDP' }}<template v-if="event.correlationConfidence"> · {{ confidenceLabels[event.correlationConfidence] }}</template></td>
        </tr><tr v-if="!visibleTimeline.length"><td colspan="6" class="diagnostic-empty">{{ hasFilters ? '没有符合筛选条件的事件' : '暂无请求记录' }}</td></tr></tbody>
      </table></div>
        <footer class="diagnostic-pagination">
          <span class="diagnostic-muted">{{ filteredTimeline.length }} 个匹配事件 · 第 {{ currentPage + 1 }} / {{ pageCount }} 页（每页最多 200）</span>
          <div class="diagnostic-actions">
            <button class="ghost" type="button" :disabled="currentPage === 0" @click="page = currentPage - 1">上一页</button>
            <button class="ghost" type="button" :disabled="currentPage + 1 >= pageCount" @click="page = currentPage + 1">下一页</button>
          </div>
        </footer>
      </section>
      <details v-if="selected && !isAstDiagnostic(selected)" class="diagnostic-card diagnostic-detail" open><summary>请求详情 · {{ selected.phase }}</summary><p>{{ selectedEvidence?.explanation }}</p><p>application_model 是应用模型，expected_only 是协议预期；真实 DOM 变化须有同文档前后数值证据。</p><ul v-if="selectedEvidence?.missingEvidence.length"><li v-for="missing in selectedEvidence.missingEvidence" :key="missing">{{ missing }}</li></ul><pre>{{ JSON.stringify(selected, null, 2) }}</pre></details>
      <section class="diagnostic-card diagnostic-detail">
      <header class="diagnostic-section-heading"><h4>批次执行树</h4></header>
      <p v-if="!report.tree.length" class="diagnostic-muted">暂无案件或步骤记录。</p>
      <details v-for="item in report.tree" :key="item.caseRunId" @toggle.stop="trackOpen($event, item.caseRunId, expandedCases)"><summary>{{ item.alias }}</summary>
        <template v-if="expandedCases.has(item.caseRunId)"><details v-for="(step,stepNumber) in item.steps" :key="stepNumber"><summary>步骤 {{ step.stepIndex ?? '未标记' }}</summary><p>{{ step.evidence.explanation }}</p>
          <details v-for="request in step.requests" :key="request.id" @toggle.stop="trackOpen($event, request.id, expandedRequests)"><summary>{{ request.events[0]?.requestId ?? request.events[0]?.cdpRequestId ?? '步骤证据（未发生或未标记请求）' }}</summary>
            <ul v-if="expandedRequests.has(request.id)"><li v-for="(event, index) in request.events.slice(0,200)" :key="index"><button class="diagnostic-request" type="button" @click="selected = event">{{ event.phase }}</button> · {{ event.protocolStatus }} · {{ event.businessStatus }}</li><li v-if="request.events.length > 200">更多记录可通过时间线筛选和导出查看。</li></ul>
          </details>
        </details></template>
      </details>
      </section>
      <section class="diagnostic-card diagnostic-detail">
      <header class="diagnostic-section-heading"><h4>AST 协议分析</h4></header>
      <p class="diagnostic-muted">静态调用来自源码。请求关联显示运行时调用栈与源码位置的匹配结果。</p>
      <div class="diagnostic-actions" role="group" aria-label="AST 证据类型">
        <button v-for="(label,key) in astViews" :key="key" type="button" class="ghost" :aria-pressed="selectedAstView === key" @click="astView = key; selected = null">{{ label }} · {{ astGroups[key].length }}</button>
      </div>
      <p v-if="selectedAstView === 'correlation' && astOutcomes.length" class="diagnostic-status">
        <span v-for="[label,count] in astOutcomes" :key="label" class="diagnostic-chip">{{ label }} {{ count }}</span>
      </p>
      <p v-if="!astGroups[selectedAstView].length" class="diagnostic-empty">{{ report.ast.length ? '此类型暂无记录。' : featureState }}</p>
      <p v-else-if="astGroups[selectedAstView].length > 200" class="diagnostic-muted">显示最近 200 条。可导出完整记录。</p>
      <ul v-if="astGroups[selectedAstView].length" class="diagnostic-ast-list">
        <li v-for="(event,index) in astGroups[selectedAstView].slice(-200).reverse()" :key="event.eventId ?? index">
          <button class="diagnostic-request" type="button" :aria-pressed="isSelected(event)" @click="astView = selectedAstView; selected = event">{{ event.astCallType ?? (event.phase === 'analysis.skipped' ? '分析跳过' : '查看关联') }}</button>
          <span v-if="event.astCorrelationConfidence || event.astConfidence"> · {{ confidenceLabels[event.astCorrelationConfidence ?? event.astConfidence ?? ''] }}</span>
          <span v-if="event.cdpRequestId"> · 请求 {{ event.cdpRequestId }}</span>
          <span v-if="event.sourceLocation?.line !== undefined"> · 源码 {{ event.sourceLocation.line }}:{{ event.sourceLocation.column ?? '—' }}</span>
          <span v-if="astReasons(event).length"> · {{ astReasons(event).join('、') }}</span>
          <dl v-if="isSelected(event)" class="diagnostic-evidence">
            <div v-if="event.phase === 'correlation.resolved'"><dt>同会话请求</dt><dd>{{ selectedRuntime?.request ? `${selectedRuntime.request.httpMethod} ${selectedRuntime.request.urlPath}` : selectedRuntime?.found ? '已定位请求记录' : '请求证据未收录' }}</dd></div>
            <div v-if="selectedRuntime?.response || selectedRuntime?.protocol"><dt>HTTP / 协议</dt><dd>{{ [selectedRuntime.response?.httpStatus, selectedRuntime.protocol?.protocolStatus].filter(Boolean).join(' / ') }}</dd></div>
            <div v-if="event.sourceLocation?.scriptHash"><dt>脚本指纹</dt><dd class="diagnostic-wrap">{{ event.sourceLocation.scriptHash }}</dd></div>
            <div v-if="event.form || event.sourceComponent"><dt>表单 / 组件</dt><dd>{{ [event.form,event.sourceComponent].filter(Boolean).join(' / ') }}</dd></div>
            <div v-if="event.update || event.process"><dt>处理范围 / 更新目标</dt><dd>{{ [event.process,event.update].filter(Boolean).join(' / ') }}</dd></div>
            <div v-if="event.parameterNames?.length"><dt>参数名称</dt><dd>{{ event.parameterNames.join('、') }}</dd></div>
            <div v-if="!event.sourceLocation?.scriptHash && !event.form && !event.sourceComponent && !event.update && !event.process && !event.parameterNames?.length"><dt>源码详情</dt><dd>此记录未采集到源码元数据。</dd></div>
          </dl>
        </li>
      </ul>
      <p>本次首尾结构指纹：{{ fingerprintChange ? (fingerprintChange.changed ? '存在结构变化' : '未检测到结构变化') : '快照证据不足' }}。仅比较已采集表单与组件，不推断协议兼容。</p>
      <pre v-if="fingerprintChange?.changed">{{ JSON.stringify(fingerprintChange, null, 2) }}</pre>
      </section>
    </div>
  </details>
</template>

<style scoped>
.hague-diagnostics {
  --diagnostic-tint: color-mix(in srgb, var(--pink) 6%, var(--card));
  --diagnostic-accent: color-mix(in srgb, var(--pink) 24%, var(--line));
  --diagnostic-muted: color-mix(in srgb, var(--text) 70%, var(--sub));
  min-width: 0;
  margin: 12px 0;
  border: 1px solid var(--diagnostic-accent);
  border-radius: 18px;
  background: var(--diagnostic-tint);
  color: var(--text);
  font-size: 13px;
  line-height: 1.55;
}
summary { cursor: pointer; font-weight: 650; }
.diagnostic-heading {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 13px 16px;
  border-radius: 17px;
  background: var(--card);
  list-style: none;
}
.diagnostic-heading::-webkit-details-marker { display: none; }
.diagnostic-heading:focus-visible,
.diagnostic-scroll:focus-visible,
.diagnostic-upload:focus-within { outline: 2px solid var(--focus); outline-offset: 2px; }
.diagnostic-title { font-size: 15px; }
.diagnostic-chevron {
  width: 8px;
  height: 8px;
  margin: 0 4px;
  border-right: 2px solid var(--focus);
  border-bottom: 2px solid var(--focus);
  transform: rotate(-45deg);
}
.hague-diagnostics[open] > .diagnostic-heading {
  border-bottom: 1px solid var(--line);
  border-radius: 17px 17px 0 0;
}
.hague-diagnostics[open] > .diagnostic-heading .diagnostic-chevron { transform: translateY(-2px) rotate(45deg); }
.diagnostic-content { display: grid; gap: 14px; min-width: 0; padding: 14px; }
.diagnostic-overview { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr)); gap: 14px; }
.diagnostic-card { min-width: 0; padding: 15px; border: 1px solid var(--line); border-radius: 14px; background: var(--card); }
.diagnostic-section-heading, .diagnostic-toolbar, .diagnostic-pagination {
  display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px 12px;
}
.diagnostic-section-heading h4 { margin: 0; font-size: 14px; }
.diagnostic-card p { margin: 8px 0 0; }
.diagnostic-muted { color: var(--diagnostic-muted); }
.diagnostic-status, .diagnostic-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; }
.diagnostic-status { margin-top: 9px; }
.diagnostic-chip {
  display: inline-flex;
  align-items: center;
  width: fit-content;
  min-height: 23px;
  padding: 2px 9px;
  border: 1px solid var(--diagnostic-accent);
  border-radius: 999px;
  background: var(--diagnostic-tint);
  color: var(--focus);
  font-size: 12px;
}
.diagnostic-chip--muted { border-color: var(--line); background: var(--card); color: var(--diagnostic-muted); }
.diagnostic-toggle { display: inline-flex; align-items: center; gap: 6px; font-weight: 650; cursor: pointer; }
.diagnostic-toggle input {
  appearance: none; display: inline-flex; align-items: center; width: 32px; height: 18px; margin: 0; padding: 2px;
  border: 1px solid var(--diagnostic-accent); border-radius: 999px; background: var(--diagnostic-tint); cursor: inherit;
}
.diagnostic-toggle input::before {
  content: ''; width: 12px; height: 12px; border-radius: 50%; background: var(--card);
  box-shadow: 0 0 0 1px var(--diagnostic-accent);
}
.diagnostic-toggle input:checked { justify-content: flex-end; border-color: var(--pink); background: var(--pink); }
@media (forced-colors: active) {
  .diagnostic-toggle input { appearance: auto; }
  .diagnostic-toggle input::before { display: none; }
}
.diagnostic-metrics, .diagnostic-evidence {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 140px), 1fr)); gap: 8px;
  margin: 11px 0 0;
}
.diagnostic-metrics > div, .diagnostic-evidence > div {
  min-width: 0; padding: 8px 10px; border: 1px solid var(--line); border-radius: 10px; background: var(--diagnostic-tint);
}
.research-stats { grid-column: 1 / -1; grid-template-columns: repeat(auto-fit, minmax(min(100%, 125px), 1fr)); margin: 0; }
.research-stats > div { background: var(--card); }
dt { font-size: 12px; color: var(--diagnostic-muted); }
dd { margin: 2px 0 0; font-weight: 650; overflow-wrap: anywhere; }
.diagnostic-evidence { grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr)); }
.diagnostic-toolbar { padding: 9px 10px; border: 1px solid var(--line); border-radius: 13px; background: var(--card); }
.diagnostic-content .ghost { min-height: 32px; height: auto; padding: 5px 10px; line-height: 1.5; font-weight: 600; color: var(--text); }
.diagnostic-content .ghost:not(:disabled):hover { border-color: var(--diagnostic-accent); background: var(--diagnostic-tint); }
.diagnostic-content .ghost:disabled { cursor: default; opacity: .5; }
.diagnostic-content .diagnostic-clear { color: var(--focus); }
.diagnostic-upload { position: relative; display: inline-flex; align-items: center; cursor: pointer; }
.diagnostic-upload input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.diagnostic-file { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.diagnostic-alert { margin: 0; padding: 10px 12px; border: 1px solid var(--diagnostic-accent); border-radius: 10px; color: var(--focus); }
.diagnostic-filters {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 140px), 1fr)); gap: 10px; margin: 12px 0;
}
.diagnostic-filter { display: grid; gap: 4px; min-width: 0; }
.diagnostic-filter > span { font-size: 12px; font-weight: 650; color: var(--diagnostic-muted); }
.diagnostic-filter :deep(.theme-select) { width: 100%; min-width: 0; }
.diagnostic-scroll { overflow: auto; max-height: 400px; border: 1px solid var(--line); border-radius: 11px; }
table { border-collapse: separate; border-spacing: 0; width: 100%; min-width: 880px; text-align: left; }
td, th { padding: 9px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { position: sticky; top: 0; z-index: 1; background: var(--diagnostic-tint); white-space: nowrap; }
tbody tr:last-child td { border-bottom: 0; }
tbody tr:hover { background: var(--diagnostic-tint); }
.diagnostic-request {
  max-width: 100%; padding: 3px 8px; border: 1px solid var(--diagnostic-accent); border-radius: 8px;
  background: var(--diagnostic-tint); color: var(--focus); font: inherit; overflow-wrap: anywhere;
}
.diagnostic-request:hover, .diagnostic-request[aria-pressed='true'] { border-color: var(--focus); }
.diagnostic-actions button[aria-pressed='true'] { border-color: var(--focus); }
.diagnostic-ast-list { max-height: 24rem; overflow: auto; }
.diagnostic-ast-list > li { padding-block: 6px; }
.diagnostic-path { display: block; margin-top: 3px; overflow-wrap: anywhere; color: var(--diagnostic-muted); }
.diagnostic-empty { padding: 24px 12px; text-align: center; color: var(--diagnostic-muted); }
.diagnostic-pagination { margin-top: 10px; }
.diagnostic-wrap, .diagnostic-detail { overflow-wrap: anywhere; }
.diagnostic-detail details { margin-top: 8px; padding: 7px 9px; border: 1px solid var(--line); border-radius: 9px; }
.diagnostic-detail ul { margin: 8px 0; padding-inline-start: 22px; }
pre {
  overflow: auto; max-height: 360px; padding: 10px; border: 1px solid var(--line); border-radius: 9px;
  background: var(--diagnostic-tint); white-space: pre-wrap; overflow-wrap: anywhere;
}
@media (max-width: 600px) {
  .diagnostic-content { padding: 9px; gap: 10px; }
  .diagnostic-card { padding: 11px; }
}
</style>
