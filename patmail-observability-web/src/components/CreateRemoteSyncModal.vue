<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useCatalog } from '../composables/useCatalog'
import { usePermissions } from '../composables/usePermissions'
import { useSession } from '../composables/useSession'
import {
  buildHalfOpenDateRange,
  buildRemoteSyncTargetPayload,
  type RemoteSyncCommandSummary,
  type RemoteSyncCommandType,
  type RemoteSyncPreviewResponse,
  type RemoteSyncTargetKind,
} from '../models/remote-sync'
import type { AccountSummaryItem, DepartmentTreeNode } from '../models/identity'
import type { InstallationItem } from '../services/api'
import { fetchInstallations } from '../services/administration-api'
import { fetchAccounts, fetchDepartmentTree } from '../services/identity-api'
import {
  createRemoteSyncCommand,
  fetchRemoteSyncCommands,
  previewRemoteSyncCommand,
  setOrgRemoteSyncEnabled,
} from '../services/remote-sync-api'
import { maskInstallationId } from '../utils/number-format'

export interface RemoteSyncPresetInput {
  id: string
  label: string
  commandType: RemoteSyncCommandType
  targetKind: RemoteSyncTargetKind
  installationIds?: string[]
  dateFrom?: string
  dateTo?: string
  reason: string
  ttlMinutes?: number
  autoPreview?: boolean
}

const props = defineProps<{
  open: boolean
  initialInstallationIds?: string[]
  initialTargetKind?: RemoteSyncTargetKind
  initialPreset?: RemoteSyncPresetInput | null
  policyEnabled?: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'created', command: RemoteSyncCommandSummary): void
  (e: 'policy-changed', enabled: boolean): void
}>()

const { token } = useSession()
const { catalogItems, loadCatalog } = useCatalog()
const {
  canCreateBatchRemoteSync,
  canCreateOrgRemoteSync,
  canCreateAccountRemoteSync,
  canCreateBusinessDeptRemoteSync,
  canCreateReconcile,
  canWritePolicy,
} = usePermissions()

// Compact 2-step flow: 1 = Configure, 2 = Preview & Confirm
const step = ref<1 | 2>(1)
const targetKind = ref<RemoteSyncTargetKind>('all_authorized')
const selectedIds = ref<string[]>([])
const manualPasteOpen = ref(false)
const manualIdsText = ref('')
const deviceSearch = ref('')
const departmentId = ref('')
const extensionVersion = ref('')
const commandType = ref<RemoteSyncCommandType>('FLUSH_PENDING')
const workflowSearch = ref('')
const selectedWorkflowIds = ref<string[]>([])
const dateFrom = ref('')
const dateTo = ref('')
const ttlMinutes = ref(240)
const reason = ref('')
const confirmLargeScope = ref(false)

const installations = ref<InstallationItem[]>([])
const installationsLoading = ref(false)
const accountOptions = ref<AccountSummaryItem[]>([])
const accountTotal = ref(0)
const accountPage = ref(1)
const ACCOUNT_PAGE_SIZE = 50
const accountsLoading = ref(false)
const accountLoadError = ref('')
const selectedAccountIds = ref<string[]>([])
const selectedAccountMeta = ref<Record<string, AccountSummaryItem>>({})
const accountSearch = ref('')
let accountSearchTimer: ReturnType<typeof setTimeout> | null = null
let accountReqSeq = 0
const businessDeptOptions = ref<DepartmentTreeNode[]>([])
const businessDepartmentId = ref('')
const includeDescendants = ref(true)
const preview = ref<RemoteSyncPreviewResponse | null>(null)
const idempotencyKey = ref('')
const busy = ref(false)
const enablingPolicy = ref(false)
const error = ref('')

const REASON_PRESETS = [
  '下午业务数据核对',
  '排查漏传与积压终端',
  '全员待传日志强制补齐',
  '发版前全量日志对齐',
]

function shanghaiDateOffset(daysOffset = 0): string {
  const nowSh = new Date(Date.now() + 8 * 3600_000 + daysOffset * 86_400_000)
  return nowSh.toISOString().slice(0, 10)
}

function applyDatePreset(kind: 'all' | 'today' | '3d' | '7d'): void {
  if (kind === 'all') {
    dateFrom.value = ''
    dateTo.value = ''
  } else if (kind === 'today') {
    const t = shanghaiDateOffset(0)
    dateFrom.value = t
    dateTo.value = t
  } else if (kind === '3d') {
    dateFrom.value = shanghaiDateOffset(-2)
    dateTo.value = shanghaiDateOffset(0)
  } else {
    dateFrom.value = shanghaiDateOffset(-6)
    dateTo.value = shanghaiDateOffset(0)
  }
}

async function loadAccountPage(page = 1): Promise<void> {
  if (!token.value) return
  const seq = ++accountReqSeq
  accountsLoading.value = true
  accountLoadError.value = ''
  try {
    const q = accountSearch.value.trim() || undefined
    const res = await fetchAccounts(token.value, { q, page, pageSize: ACCOUNT_PAGE_SIZE })
    if (seq !== accountReqSeq) return
    accountOptions.value = res.items ?? []
    accountTotal.value = Number(res.total ?? accountOptions.value.length)
    accountPage.value = Number(res.page ?? page)
    for (const item of accountOptions.value) {
      selectedAccountMeta.value[item.accountId] = item
    }
  } catch (err) {
    if (seq !== accountReqSeq) return
    accountOptions.value = []
    accountLoadError.value = err instanceof Error ? err.message : '加载授权账号列表失败'
  } finally {
    if (seq === accountReqSeq) accountsLoading.value = false
  }
}

async function loadDevices(): Promise<void> {
  if (!token.value) return
  installationsLoading.value = true
  try {
    const [instRes, deptRes] = await Promise.allSettled([
      fetchInstallations(token.value),
      fetchDepartmentTree(token.value, { includeDescendants: true }),
    ])
    installations.value = instRes.status === 'fulfilled' ? (instRes.value.items ?? []) : []
    businessDeptOptions.value = deptRes.status === 'fulfilled' ? (deptRes.value.nodes ?? []) : []
  } finally {
    installationsLoading.value = false
  }
  await loadAccountPage(1)
}

watch(
  () => props.open,
  async isOpen => {
    if (!isOpen) return
    if (token.value) {
      void loadCatalog(token.value)
      await loadDevices()
    }
    step.value = 1
    error.value = ''
    preview.value = null
    manualPasteOpen.value = false
    manualIdsText.value = ''
    deviceSearch.value = ''
    accountSearch.value = ''
    accountPage.value = 1
    accountLoadError.value = ''
    selectedAccountIds.value = []
    selectedAccountMeta.value = {}
    businessDepartmentId.value = ''
    includeDescendants.value = true
    workflowSearch.value = ''
    confirmLargeScope.value = false
    idempotencyKey.value = `ui_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`

    if (props.initialPreset) {
      const p = props.initialPreset
      commandType.value = p.commandType
      targetKind.value = p.targetKind
      selectedIds.value = [...(p.installationIds ?? [])]
      dateFrom.value = p.dateFrom ?? ''
      dateTo.value = p.dateTo ?? ''
      reason.value = p.reason
      ttlMinutes.value = p.ttlMinutes ?? 240
      selectedWorkflowIds.value = []
      if (p.autoPreview) {
        await runPreview()
      }
      return
    }

    if (props.initialInstallationIds && props.initialInstallationIds.length > 0) {
      targetKind.value = props.initialInstallationIds.length === 1 ? 'single' : 'selected'
      selectedIds.value = [...props.initialInstallationIds]
    } else if (props.initialTargetKind) {
      targetKind.value = props.initialTargetKind
      selectedIds.value = []
    } else {
      targetKind.value = canCreateOrgRemoteSync.value ? 'all_authorized' : 'selected'
      selectedIds.value = []
    }
    commandType.value = 'FLUSH_PENDING'
    dateFrom.value = ''
    dateTo.value = ''
    selectedWorkflowIds.value = []
    reason.value = '下午业务数据核对'
  },
)

const departmentOptions = computed(() => {
  const m = new Map<string, number>()
  for (const inst of installations.value) {
    const dept = (inst.department_id || 'unassigned').trim()
    m.set(dept, (m.get(dept) ?? 0) + 1)
  }
  return Array.from(m.entries()).map(([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count)
})

const versionOptions = computed(() => {
  const m = new Map<string, number>()
  for (const inst of installations.value) {
    const ver = (inst.extension_version || 'unknown').trim()
    m.set(ver, (m.get(ver) ?? 0) + 1)
  }
  return Array.from(m.entries()).map(([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count)
})

const filteredDevices = computed(() => {
  const q = deviceSearch.value.trim().toLowerCase()
  if (!q) return installations.value
  return installations.value.filter(i => {
    return (
      i.installation_id.toLowerCase().includes(q) ||
      (i.device_alias || '').toLowerCase().includes(q) ||
      (i.department_id || '').toLowerCase().includes(q) ||
      (i.extension_version || '').toLowerCase().includes(q)
    )
  })
})

const filteredWorkflows = computed(() => {
  const q = workflowSearch.value.trim().toLowerCase()
  const list = catalogItems.value ?? []
  if (!q) return list
  return list.filter(
    w => (w.display_name || '').toLowerCase().includes(q) || (w.workflow_id || '').toLowerCase().includes(q),
  )
})

const effectiveSelectedIds = computed(() => {
  const pasted = manualIdsText.value
    .split(/[\s,;]+/)
    .map(s => s.trim())
    .filter(Boolean)
  return Array.from(new Set([...selectedIds.value, ...pasted]))
})

function toggleDevice(id: string): void {
  const idx = selectedIds.value.indexOf(id)
  if (idx >= 0) selectedIds.value.splice(idx, 1)
  else if (targetKind.value === 'single') selectedIds.value = [id]
  else selectedIds.value.push(id)
}

function selectAllVisibleDevices(): void {
  targetKind.value = 'selected'
  selectedIds.value = Array.from(new Set([...selectedIds.value, ...filteredDevices.value.map(d => d.installation_id)]))
}

function selectBacklogDevices(): void {
  targetKind.value = 'selected'
  selectedIds.value = installations.value
    .filter(d => d.healthStatus !== 'healthy' || (d.last_pending_count ?? 0) > 0)
    .map(d => d.installation_id)
}

function clearDeviceSelection(): void {
  selectedIds.value = []
  manualIdsText.value = ''
}

function toggleWorkflow(wfId: string): void {
  const idx = selectedWorkflowIds.value.indexOf(wfId)
  if (idx >= 0) selectedWorkflowIds.value.splice(idx, 1)
  else selectedWorkflowIds.value.push(wfId)
}

const accountTotalPages = computed(() => Math.max(1, Math.ceil(accountTotal.value / ACCOUNT_PAGE_SIZE)))

watch(accountSearch, () => {
  if (!props.open) return
  if (accountSearchTimer) clearTimeout(accountSearchTimer)
  accountSearchTimer = setTimeout(() => {
    void loadAccountPage(1)
  }, 250)
})

function toggleAccount(item: AccountSummaryItem): void {
  const id = item.accountId
  selectedAccountMeta.value[id] = item
  const idx = selectedAccountIds.value.indexOf(id)
  if (idx >= 0) selectedAccountIds.value.splice(idx, 1)
  else if (targetKind.value === 'account') selectedAccountIds.value = [id]
  else selectedAccountIds.value.push(id)
}

function removeSelectedAccount(id: string): void {
  selectedAccountIds.value = selectedAccountIds.value.filter(x => x !== id)
}

function buildTarget() {
  return buildRemoteSyncTargetPayload({
    kind: targetKind.value,
    installationIds: effectiveSelectedIds.value,
    departmentId: departmentId.value,
    extensionVersion: extensionVersion.value,
    accountIds: selectedAccountIds.value,
    businessDepartmentId: businessDepartmentId.value,
    includeDescendants: includeDescendants.value,
  })
}

function buildFilter() {
  return {
    ...buildHalfOpenDateRange(dateFrom.value, dateTo.value, 'Asia/Shanghai'),
    workflowIds: [...selectedWorkflowIds.value],
  }
}

async function onEnablePolicyNow(): Promise<void> {
  if (!token.value || enablingPolicy.value) return
  enablingPolicy.value = true
  error.value = ''
  try {
    await setOrgRemoteSyncEnabled(token.value, true)
    emit('policy-changed', true)
  } catch (err) {
    error.value = err instanceof Error ? err.message : '开启总开关失败'
  } finally {
    enablingPolicy.value = false
  }
}

async function runPreview(): Promise<void> {
  if (!token.value) return
  error.value = ''
  if (reason.value.trim().length < 2) {
    error.value = '请填写任务原因（至少 2 个字符，可点下方快捷原因）'
    return
  }
  if ((targetKind.value === 'single' || targetKind.value === 'selected') && effectiveSelectedIds.value.length === 0) {
    error.value = '请至少勾选一台终端'
    return
  }
  if (targetKind.value === 'department' && !departmentId.value.trim()) {
    error.value = '请选择一个部门'
    return
  }
  if (targetKind.value === 'extension_version' && !extensionVersion.value.trim()) {
    error.value = '请选择一个扩展版本'
    return
  }
  if ((targetKind.value === 'account' || targetKind.value === 'accounts') && selectedAccountIds.value.length === 0) {
    error.value = '请至少选择一个知易通账号'
    return
  }
  if (targetKind.value === 'business_department' && !businessDepartmentId.value.trim()) {
    error.value = '请选择一个业务部门'
    return
  }
  busy.value = true
  try {
    preview.value = await previewRemoteSyncCommand(token.value, {
      type: commandType.value,
      target: buildTarget(),
      filter: buildFilter(),
      reason: reason.value.trim(),
      ttlMinutes: ttlMinutes.value,
    })
    confirmLargeScope.value = !preview.value.requiresLargeScopeConfirm
    step.value = 2
  } catch (err) {
    error.value = err instanceof Error ? err.message : '预览失败'
  } finally {
    busy.value = false
  }
}

async function checkRecentCreated(): Promise<void> {
  if (!token.value) return
  try {
    const res = await fetchRemoteSyncCommands(token.value, { limit: 10 })
    const match = res.items.find(i => i.reason === reason.value.trim() && i.type === commandType.value)
    if (match) {
      emit('created', match)
      return
    }
    error.value = '暂未在最近任务中找到同原因记录，可安全重试提交。'
  } catch {
    error.value = '查询失败，请稍后在列表页核对后再重试。'
  }
}

async function submitCreate(): Promise<void> {
  if (!token.value || !preview.value || busy.value) return
  if (preview.value.requiresLargeScopeConfirm && !confirmLargeScope.value) {
    error.value = '请勾选确认本次目标总数后再下发'
    return
  }
  busy.value = true
  error.value = ''
  try {
    const created = await createRemoteSyncCommand(token.value, idempotencyKey.value, {
      type: commandType.value,
      target: buildTarget(),
      filter: buildFilter(),
      reason: reason.value.trim(),
      ttlMinutes: ttlMinutes.value,
      previewVersion: preview.value.previewVersion,
      confirmLargeScope: confirmLargeScope.value,
    })
    emit('created', created)
  } catch (err) {
    error.value = err instanceof Error ? err.message : '创建失败（已保留幂等键，请核查后再试）'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="open" class="modal-backdrop" role="dialog" aria-modal="true" aria-label="新建远程同步任务" data-testid="create-remote-sync-modal">
    <div class="modal-card">
      <div class="modal-head">
        <div>
          <h3>{{ step === 1 ? '新建远程同步任务' : '预览并确认下发' }}</h3>
          <p class="muted" style="margin: 2px 0 0; font-size: 12px">
            步骤 {{ step }} / 2 · <strong>无需员工点击授权</strong>，终端空闲满 120 秒后自动静默拉取并上传
          </p>
        </div>
        <button type="button" class="btn sm ghost" @click="emit('close')">关闭</button>
      </div>

      <div v-if="props.policyEnabled === false" class="alert-banner warn policy-inline-alert">
        <span>当前组织「远程强制获取总开关」尚未开启，任务创建后终端暂不会领取。</span>
        <button
          v-if="canWritePolicy"
          type="button"
          class="btn sm primary"
          :disabled="enablingPolicy"
          @click="onEnablePolicyNow"
        >
          {{ enablingPolicy ? '开启中…' : '一键开启' }}
        </button>
      </div>

      <div v-if="error" class="alert-banner warn" role="alert">{{ error }}</div>

      <!-- Step 1: Compact Visual Configuration -->
      <div v-if="step === 1" class="step-body">
        <div class="field-block">
          <span class="field-label">目标范围</span>
          <div class="scope-pills">
            <button
              v-if="canCreateOrgRemoteSync"
              type="button"
              class="pill-btn"
              :class="{ active: targetKind === 'all_authorized' }"
              @click="targetKind = 'all_authorized'"
            >
              全部终端 ({{ installations.length }})
            </button>
            <button
              v-if="canCreateBatchRemoteSync"
              type="button"
              class="pill-btn"
              :class="{ active: targetKind === 'selected' }"
              @click="targetKind = 'selected'"
            >
              勾选多台 ({{ effectiveSelectedIds.length }})
            </button>
            <button
              type="button"
              class="pill-btn"
              :class="{ active: targetKind === 'single' }"
              @click="targetKind = 'single'"
            >
              单台终端
            </button>
            <button
              v-if="canCreateBatchRemoteSync"
              type="button"
              class="pill-btn"
              :class="{ active: targetKind === 'department' }"
              @click="targetKind = 'department'"
            >
              按设备登记部门
            </button>
            <button
              v-if="canCreateAccountRemoteSync"
              type="button"
              class="pill-btn"
              :class="{ active: targetKind === 'account' }"
              @click="targetKind = 'account'; selectedAccountIds = selectedAccountIds.slice(0, 1)"
            >
              按单账号
            </button>
            <button
              v-if="canCreateAccountRemoteSync"
              type="button"
              class="pill-btn"
              :class="{ active: targetKind === 'accounts' }"
              @click="targetKind = 'accounts'"
            >
              按多账号 ({{ selectedAccountIds.length }})
            </button>
            <button
              v-if="canCreateBusinessDeptRemoteSync"
              type="button"
              class="pill-btn"
              :class="{ active: targetKind === 'business_department' }"
              @click="targetKind = 'business_department'"
            >
              按业务部门
            </button>
            <button
              v-if="canCreateBatchRemoteSync"
              type="button"
              class="pill-btn"
              :class="{ active: targetKind === 'extension_version' }"
              @click="targetKind = 'extension_version'"
            >
              按版本
            </button>
          </div>
        </div>

        <!-- Visual searchable device picker -->
        <div v-if="targetKind === 'single' || targetKind === 'selected'" class="picker-box">
          <div class="picker-toolbar">
            <input v-model="deviceSearch" class="field-input compact" placeholder="搜索别名、部门、版本或 ID…" style="flex: 1" />
            <button v-if="targetKind === 'selected'" type="button" class="btn sm ghost" @click="selectAllVisibleDevices">全选</button>
            <button v-if="targetKind === 'selected'" type="button" class="btn sm ghost" @click="selectBacklogDevices">仅选积压/延迟</button>
            <button type="button" class="btn sm ghost" @click="clearDeviceSelection">清空</button>
          </div>
          <div v-if="installationsLoading" class="muted" style="font-size: 12px; padding: 8px">正在加载终端列表…</div>
          <div v-else-if="filteredDevices.length" class="device-list">
            <label v-for="d in filteredDevices" :key="d.installation_id" class="device-row">
              <input
                :type="targetKind === 'single' ? 'radio' : 'checkbox'"
                :checked="selectedIds.includes(d.installation_id)"
                @change="toggleDevice(d.installation_id)"
              />
              <span class="device-main">
                <strong>{{ d.device_alias || maskInstallationId(d.installation_id) }}</strong>
                <small class="muted">{{ d.department_id || '未分部门' }} · v{{ d.extension_version }}</small>
              </span>
              <span class="device-meta">
                <span :class="['dot', d.healthStatus === 'healthy' ? 'ok' : 'warn']" />
                {{ d.last_pending_count != null ? `待传 ${d.last_pending_count}` : '待传未知' }}
              </span>
            </label>
          </div>
          <p v-else class="muted" style="font-size: 12px; margin: 4px 0">暂无匹配的已接入终端，也可展开手动粘贴 ID。</p>
          <button type="button" class="link-btn" @click="manualPasteOpen = !manualPasteOpen">
            {{ manualPasteOpen ? '收起手动粘贴 ID' : '高级：手动粘贴终端 ID' }}
          </button>
          <textarea
            v-if="manualPasteOpen"
            v-model="manualIdsText"
            class="field-input"
            rows="2"
            placeholder="换行或逗号分隔终端 ID"
          />
        </div>

        <div v-else-if="targetKind === 'account' || targetKind === 'accounts'" class="picker-box">
          <div class="picker-toolbar">
            <input
              v-model="accountSearch"
              class="field-input compact"
              placeholder="服务端搜索账号 ID、别名、来源或部门…"
              style="flex: 1"
              @keydown.enter.prevent="loadAccountPage(1)"
            />
            <button type="button" class="btn sm ghost" :disabled="accountsLoading" @click="loadAccountPage(1)">搜索</button>
            <button type="button" class="btn sm ghost" @click="selectedAccountIds = []">清空已选</button>
          </div>
          <div v-if="selectedAccountIds.length" style="display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px">
            <span v-for="sid in selectedAccountIds" :key="sid" class="pill-btn active" style="font-size: 11px; padding: 2px 8px">
              {{ selectedAccountMeta[sid]?.displayAlias || sid }}
              <button type="button" class="link-btn" style="margin-left: 4px; color: inherit" @click="removeSelectedAccount(sid)">×</button>
            </span>
          </div>
          <div v-if="accountLoadError" class="alert-banner warn" role="alert" style="font-size: 12px">
            <span>{{ accountLoadError }}</span>
            <button type="button" class="btn sm ghost" @click="loadAccountPage(accountPage)">重试</button>
          </div>
          <div v-else-if="accountsLoading" class="muted" style="font-size: 12px; margin: 4px 0">正在查询授权账号…</div>
          <div v-else-if="accountOptions.length" class="device-list">
            <label v-for="a in accountOptions" :key="a.accountId" class="device-row">
              <input
                :type="targetKind === 'account' ? 'radio' : 'checkbox'"
                :checked="selectedAccountIds.includes(a.accountId)"
                @change="toggleAccount(a)"
              />
              <span class="device-main">
                <strong>{{ a.displayAlias }}</strong>
                <small class="muted">{{ a.accountId }} · {{ a.sourceSystemId || '未知来源' }} · {{ a.departmentsInRange.join('/') || '待识别部门' }}</small>
              </span>
              <span class="device-meta">{{ a.activeInstallations }} 台 · {{ a.executions }} 次</span>
            </label>
          </div>
          <p v-else class="muted" style="font-size: 12px; margin: 4px 0">未找到匹配的授权账号。</p>
          <div v-if="accountTotal > 0" class="picker-toolbar" style="justify-content: space-between; font-size: 12px; margin-top: 6px">
            <span class="muted">第 {{ accountPage }} / {{ accountTotalPages }} 页 · 共 {{ accountTotal }} 个授权账号</span>
            <div style="display: flex; gap: 6px">
              <button type="button" class="btn sm ghost" :disabled="accountPage <= 1 || accountsLoading" @click="loadAccountPage(accountPage - 1)">上一页</button>
              <button type="button" class="btn sm ghost" :disabled="accountPage >= accountTotalPages || accountsLoading" @click="loadAccountPage(accountPage + 1)">下一页</button>
            </div>
          </div>
        </div>

        <div v-else-if="targetKind === 'business_department'" class="picker-box">
          <select v-model="businessDepartmentId" class="field-input">
            <option value="">请选择业务部门…</option>
            <option v-for="node in businessDeptOptions" :key="node.departmentId" :value="node.departmentId">
              {{ node.name }}（{{ node.departmentId }} · {{ node.activeAccounts }} 账号）
            </option>
          </select>
          <label style="display: flex; align-items: center; gap: 6px; font-size: 12px">
            <input v-model="includeDescendants" type="checkbox" />
            包含子部门已确认的历史记录
          </label>
        </div>

        <div v-else-if="targetKind === 'department'" class="picker-box">
          <select v-model="departmentId" class="field-input">
            <option value="">请选择部门…</option>
            <option v-for="opt in departmentOptions" :key="opt.id" :value="opt.id">
              {{ opt.id }}（{{ opt.count }} 台）
            </option>
          </select>
        </div>

        <div v-else-if="targetKind === 'extension_version'" class="picker-box">
          <select v-model="extensionVersion" class="field-input">
            <option value="">请选择扩展版本…</option>
            <option v-for="opt in versionOptions" :key="opt.id" :value="opt.id">
              v{{ opt.id }}（{{ opt.count }} 台）
            </option>
          </select>
        </div>

        <div v-else class="alert-banner info" style="font-size: 12px">
          将面向当前组织全部 <strong>{{ installations.length }}</strong> 台已接入终端下发（无需员工点击），自动冻结目标名单。
        </div>

        <!-- Sync Mode -->
        <div class="field-block">
          <span class="field-label">同步模式</span>
          <div class="radio-grid">
            <label class="radio-item">
              <input v-model="commandType" type="radio" value="FLUSH_PENDING" />
              <span><strong>强制清空待传日志</strong><br /><small class="muted">立即拉取所有未上传及到期重试日志</small></span>
            </label>
            <label v-if="canCreateReconcile" class="radio-item">
              <input v-model="commandType" type="radio" value="RECONCILE_RETAINED" />
              <span><strong>保留期对账并补传</strong><br /><small class="muted">核对本机保留日志，仅补传服务端缺失项</small></span>
            </label>
          </div>
        </div>

        <!-- Date Range + Quick Pills -->
        <div class="field-block">
          <div class="label-row">
            <span class="field-label">日志日期范围（可选）</span>
            <div class="quick-pills">
              <button type="button" class="mini-pill" @click="applyDatePreset('all')">全部</button>
              <button type="button" class="mini-pill" @click="applyDatePreset('today')">今天</button>
              <button type="button" class="mini-pill" @click="applyDatePreset('3d')">近 3 天</button>
              <button type="button" class="mini-pill" @click="applyDatePreset('7d')">近 7 天</button>
            </div>
          </div>
          <div class="two-col">
            <input v-model="dateFrom" type="date" class="field-input compact" aria-label="开始日期" />
            <input v-model="dateTo" type="date" class="field-input compact" aria-label="结束日期" />
          </div>
        </div>

        <!-- Workflows -->
        <div class="field-block">
          <span class="field-label">工作流筛选（可选，不选即全部）</span>
          <input v-model="workflowSearch" class="field-input compact" placeholder="搜索工作流名称…" />
          <div class="wf-list">
            <button
              v-for="wf in filteredWorkflows"
              :key="wf.workflow_id"
              type="button"
              class="wf-chip"
              :class="{ active: selectedWorkflowIds.includes(wf.workflow_id) }"
              @click="toggleWorkflow(wf.workflow_id)"
            >
              {{ wf.display_name }}
            </button>
            <span v-if="!filteredWorkflows.length" class="muted" style="font-size: 12px">无匹配工作流</span>
          </div>
        </div>

        <!-- Reason + Quick Pills -->
        <div class="two-col">
          <label class="field-block">
            <span class="field-label">任务原因（必填）</span>
            <input v-model="reason" class="field-input compact" maxlength="240" placeholder="可点下方快捷原因" />
            <div class="quick-pills" style="margin-top: 4px">
              <button v-for="rp in REASON_PRESETS" :key="rp" type="button" class="mini-pill" @click="reason = rp">{{ rp }}</button>
            </div>
          </label>
          <label class="field-block">
            <span class="field-label">有效期（分钟）</span>
            <input v-model.number="ttlMinutes" type="number" min="5" max="1440" class="field-input compact" />
          </label>
        </div>

        <div class="modal-foot">
          <button type="button" class="btn ghost" @click="emit('close')">取消</button>
          <button type="button" class="btn primary" :disabled="busy" @click="runPreview">
            {{ busy ? '生成预览中…' : '预览影响并确认' }}
          </button>
        </div>
      </div>

      <!-- Step 2: Preview & One-Click Confirm -->
      <div v-else-if="step === 2 && preview" class="step-body" data-testid="remote-sync-preview">
        <div class="alert-banner info">{{ preview.deliveryNotice }}</div>
        <div class="preview-grid">
          <div><span class="muted">冻结目标数：</span><strong>{{ preview.targetCount }}</strong> 台</div>
          <div><span class="muted">排除设备数：</span><strong>{{ preview.excludedCount }}</strong> 台</div>
          <div><span class="muted">能力未知设备：</span><strong>{{ preview.unknownCapabilityCount }}</strong> 台</div>
          <div><span class="muted">预计待传事件：</span><strong>{{ preview.estimatedPendingEvents ?? '未知' }}</strong></div>
          <div><span class="muted">模式：</span><strong>{{ commandType === 'FLUSH_PENDING' ? '强制清空待传日志' : '保留期对账并补传' }}</strong></div>
          <div><span class="muted">截止时间：</span><span class="mono">{{ preview.expiresAt }}</span></div>
        </div>
        <div v-if="preview.filterExclusionNote" class="alert-banner warn">{{ preview.filterExclusionNote }}</div>
        <label v-if="preview.requiresLargeScopeConfirm" class="confirm-box">
          <input v-model="confirmLargeScope" type="checkbox" />
          确认向这 {{ preview.targetCount }} 台终端下发（无需员工操作，仅空闲时执行）。
        </label>
        <p class="muted" style="margin: 0; font-size: 12px">原因：{{ reason }} · 幂等键：<code>{{ idempotencyKey }}</code></p>
        <div class="modal-foot">
          <button type="button" class="btn ghost" :disabled="busy" @click="step = 1">返回修改</button>
          <button v-if="error" type="button" class="btn ghost" :disabled="busy" @click="checkRecentCreated">核查任务是否已创建</button>
          <button type="button" class="btn primary" :disabled="busy" data-testid="confirm-create-remote-sync" @click="submitCreate">
            {{ busy ? '下发中…' : '确认下发任务' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal-backdrop { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.48); display: flex; align-items: center; justify-content: center; z-index: 90; padding: 16px; }
.modal-card { width: 100%; max-width: 740px; max-height: 92vh; overflow-y: auto; background: var(--surface-card, #fff); border-radius: 14px; padding: 20px; display: flex; flex-direction: column; gap: 12px; box-shadow: 0 20px 48px rgba(15, 23, 42, 0.22); }
.modal-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.modal-head h3 { margin: 0; font-size: 16px; }
.policy-inline-alert { display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: 12px; }
.step-body { display: flex; flex-direction: column; gap: 12px; }
.field-label { font-size: 12px; font-weight: 600; color: var(--text-secondary); }
.field-block { display: flex; flex-direction: column; gap: 4px; }
.label-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
.scope-pills { display: flex; flex-wrap: wrap; gap: 8px; }
.pill-btn { padding: 6px 12px; font-size: 12px; border: 1px solid var(--border-subtle, #cbd5e1); border-radius: 999px; background: var(--surface-card, #fff); cursor: pointer; }
.pill-btn.active { background: var(--accent-primary, #c0266a); color: #fff; border-color: transparent; font-weight: 600; }
.quick-pills { display: flex; flex-wrap: wrap; gap: 4px; }
.mini-pill { padding: 2px 8px; font-size: 11px; border: 1px solid var(--border-subtle, #e2e8f0); border-radius: 999px; background: var(--surface-subtle, #f8fafc); cursor: pointer; color: var(--text-secondary); }
.mini-pill:hover { border-color: var(--accent-primary, #c0266a); color: var(--accent-primary, #c0266a); }
.picker-box { border: 1px solid var(--border-subtle, #e2e8f0); border-radius: 10px; padding: 10px; background: var(--surface-subtle, #f8fafc); display: flex; flex-direction: column; gap: 8px; }
.picker-toolbar { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.device-list { max-height: 168px; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; }
.device-row { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 6px; background: var(--surface-card, #fff); font-size: 12px; cursor: pointer; }
.device-main { display: flex; flex-direction: column; flex: 1; min-width: 0; }
.device-meta { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--text-secondary); white-space: nowrap; }
.dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; }
.dot.ok { background: #10b981; }
.dot.warn { background: #f59e0b; }
.link-btn { align-self: flex-start; border: none; background: transparent; color: var(--accent-primary, #c0266a); font-size: 11px; cursor: pointer; padding: 0; }
.radio-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px; }
.radio-item { display: flex; align-items: flex-start; gap: 8px; padding: 10px; border: 1px solid var(--border-subtle, #e2e8f0); border-radius: 8px; font-size: 13px; cursor: pointer; }
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.wf-list { display: flex; flex-wrap: wrap; gap: 6px; max-height: 92px; overflow-y: auto; padding-top: 2px; }
.wf-chip { padding: 3px 10px; font-size: 12px; border: 1px solid var(--border-subtle, #cbd5e1); border-radius: 999px; background: transparent; cursor: pointer; }
.wf-chip.active { background: var(--accent-primary, #c0266a); color: #fff; border-color: transparent; }
.preview-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; font-size: 13px; padding: 12px; background: var(--surface-subtle, #f8fafc); border-radius: 8px; }
.confirm-box { display: flex; align-items: center; gap: 8px; font-size: 13px; padding: 10px; border-radius: 8px; background: #fffbeb; border: 1px solid #fde68a; }
.modal-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
</style>
