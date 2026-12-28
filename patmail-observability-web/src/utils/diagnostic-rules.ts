import type { DiagnosticSummary, SpanRecord } from '../models/diagnostics'

interface ErrorGuidanceRule {
  match: (code: string, category: string) => boolean
  title: string
  steps: string[]
}

const GUIDANCE_RULES: readonly ErrorGuidanceRule[] = [
  {
    match: (code, cat) => cat === 'RATE_LIMITED' || code.includes('RATE_LIMIT') || code.includes('429'),
    title: '上游接口限流或触发频率保护',
    steps: [
      '检查同时间段内是否存在多终端并发或重试风暴。',
      '确认退避重试间隔是否符合目标系统策略。',
      '核对失败步骤是否已产生可恢复的 WAL 待核验状态。',
    ],
  },
  {
    match: (code, cat) => cat === 'AUTH_EXPIRED' || code.includes('AUTH') || code.includes('401') || code.includes('TOKEN'),
    title: '目标业务系统会话或凭证失效',
    steps: [
      '引导用户在业务标签页重新登录对应系统，确认会话未过期。',
      '检查扩展版本与会话保活/检测逻辑是否存在已知回归。',
      '禁止在诊断日志中记录 Cookie 或 Token 原文。',
    ],
  },
  {
    match: (code, cat) => cat === 'TIMEOUT' || code.includes('TIMEOUT') || code.includes('ABORT'),
    title: '请求或步骤执行超时',
    steps: [
      '查看瀑布图中超时步骤的耗时分布与并发关系。',
      '对比同工作流不同扩展版本的 P95 耗时是否显著升高。',
      '核实网络连通性与目标页面响应速度。',
    ],
  },
  {
    match: (code, cat) => cat === 'NETWORK' || code.includes('NETWORK') || code.includes('FETCH_FAILED'),
    title: '网络连接异常或目标站点不可达',
    steps: [
      '确认终端是否处于离线或内网代理切换状态。',
      '检查失败步骤是否自动入队等待下次重试。',
    ],
  },
  {
    match: (code, cat) => cat === 'SELECTOR' || cat === 'DOM_CHANGED' || code.includes('SELECTOR'),
    title: '目标页面结构变化导致元素定位失败',
    steps: [
      '检查目标业务系统近期是否升级了前端页面。',
      '对照最近一次成功运行的扩展版本与步骤名称。',
      '更新选择器兼容逻辑后验证 Chrome 108 与最新版浏览器。',
    ],
  },
  {
    match: (code, cat) => cat === 'WAL' || code.includes('WAL') || code.includes('RECEIPT'),
    title: '写操作 WAL 待核验或回执不明确',
    steps: [
      '不要在未确认业务系统实际状态前强制重复提交。',
      '核对步骤 side_effect_state 与上游最终回执记录。',
    ],
  },
  {
    match: (code, cat) => cat === 'SCHEMA' || code.includes('SCHEMA') || code.includes('PARSE'),
    title: '响应格式或业务数据解析异常',
    steps: [
      '核查目标系统返回字段是否新增枚举或为空值。',
      '确认遥测契约版本与测量目录是否匹配。',
    ],
  },
]

export function buildDiagnosticSummary(
  spans: readonly SpanRecord[],
  extensionVersion: string | null = null,
): DiagnosticSummary | null {
  if (!spans.length) return null
  const failedSpan =
    spans.find(s => s.outcome_status === 'failed' || s.event_type.endsWith('.failed') || s.severity === 'error') ?? null
  if (!failedSpan) return null

  const errorCode = (failedSpan.error_code || 'UNKNOWN').toUpperCase()
  const errorCategory = (failedSpan.error_category || 'UNKNOWN').toUpperCase()
  const retryCount = spans.filter(s => s.event_type === 'step.retried').length
  const matched = GUIDANCE_RULES.find(r => r.match(errorCode, errorCategory))

  const isUnknown = !matched && errorCode === 'UNKNOWN' && errorCategory === 'UNKNOWN'

  return {
    failedStep: failedSpan.step_id || failedSpan.capability_id || failedSpan.event_type,
    errorCategory,
    errorCode,
    componentId: failedSpan.capability_id || failedSpan.step_id || null,
    recoverable: failedSpan.side_effect_state !== 'irreversible_committed',
    retryCount,
    durationMs: failedSpan.duration_ms,
    extensionVersion,
    guidanceTitle: matched ? matched.title : '暂无预置根因规则（保留原始安全字段）',
    guidanceSteps: matched
      ? matched.steps
      : [
          '当前错误码未匹配已知排查规则，请避免主观推断根因。',
          '结合事件时间线、前置步骤输出状态与同指纹影响范围进一步定位。',
        ],
    isUnknown,
  }
}
