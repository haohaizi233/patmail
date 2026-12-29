<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { usePermissions } from '../../composables/usePermissions'
import { useSession } from '../../composables/useSession'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { applyIdentityResolution, fetchIdentityIssues } from '../../services/identity-api'
import type { IdentityIssuesResponse } from '../../models/identity'

const { token } = useSession()
const { hasPermission } = usePermissions()
const { begin } = useRequestCancellation()
const loading = ref(false)
const error = ref('')
const actionMsg = ref('')
const issues = ref<IdentityIssuesResponse | null>(null)

const resAction = ref<'register_department' | 'bind_department' | 'revert_revision'>('bind_department')
const resTargetId = ref('')
const resDepartmentId = ref('')
const resDeptName = ref('')
const resParentId = ref('')
const resEffectiveFrom = ref('')
const resReason = ref('')
const previewResult = ref<Record<string, unknown> | null>(null)
const submitting = ref(false)

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('identity-issues')
  loading.value = true
  error.value = ''
  try {
    const res = await fetchIdentityIssues(token.value, 100, req.signal)
    if (req.isCurrent()) issues.value = res
  } catch (err) {
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载归属质量数据失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

async function submitResolution(previewOnly: boolean): Promise<void> {
  if (!token.value || !resTargetId.value.trim() || !resReason.value.trim()) {
    error.value = '请填写目标 ID 和修订原因'
    return
  }
  submitting.value = true
  error.value = ''
  actionMsg.value = ''
  try {
    const body: Record<string, unknown> = {
      action: resAction.value,
      targetId: resTargetId.value.trim(),
      reason: resReason.value.trim(),
      previewOnly,
      ...(previewOnly ? {} : { idempotencyKey: `ui_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` }),
      ...(resDepartmentId.value.trim() ? { departmentId: resDepartmentId.value.trim() } : {}),
      ...(resDeptName.value.trim() ? { deptName: resDeptName.value.trim() } : {}),
      ...(resParentId.value.trim() ? { parentDepartmentId: resParentId.value.trim() } : {}),
      ...(resEffectiveFrom.value.trim() ? { effectiveFrom: resEffectiveFrom.value.trim() } : {}),
    }
    const res = await applyIdentityResolution(token.value, body)
    if (previewOnly) {
      previewResult.value = res
    } else {
      previewResult.value = null
      actionMsg.value = `修订已提交（版本 ${String(res.revisionId || '')}），影响 ${String(res.affectedRows ?? 0)} 条。`
      await load()
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '修订操作失败'
  } finally {
    submitting.value = false
  }
}

onMounted(() => {
  void load()
})
</script>

<template>
  <section class="page-section">
    <div style="margin-bottom: 12px; display: flex; justify-content: flex-end">
      <button class="btn btn-sm" :disabled="loading" @click="load">刷新</button>
    </div>
    <p v-if="error" class="muted" style="color: var(--color-danger, #c0392b)">{{ error }}</p>
    <p v-if="actionMsg" class="muted" style="color: var(--color-success, #16a34a)">{{ actionMsg }}</p>

    <div v-if="hasPermission('identity:resolutions:write')" class="card" style="padding: 16px; margin-bottom: 16px">
      <h4 style="margin: 0 0 12px 0">身份 / 部门人工修订（先预览后确认）</h4>
      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; margin-bottom: 10px">
        <select v-model="resAction" class="input" @change="previewResult = null">
          <option value="bind_department">绑定账号业务部门</option>
          <option value="register_department">注册/更新业务部门</option>
          <option value="revert_revision">撤回历史修订</option>
        </select>
        <input v-model="resTargetId" class="input" :placeholder="resAction === 'revert_revision' ? '修订 ID' : resAction === 'register_department' ? '部门 ID' : '账号 ID'" />
        <input v-if="resAction !== 'revert_revision'" v-model="resDepartmentId" class="input" placeholder="业务部门 ID" />
        <input v-if="resAction === 'register_department'" v-model="resDeptName" class="input" placeholder="部门名称" />
        <input v-if="resAction === 'register_department'" v-model="resParentId" class="input" placeholder="父部门 ID（可选）" />
        <input v-if="resAction === 'bind_department'" v-model="resEffectiveFrom" class="input" placeholder="生效时间 ISO（可选）" />
        <input v-model="resReason" class="input" placeholder="修订原因（必填）" />
      </div>
      <div style="display: flex; gap: 8px; align-items: center">
        <button class="btn btn-sm" :disabled="submitting" @click="submitResolution(true)">预览影响</button>
        <button class="btn btn-sm primary" :disabled="submitting || !previewResult" @click="submitResolution(false)">确认提交</button>
      </div>
      <pre v-if="previewResult" class="muted" style="margin-top: 10px; font-size: 12px; white-space: pre-wrap">{{ JSON.stringify(previewResult, null, 2) }}</pre>
    </div>

    <div v-if="loading" class="muted">加载中...</div>
    <div v-else-if="issues" style="display: grid; gap: 16px">
      <div class="card" style="padding: 16px">
        <h4 style="margin: 0 0 8px 0">事件归属异常汇总</h4>
        <table v-if="issues.attributionSummary.length" class="data-table" style="width: 100%">
          <thead><tr><th>账号归属状态</th><th>部门解析状态</th><th>事件数</th></tr></thead>
          <tbody>
            <tr v-for="(s, idx) in issues.attributionSummary" :key="idx">
              <td>{{ s.account_state }}</td>
              <td>{{ s.department_state }}</td>
              <td class="tabular">{{ s.cnt }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="muted">当前无待核验归属问题。</div>
      </div>

      <div class="card" style="padding: 16px">
        <h4 style="margin: 0 0 8px 0">同时间部门冲突</h4>
        <table v-if="issues.departmentConflicts.length" class="data-table" style="width: 100%">
          <thead><tr><th>账号</th><th>部门</th><th>生效时间</th><th>原因</th></tr></thead>
          <tbody>
            <tr v-for="c in issues.departmentConflicts" :key="c.history_id">
              <td>{{ c.account_id }}</td>
              <td>{{ c.department_id || '—' }}</td>
              <td>{{ c.valid_from }}</td>
              <td>{{ c.reason_code || c.status }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="muted">暂无部门冲突。</div>
      </div>
    </div>
  </section>
</template>
