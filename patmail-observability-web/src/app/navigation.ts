export interface NavItem {
  id: string
  path: string
  label: string
  /** Optional subtitle for header */
  subtitle: string
  icon:
    | 'overview'
    | 'workflows'
    | 'departments'
    | 'accounts'
    | 'baselines'
    | 'runs'
    | 'trace'
    | 'network'
    | 'errors'
    | 'releases'
    | 'installations'
    | 'remote-sync'
    | 'reconciliation'
    | 'identity'
    | 'policies'
    | 'approvals'
  requiredPermission?: string
  requiredOceanPermission?: string
  requiresOceanControl?: boolean
}

export interface NavGroup {
  id: string
  label: string
  items: NavItem[]
}

export const NAV_GROUPS: readonly NavGroup[] = [
  {
    id: 'management',
    label: '经营分析',
    items: [
      {
        id: 'overview',
        path: '/overview',
        label: '企业自动化总览',
        subtitle: '了解自动化使用规模、业务产出、运行质量与效率变化',
        icon: 'overview',
        requiredPermission: 'metrics:read',
      },
      {
        id: 'workflows',
        path: '/workflows',
        label: '工作流效能',
        subtitle: '动态目录视角下的使用规模、运行质量与耗时分布',
        icon: 'workflows',
        requiredPermission: 'metrics:read',
      },
      {
        id: 'departments',
        path: '/departments',
        label: '部门分析',
        subtitle: '跨部门自动化覆盖率与分单位业务产量聚合分析',
        icon: 'departments',
        requiredPermission: 'metrics:read',
      },
      {
        id: 'accounts',
        path: '/accounts',
        label: '账号分析',
        subtitle: '知易通账号跨设备去重、业务部门历史与成果统计',
        icon: 'accounts',
        requiredPermission: 'accounts:read',
      },
      {
        id: 'baselines',
        path: '/baselines',
        label: '效能基线',
        subtitle: '管理单件人工处理基线，支撑可审计的工时核算',
        icon: 'baselines',
        requiredPermission: 'efficiency:read',
      },
    ],
  },
  {
    id: 'diagnostics',
    label: '开发诊断',
    items: [
      {
        id: 'runs',
        path: '/runs',
        label: '工作流运行',
        subtitle: '按工作流、分组语义与状态检索终端上报的运行记录',
        icon: 'runs',
        requiredPermission: 'runs:read',
      },
      {
        id: 'trace',
        path: '/trace',
        label: '运行链路',
        subtitle: '基于真实 Span 与结构化事件的交互式执行瀑布图',
        icon: 'trace',
        requiredPermission: 'runs:read',
      },
      {
        id: 'network-apis',
        path: '/network-apis',
        label: '接口观测',
        subtitle: '全工作流自动发现的真实网络接口调用、状态码与耗时分布',
        icon: 'network',
        requiredPermission: 'runs:read',
      },
      {
        id: 'errors',
        path: '/errors',
        label: '错误分析',
        subtitle: '按精确错误指纹聚类追踪影响范围、趋势与处理状态',
        icon: 'errors',
        requiredPermission: 'errors:read',
      },
      {
        id: 'releases',
        path: '/releases',
        label: '版本回归',
        subtitle: '多扩展版本横向对比失败率、时延分位与样本局限',
        icon: 'releases',
        requiredPermission: 'releases:read',
      },
    ],
  },
  {
    id: 'administration',
    label: '系统管理',
    items: [
      {
        id: 'installations',
        path: '/installations',
        label: '终端管理',
        subtitle: '终端注册凭证、心跳同步健康度与策略应用状态',
        icon: 'installations',
        requiredPermission: 'installations:read',
      },
      {
        id: 'remote-sync',
        path: '/remote-sync',
        label: '远程同步任务',
        subtitle: '空闲触发的待传清空、保留期对账与执行状态跟踪',
        icon: 'remote-sync',
        requiredPermission: 'remote_sync:summary:read',
      },
      {
        id: 'reconciliation',
        path: '/reconciliation',
        label: '数据对账',
        subtitle: '独立校验事件守恒、运行投影与业务事实一致性',
        icon: 'reconciliation',
        requiredPermission: 'reconciliation:read',
      },
      {
        id: 'identity-governance',
        path: '/identity-governance',
        label: '身份归属质量',
        subtitle: '待核验身份、同时间部门冲突与修订审计',
        icon: 'identity',
        requiredPermission: 'identity:issues:read',
      },
      {
        id: 'policies',
        path: '/policies',
        label: '遥测策略',
        subtitle: '全局采集、增量上传窗口、工作流覆盖与限时诊断',
        icon: 'policies',
        requiredPermission: 'policy:read',
      },
      {
        id: 'ocean-approvals',
        path: '/ocean-approvals',
        label: '工作流发布审批',
        subtitle: '企业工作流发布候选审阅、合成授权治理与只读审计（无生产执行）',
        icon: 'approvals',
        requiredOceanPermission: 'ocean_release:read',
        requiresOceanControl: true,
      },
    ],
  },
]

export function findNavItemByPath(path: string): NavItem | undefined {
  for (const group of NAV_GROUPS) {
    for (const item of group.items) {
      if (path === item.path || path.startsWith(`${item.path}/`)) return item
    }
  }
  return undefined
}
