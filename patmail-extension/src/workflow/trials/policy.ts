// Independent, versioned, default-deny TrialPolicy for Phase 14.8.
// Keyed strictly by (capabilityId, capabilityVersion).
// Never hardcoded to workflow IDs or business titles.

import {
  TRIAL_POLICY_VERSION,
  type TrialPolicyEntry,
  type TrialPolicySnapshot,
} from './contracts'

export const DEFAULT_TRIAL_POLICY_ENTRIES: readonly TrialPolicyEntry[] = [
  {
    capabilityId: 'file.parse-table',
    capabilityVersion: 1,
    enabled: true,
    mode: 'pure-local',
    executorKey: 'trial.parse-table',
    effectSet: [],
    testRef: 'tests/unit/workflow-trials/trials-policy-compiler.test.ts#T02',
    reason: '纯本地表格/CSV 文本解析，无网络、无存储、无文件下载。',
    defaultOutputSummary: '结构化记录数组与条数',
  },
  {
    capabilityId: 'data.filter-records',
    capabilityVersion: 1,
    enabled: true,
    mode: 'pure-local',
    executorKey: 'trial.filter-records',
    effectSet: [],
    testRef: 'tests/unit/workflow-trials/trials-policy-compiler.test.ts#T02',
    reason: '纯本地记录过滤算法，无副作用。',
    defaultOutputSummary: '过滤后记录数组与匹配数量',
  },
  {
    capabilityId: 'data.deduplicate-records',
    capabilityVersion: 1,
    enabled: true,
    mode: 'pure-local',
    executorKey: 'trial.deduplicate-records',
    effectSet: [],
    testRef: 'tests/unit/workflow-trials/trials-policy-compiler.test.ts#T02',
    reason: '纯本地记录去重算法，无副作用。',
    defaultOutputSummary: '去重后记录数组与移除数量',
  },
  {
    capabilityId: 'easy.query-records',
    capabilityVersion: 1,
    enabled: true,
    mode: 'fixture',
    executorKey: 'trial.easy-query-fixture',
    effectSet: ['synthetic-fixture-read'],
    testRef: 'tests/unit/workflow-trials/trials-policy-compiler.test.ts#T08',
    fixtureId: 'synthetic-easy-records-v1',
    reason: '仅允许使用离线合成夹具数据，严禁发起任何真实知易通查询请求。',
    defaultOutputSummary: '合成夹具记录集（标明「合成数据」）',
  },
  {
    capabilityId: 'excel.export-sheet',
    capabilityVersion: 1,
    enabled: true,
    mode: 'artifact-preview',
    executorKey: 'trial.excel-preview',
    effectSet: ['preview-only'],
    testRef: 'tests/unit/workflow-trials/trials-policy-compiler.test.ts#T09',
    reason: '仅生成列/行计数与表头预览，严禁生成真实 XLSX 字节、Blob 或下载。',
    defaultOutputSummary: 'Excel 结构预览（0 字节落盘、未下载）',
  },
  {
    capabilityId: 'manual.confirm',
    capabilityVersion: 1,
    enabled: true,
    mode: 'manual-pause',
    executorKey: 'trial.manual-confirm',
    effectSet: ['human-pause'],
    testRef: 'tests/unit/workflow-trials/trials-runner-lifecycle.test.ts#T10',
    requiresHumanConfirm: true,
    reason: '必须在试运行中真实暂停，默认未确认，等待用户一次性确认或拒绝。',
    defaultOutputSummary: '人工核对确认结果',
  },
  {
    capabilityId: 'file.extract-wenhao',
    capabilityVersion: 1,
    enabled: false,
    mode: 'pure-local',
    executorKey: 'trial.disabled',
    effectSet: [],
    testRef: 'tests/unit/workflow-trials/trials-policy-compiler.test.ts#T07',
    reason: '默认关闭：文号提取与货不对板筛查待后续专项沙箱准入评估。',
    defaultOutputSummary: '暂未准入试运行',
  },
  {
    capabilityId: 'proposal.parse-geely',
    capabilityVersion: 1,
    enabled: false,
    mode: 'pure-local',
    executorKey: 'trial.disabled',
    effectSet: [],
    testRef: 'tests/unit/workflow-trials/trials-policy-compiler.test.ts#T07',
    reason: '默认关闭：委托邮件解析待后续专项沙箱准入评估。',
    defaultOutputSummary: '暂未准入试运行',
  },
]

export function getTrialPolicySnapshot(
  policyVersion: string = TRIAL_POLICY_VERSION,
  entries: readonly TrialPolicyEntry[] = DEFAULT_TRIAL_POLICY_ENTRIES,
): TrialPolicySnapshot {
  return {
    policyVersion,
    defaultDecision: 'deny',
    entries: entries.map(entry => ({ ...entry })),
  }
}

export type TrialPolicyDecision =
  | { allowed: true; entry: TrialPolicyEntry }
  | { allowed: false; code: 'TRIAL_CAPABILITY_UNKNOWN' | 'TRIAL_CAPABILITY_DENIED'; reason: string }

export function evaluateTrialCapability(
  capabilityId: string,
  capabilityVersion: number,
  policy: TrialPolicySnapshot = getTrialPolicySnapshot(),
): TrialPolicyDecision {
  const entry = policy.entries.find(
    item => item.capabilityId === capabilityId && item.capabilityVersion === capabilityVersion,
  )
  if (!entry) {
    return {
      allowed: false,
      code: 'TRIAL_CAPABILITY_UNKNOWN',
      reason: `能力 ${capabilityId}@v${capabilityVersion} 未在试运行准入策略（${policy.policyVersion}）中登记，默认拒绝。`,
    }
  }
  if (!entry.enabled) {
    return {
      allowed: false,
      code: 'TRIAL_CAPABILITY_DENIED',
      reason: `能力 ${capabilityId}@v${capabilityVersion} 当前未开放试运行：${entry.reason}`,
    }
  }
  return { allowed: true, entry }
}
