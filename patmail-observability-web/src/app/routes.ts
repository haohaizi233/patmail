import { createRouter, createWebHashHistory, type RouteRecordRaw } from 'vue-router'
import { usePermissions } from '../composables/usePermissions'
import { useRuntimeConfig } from '../composables/useRuntimeConfig'
import { useSession } from '../composables/useSession'

export interface FilterBarMeta {
  visible: boolean
  comparison?: boolean
  workflow?: boolean
}

const routes: RouteRecordRaw[] = [
  { path: '/', redirect: '/overview' },
  {
    path: '/overview',
    name: 'overview',
    component: () => import('../pages/management/OverviewPage.vue'),
    meta: {
      title: '企业自动化总览',
      subtitle: '了解自动化使用规模、业务产出、运行质量与效率变化',
      permission: 'metrics:read',
      filterBar: { visible: true, comparison: true, workflow: true } satisfies FilterBarMeta,
    },
  },
  {
    path: '/workflows',
    name: 'workflows',
    component: () => import('../pages/management/WorkflowEfficiencyPage.vue'),
    meta: {
      title: '工作流效能',
      subtitle: '动态目录视角下的使用规模、运行质量与耗时分布',
      permission: 'metrics:read',
      filterBar: { visible: true, comparison: true, workflow: false } satisfies FilterBarMeta,
    },
  },
  {
    path: '/workflows/:workflowId',
    name: 'workflow-detail',
    component: () => import('../pages/management/WorkflowDetailPage.vue'),
    meta: {
      title: '工作流详情',
      subtitle: '单工作流运行趋势、业务产量、基线与异常分析',
      permission: 'metrics:read',
      parentPath: '/workflows',
      parentTitle: '工作流效能',
      filterBar: { visible: true, comparison: false, workflow: false } satisfies FilterBarMeta,
    },
  },
  {
    path: '/departments',
    name: 'departments',
    component: () => import('../pages/management/DepartmentAnalyticsPage.vue'),
    meta: {
      title: '部门分析',
      subtitle: '跨部门自动化覆盖率与分单位业务产量聚合分析',
      permission: 'metrics:read',
      filterBar: { visible: true, comparison: false, workflow: true } satisfies FilterBarMeta,
    },
  },
  {
    path: '/accounts',
    name: 'accounts',
    component: () => import('../pages/management/AccountsAnalyticsPage.vue'),
    meta: {
      title: '账号分析',
      subtitle: '知易通账号跨设备去重、业务部门历史与成果统计',
      permission: 'accounts:read',
      filterBar: { visible: true, comparison: false, workflow: true } satisfies FilterBarMeta,
    },
  },
  {
    path: '/accounts/:accountId',
    name: 'account-detail',
    component: () => import('../pages/management/AccountDetailPage.vue'),
    meta: {
      title: '账号详情',
      subtitle: '授权范围内的运行分布、部门变更与关联终端',
      permission: 'accounts:read',
      parentPath: '/accounts',
      parentTitle: '账号分析',
      filterBar: { visible: true, comparison: false, workflow: false } satisfies FilterBarMeta,
    },
  },
  {
    path: '/identity-governance',
    name: 'identity-governance',
    component: () => import('../pages/administration/IdentityGovernancePage.vue'),
    meta: {
      title: '身份归属质量',
      subtitle: '待核验身份、同时间部门冲突与修订审计',
      permission: 'identity:issues:read',
      filterBar: { visible: false } satisfies FilterBarMeta,
    },
  },
  {
    path: '/baselines',
    name: 'baselines',
    component: () => import('../pages/management/EfficiencyBaselinePage.vue'),
    meta: {
      title: '效能基线',
      subtitle: '管理单件人工处理基线，支撑可审计的工时核算',
      permission: 'efficiency:read',
      filterBar: { visible: true, comparison: false, workflow: true } satisfies FilterBarMeta,
    },
  },
  {
    path: '/runs',
    name: 'runs',
    component: () => import('../pages/diagnostics/WorkflowRunsPage.vue'),
    meta: {
      title: '工作流运行',
      subtitle: '按工作流、分组语义与状态检索终端上报的运行记录',
      permission: 'runs:read',
      filterBar: { visible: true, comparison: false, workflow: true } satisfies FilterBarMeta,
    },
  },
  {
    path: '/trace',
    name: 'trace',
    component: () => import('../pages/diagnostics/RunTracePage.vue'),
    meta: {
      title: '运行链路',
      subtitle: '基于真实 Span 与结构化事件的交互式执行瀑布图',
      permission: 'runs:read',
      filterBar: { visible: false } satisfies FilterBarMeta,
    },
  },
  {
    path: '/network-apis',
    name: 'network-apis',
    component: () => import('../pages/diagnostics/NetworkApisPage.vue'),
    meta: {
      title: '接口观测',
      subtitle: '全工作流自动发现的真实网络接口调用、状态码与耗时分布',
      permission: 'runs:read',
      filterBar: { visible: true, comparison: false, workflow: true } satisfies FilterBarMeta,
    },
  },
  {
    path: '/trace/:installationId/:runId',
    name: 'trace-detail',
    component: () => import('../pages/diagnostics/RunTracePage.vue'),
    meta: {
      title: '运行链路详情',
      subtitle: '基于真实 Span 与结构化事件的交互式执行瀑布图',
      permission: 'runs:read',
      parentPath: '/trace',
      parentTitle: '运行链路',
      filterBar: { visible: false } satisfies FilterBarMeta,
    },
  },
  {
    path: '/errors',
    name: 'errors',
    component: () => import('../pages/diagnostics/ErrorAnalyticsPage.vue'),
    meta: {
      title: '错误分析',
      subtitle: '按精确错误指纹聚类追踪影响范围、趋势与处理状态',
      permission: 'errors:read',
      filterBar: { visible: true, comparison: false, workflow: true } satisfies FilterBarMeta,
    },
  },
  {
    path: '/releases',
    name: 'releases',
    component: () => import('../pages/diagnostics/VersionRegressionPage.vue'),
    meta: {
      title: '版本回归',
      subtitle: '多扩展版本横向对比失败率、时延分位与样本局限',
      permission: 'releases:read',
      filterBar: { visible: true, comparison: false, workflow: true } satisfies FilterBarMeta,
    },
  },
  {
    path: '/installations',
    name: 'installations',
    component: () => import('../pages/administration/InstallationHealthPage.vue'),
    meta: {
      title: '终端管理',
      subtitle: '终端注册凭证、心跳同步健康度与策略应用状态',
      permission: 'installations:read',
      filterBar: { visible: false } satisfies FilterBarMeta,
    },
  },
  {
    path: '/remote-sync',
    name: 'remote-sync',
    component: () => import('../pages/administration/RemoteSyncPage.vue'),
    meta: {
      title: '远程同步任务',
      subtitle: '空闲触发的待传清空、保留期对账与执行状态跟踪',
      permission: 'remote_sync:summary:read',
      filterBar: { visible: false } satisfies FilterBarMeta,
    },
  },
  {
    path: '/remote-sync/:commandId',
    name: 'remote-sync-detail',
    component: () => import('../pages/administration/RemoteSyncDetailPage.vue'),
    meta: {
      title: '同步任务详情',
      subtitle: '冻结名单互斥分布、设备时间线与脱敏导出',
      permission: 'remote_sync:summary:read',
      parentPath: '/remote-sync',
      parentTitle: '远程同步任务',
      filterBar: { visible: false } satisfies FilterBarMeta,
    },
  },
  {
    path: '/reconciliation',
    name: 'reconciliation',
    component: () => import('../pages/administration/ReconciliationPage.vue'),
    meta: {
      title: '数据对账',
      subtitle: '独立校验事件守恒、运行投影与业务事实一致性',
      permission: 'reconciliation:read',
      filterBar: { visible: true, comparison: false, workflow: true } satisfies FilterBarMeta,
    },
  },
  {
    path: '/policies',
    name: 'policies',
    component: () => import('../pages/administration/TelemetryPolicyPage.vue'),
    meta: {
      title: '遥测策略',
      subtitle: '全局采集、增量上传窗口、工作流覆盖与限时诊断',
      permission: 'policy:read',
      filterBar: { visible: false } satisfies FilterBarMeta,
    },
  },
  {
    path: '/ocean-approvals',
    name: 'ocean-approvals',
    component: () => import('../pages/administration/WorkflowApprovalsPage.vue'),
    meta: {
      title: '工作流发布审批',
      subtitle: '企业工作流发布候选审阅、合成授权治理与只读审计（无生产执行）',
      oceanControl: true,
      oceanPermission: 'ocean_release:read',
      filterBar: { visible: false } satisfies FilterBarMeta,
    },
  },
  { path: '/:pathMatch(.*)*', redirect: '/overview' },
]

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
})

router.beforeEach(to => {
  const { isAuthenticated } = useSession()
  if (!isAuthenticated.value) return true
  const { hasPermission, hasOceanPermission } = usePermissions()
  const { oceanControlEnabled } = useRuntimeConfig()
  if (to.meta?.oceanControl && !oceanControlEnabled.value && to.path !== '/overview') {
    return { path: '/overview', query: { ...to.query, denied: '1' } }
  }
  const reqOceanPerm = to.meta?.oceanPermission
  if (typeof reqOceanPerm === 'string' && reqOceanPerm && !hasOceanPermission(reqOceanPerm) && to.path !== '/overview') {
    return { path: '/overview', query: { ...to.query, denied: '1' } }
  }
  const reqPerm = to.meta?.permission
  if (typeof reqPerm === 'string' && reqPerm) {
    if (!hasPermission(reqPerm) && to.path !== '/overview') {
      return { path: '/overview', query: { ...to.query, denied: '1' } }
    }
  }
  return true
})

router.afterEach(to => {
  if (typeof document !== 'undefined') {
    const t = String(to.meta?.title ?? '').trim()
    document.title = t ? `${t} · PatMail Observability` : 'PatMail Observability Center'
  }
})
