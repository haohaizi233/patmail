<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useCatalog } from '../composables/useCatalog'
import { usePermissions } from '../composables/usePermissions'
import { useSession } from '../composables/useSession'
import {
  buildHalfOpenDateRange,
  type RemoteSyncCommandSummary,
  type RemoteSyncCommandType,
  type RemoteSyncPreviewResponse,
  type RemoteSyncTargetKind,
} from '../models/remote-sync'
import { createRemoteSyncCommand, fetchRemoteSyncCommands, previewRemoteSyncCommand } from '../services/remote-sync-api'

const props = defineProps<{
  open: boolean
  initialInstallationIds?: string[]
  initialTargetKind?: RemoteSyncTargetKind
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'created', command: RemoteSyncCommandSummary): void
}>()

const { token } = useSession()
const { catalogItems, loadCatalog } = useCatalog()
const { canCreateBatchRemoteSync, canCreateOrgRemoteSync, canCreateReconcile } = usePermissions()

const step = ref<1 | 2 | 3 | 4>(1)
const targetKind = ref<RemoteSyncTargetKind>('single')
const selectedIdsText = ref('')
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

const preview = ref<RemoteSyncPreviewResponse | null>(null)
const idempotencyKey = ref('')
const busy = ref(false)
const error = ref('')

watch(
  () => props.open,
  isOpen => {
    if (!isOpen) return
    if (token.value) void loadCatalog(token.value)
    step.value = 1
    error.value = ''
    preview.value = null
    confirmLargeScope.value = false
    idempotencyKey.value = `ui_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
    if (props.initialInstallationIds && props.initialInstallationIds.length > 0) {
      targetKind.value = props.initialInstallationIds.length === 1 ? 'single' : 'selected'
      selectedIdsText.value = props.initialInstallationIds.join('\n')
    } else if (props.initialTargetKind) {
      targetKind.value = props.initialTargetKind
    } else {
      targetKind.value = 'single'
      selectedIdsText.value = ''
    }
    commandType.value = 'FLUSH_PENDING'
    selectedWorkflowIds.value = []
    workflowSearch.value = ''
    reason.value = ''
  },
)

const filteredWorkflows = computed(() => {
  const q = workflowSearch.value.trim().toLowerCase()
  const list = catalogItems.value ?? []
  if (!q) return list
  return list.filter(
    w => (w.display_name || '').toLowerCase().includes(q) || (w.workflow_id || '').toLowerCase().includes(q),
  )
})

function buildTarget() {
  const ids = selectedIdsText.value
    .split(/[\s,;]+/)
    .map(s => s.trim())
    .filter(Boolean)
  if (targetKind.value === 'single') return { kind: 'single' as const, installationIds: ids.slice(0, 1) }
  if (targetKind.value === 'selected') return { kind: 'selected' as const, installationIds: ids }
  if (targetKind.value === 'department') return { kind: 'department' as const, departmentId: departmentId.value.trim() }
  if (targetKind.value === 'extension_version') return { kind: 'extension_version' as const, extensionVersion: extensionVersion.value.trim() }
  return { kind: 'all_authorized' as const }
}

function buildFilter() {
  return {
    ...buildHalfOpenDateRange(dateFrom.value, dateTo.value, 'Asia/Shanghai'),
    workflowIds: [...selectedWorkflowIds.value],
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

async function runPreview(): Promise<void> {
  if (!token.value) return
  error.value = ''
  if (reason.value.trim().length < 2) {
    error.value = '请填写任务原因（至少 2 个字符，禁止填写密码或令牌）'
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
    step.value = 3
  } catch (err) {
    error.value = err instanceof Error ? err.message : '预览失败'
  } finally {
    busy.value = false
  }
}

async function submitCreate(): Promise<void> {
  if (!token.value || !preview.value || busy.value) return
  if (preview.value.requiresLargeScopeConfirm && !confirmLargeScope.value) {
    error.value = '请勾选确认大范围冻结目标数量后再下发'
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
    error.value = err instanceof Error ? err.message : '创建失败（已保留幂等键，请确认后再试）'
  } finally {
    busy.value = false
  }
}

function toggleWorkflow(wfId: string): void {
  const idx = selectedWorkflowIds.value.indexOf(wfId)
  if (idx >= 0) selectedWorkflowIds.value.splice(idx, 1)
  else selectedWorkflowIds.value.push(wfId)
}
</script>

<template>
  <div v-if="open" class="modal-backdrop" role="dialog" aria-modal="true" aria-label="新建远程同步任务" data-testid="create-remote-sync-modal">
    <div class="modal-card">
      <div class="modal-head">
        <div>
          <h3>新建远程同步任务</h3>
          <p class="muted" style="margin: 2px 0 0; font-size: 12px">步骤 {{ step }} / 4 · 仅允许遥测同步，终端空闲满 120 秒后主动领取</p>
        </div>
        <button type="button" class="btn sm ghost" @click="emit('close')">关闭</button>
      </div>

      <div v-if="error" class="alert-banner warn" role="alert">{{ error }}</div>

      <!-- Step 1: Target Selection -->
      <div v-if="step === 1" class="step-body">
        <label class="field-label">1. 选择目标范围（默认不选全组织）</label>
        <div class="radio-grid">
          <label class="radio-item"><input v-model="targetKind" type="radio" value="single" /> 单台终端</label>
          <label v-if="canCreateBatchRemoteSync" class="radio-item"><input v-model="targetKind" type="radio" value="selected" /> 选中多台</label>
          <label v-if="canCreateBatchRemoteSync" class="radio-item"><input v-model="targetKind" type="radio" value="department" /> 指定部门</label>
          <label v-if="canCreateBatchRemoteSync" class="radio-item"><input v-model="targetKind" type="radio" value="extension_version" /> 指定扩展版本</label>
          <label v-if="canCreateOrgRemoteSync" class="radio-item"><input v-model="targetKind" type="radio" value="all_authorized" /> 全部已授权终端</label>
        </div>
        <textarea
          v-if="targetKind === 'single' || targetKind === 'selected'"
          v-model="selectedIdsText"
          class="field-input"
          rows="3"
          placeholder="输入终端 ID（多台请换行或逗号分隔）"
        />
        <input v-else-if="targetKind === 'department'" v-model="departmentId" class="field-input" placeholder="部门 ID，如 dept-ip" />
        <input v-else-if="targetKind === 'extension_version'" v-model="extensionVersion" class="field-input" placeholder="扩展版本号，如 2.4.0" />
        <div v-else class="alert-banner warn">全组织任务将冻结当前全部已授权终端名单，后续新增终端不会自动加入。</div>
        <div class="modal-foot">
          <button type="button" class="btn ghost" @click="emit('close')">取消</button>
          <button type="button" class="btn primary" @click="step = 2">下一步</button>
        </div>
      </div>

      <!-- Step 2: Mode, Filter & Reason -->
      <div v-else-if="step === 2" class="step-body">
        <label class="field-label">2. 选择同步模式</label>
        <div class="radio-grid">
          <label class="radio-item">
            <input v-model="commandType" type="radio" value="FLUSH_PENDING" />
            <span><strong>同步全部待传日志</strong><br /><small class="muted">冻结当前合规待传与到期重试项，不重发已确认历史</small></span>
          </label>
          <label v-if="canCreateReconcile" class="radio-item">
            <input v-model="commandType" type="radio" value="RECONCILE_RETAINED" />
            <span><strong>核对并补传保留期日志</strong><br /><small class="muted">分页核对本机仍保留日志，仅补传服务端确实缺失项</small></span>
          </label>
        </div>

        <div class="two-col">
          <label class="field-block">
            <span class="field-label">开始日期（可选）</span>
            <input v-model="dateFrom" type="date" class="field-input" />
          </label>
          <label class="field-block">
            <span class="field-label">结束日期（可选）</span>
            <input v-model="dateTo" type="date" class="field-input" />
          </label>
        </div>

        <div class="field-block">
          <span class="field-label">筛选工作流（可选，默认全部）</span>
          <input v-model="workflowSearch" class="field-input" placeholder="搜索工作流中文名称或标识…" />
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

        <div class="two-col">
          <label class="field-block">
            <span class="field-label">任务有效期（分钟）</span>
            <input v-model.number="ttlMinutes" type="number" min="5" max="1440" class="field-input" />
          </label>
          <label class="field-block">
            <span class="field-label">原因说明（必填，2–240 字）</span>
            <input v-model="reason" class="field-input" maxlength="240" placeholder="例如：核对下午业务数据" />
          </label>
        </div>

        <div class="modal-foot">
          <button type="button" class="btn ghost" @click="step = 1">上一步</button>
          <button type="button" class="btn primary" :disabled="busy" @click="runPreview">{{ busy ? '预览中…' : '预览影响范围' }}</button>
        </div>
      </div>

      <!-- Step 3: Preview Summary -->
      <div v-else-if="step === 3 && preview" class="step-body" data-testid="remote-sync-preview">
        <div class="alert-banner info">{{ preview.deliveryNotice }}</div>
        <div class="preview-grid">
          <div><span class="muted">冻结目标数：</span><strong>{{ preview.targetCount }}</strong> 台</div>
          <div><span class="muted">排除设备数：</span><strong>{{ preview.excludedCount }}</strong> 台</div>
          <div><span class="muted">能力未知设备：</span><strong>{{ preview.unknownCapabilityCount }}</strong> 台</div>
          <div><span class="muted">预计待传事件：</span><strong>{{ preview.estimatedPendingEvents ?? '未知' }}</strong></div>
          <div><span class="muted">有效期至：</span><span class="mono">{{ preview.expiresAt }}</span></div>
          <div><span class="muted">空闲要求：</span>连续空闲满 120 秒</div>
        </div>
        <div v-if="preview.filterExclusionNote" class="alert-banner warn">{{ preview.filterExclusionNote }}</div>
        <label v-if="preview.requiresLargeScopeConfirm" class="confirm-box">
          <input v-model="confirmLargeScope" type="checkbox" />
          我已确认本次冻结目标数为 {{ preview.targetCount }} 台，仅在终端空闲时执行。
        </label>
        <div class="modal-foot">
          <button type="button" class="btn ghost" @click="step = 2">返回修改</button>
          <button type="button" class="btn primary" :disabled="busy" @click="step = 4">进入确认</button>
        </div>
      </div>

      <!-- Step 4: Final Confirm -->
      <div v-else-if="step === 4 && preview" class="step-body">
        <p style="margin: 0; font-size: 13px">
          即将创建 <strong>{{ commandType === 'FLUSH_PENDING' ? '同步全部待传日志' : '核对并补传保留期日志' }}</strong> 任务，
          冻结目标 <strong>{{ preview.targetCount }}</strong> 台，原因：{{ reason }}。
        </p>
        <p class="muted" style="margin: 0; font-size: 12px">幂等键：<code>{{ idempotencyKey }}</code>（提交防重，超时请先查列表）</p>
        <div class="modal-foot">
          <button type="button" class="btn ghost" :disabled="busy" @click="step = 3">上一步</button>
          <button v-if="error" type="button" class="btn ghost" :disabled="busy" @click="checkRecentCreated">核查任务是否已创建</button>
          <button type="button" class="btn primary" :disabled="busy" data-testid="confirm-create-remote-sync" @click="submitCreate">
            {{ busy ? '创建中…' : '确认创建任务' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal-backdrop { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.48); display: flex; align-items: center; justify-content: center; z-index: 90; padding: 16px; }
.modal-card { width: 100%; max-width: 680px; max-height: 90vh; overflow-y: auto; background: var(--surface-card, #fff); border-radius: 14px; padding: 20px; display: flex; flex-direction: column; gap: 14px; box-shadow: 0 20px 48px rgba(15, 23, 42, 0.2); }
.modal-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.modal-head h3 { margin: 0; font-size: 16px; }
.step-body { display: flex; flex-direction: column; gap: 12px; }
.field-label { font-size: 12px; font-weight: 600; color: var(--text-secondary); }
.field-block { display: flex; flex-direction: column; gap: 4px; }
.radio-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px; }
.radio-item { display: flex; align-items: flex-start; gap: 8px; padding: 10px; border: 1px solid var(--border-subtle, #e2e8f0); border-radius: 8px; font-size: 13px; cursor: pointer; }
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.wf-list { display: flex; flex-wrap: wrap; gap: 6px; max-height: 120px; overflow-y: auto; padding-top: 4px; }
.wf-chip { padding: 4px 10px; font-size: 12px; border: 1px solid var(--border-subtle, #cbd5e1); border-radius: 999px; background: transparent; cursor: pointer; }
.wf-chip.active { background: var(--accent-primary, #2563eb); color: #fff; border-color: transparent; }
.preview-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; font-size: 13px; padding: 12px; background: var(--surface-subtle, #f8fafc); border-radius: 8px; }
.confirm-box { display: flex; align-items: center; gap: 8px; font-size: 13px; padding: 10px; border-radius: 8px; background: #fffbeb; border: 1px solid #fde68a; }
.modal-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
</style>
