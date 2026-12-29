<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useSession } from '../../composables/useSession'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { fetchIdentityIssues } from '../../services/identity-api'
import type { IdentityIssuesResponse } from '../../models/identity'

const { token } = useSession()
const { begin } = useRequestCancellation()
const loading = ref(false)
const error = ref('')
const issues = ref<IdentityIssuesResponse | null>(null)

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
    <div v-else-if="loading" class="muted">加载中...</div>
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
