import type { NetworkApiEndpointItem } from '../models/diagnostics'
import type { CsvColumn } from './csv-export'

const TRANSPORT_LABEL_MAP: Record<string, string> = {
  'ext-fetch': '扩展 Fetch',
  'ext-xhr': '扩展 XHR',
  'sw-fetch': '后台 Fetch',
  'content-fetch': '脚本 Fetch',
  'content-xhr': '脚本 XHR',
  'page-world-fetch': '页内 Fetch',
  'page-world-xhr': '页内 XHR',
  'llm-fetch': '大模型 Fetch',
  'chrome-download': '浏览器下载',
  'extension-bridge': '桥接 RPC',
}

export function transportLabelZh(transport: string): string {
  if (!transport) return '未知'
  return TRANSPORT_LABEL_MAP[transport] ?? transport
}

export function methodBadgeClass(method: string): string {
  const m = (method || '').toUpperCase()
  if (m === 'GET') return 'ok'
  if (m === 'POST') return 'info'
  if (m === 'PUT' || m === 'PATCH') return 'warn'
  if (m === 'DELETE') return 'err'
  return 'neutral'
}

export function statusCodeClass(code: string): string {
  if (code === 'cancelled') return 'neutral'
  if (code.startsWith('2') || code.startsWith('3') || code === 'ok') return 'ok'
  if (code.startsWith('4')) return 'warn'
  return 'err'
}

export function formatSuccessSubtext(summary?: {
  failedCount?: number
  timeoutCount?: number
  cancelledCount?: number
}): string {
  const parts = [`异常 ${summary?.failedCount ?? 0}`, `超时 ${summary?.timeoutCount ?? 0}`]
  if ((summary?.cancelledCount ?? 0) > 0) {
    parts.push(`取消 ${summary?.cancelledCount ?? 0}`)
  }
  return parts.join(' · ')
}

export function buildNetworkApiCsvColumns(
  wfDisplayName: (id: string) => string,
): CsvColumn<NetworkApiEndpointItem>[] {
  return [
    { label: '域名', value: i => i.apiHost },
    { label: '方法', value: i => i.httpMethod },
    { label: '接口路径', value: i => i.apiPath },
    { label: '动作', value: i => i.apiAction || '' },
    { label: '通道', value: i => transportLabelZh(i.transport) },
    { label: '原始通道', value: i => i.transport },
    { label: '关联工作流', value: i => i.workflows.map(w => wfDisplayName(w.workflowId)).join(' / ') },
    { label: '调用量', value: i => i.totalCount },
    { label: '失败量', value: i => i.failedCount },
    { label: '成功率', value: i => (i.successRate === null ? '' : `${(i.successRate * 100).toFixed(1)}%`) },
    { label: 'P50(ms)', value: i => i.p50DurationMs ?? '' },
    { label: 'P95(ms)', value: i => i.p95DurationMs ?? '' },
    {
      label: '状态码分布',
      value: i =>
        Object.entries(i.statusCodes)
          .map(([k, v]) => `${k}:${v}`)
          .join(' '),
    },
  ]
}
