<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useSession } from '../../composables/useSession'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { fetchAccountDetail } from '../../services/identity-api'
import type { AccountDetailResponse } from '../../models/identity'

const route = useRoute()
const router = useRouter()
const { token } = useSession()
const { begin } = useRequestCancellation()

const accountId = computed(() => String(route.params.accountId || ''))
const loading = ref(false)
const error = ref('')
const detail = ref<AccountDetailResponse | null>(null)

async function load(): Promise<void> {
  if (!token.value || !accountId.value) return
  const req = begin('account-detail')
  loading.value = true
  error.value = ''
  try {
    const res = await fetchAccountDetail(token.value, accountId.value, {}, req.signal)
    if (req.isCurrent()) detail.value = res
  } catch (err) {
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载账号详情失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

watch(accountId, () => {
  void load()
})

onMounted(() => {
  void load()
})
</script>

<template>
  <section class="page-section">
    <div style="margin-bottom: 12px">
      <button class="btn btn-sm" @click="router.push('/accounts')">返回账号列表</button>
    </div>
    <p v-if="error" class="muted" style="color: var(--color-danger, #c0392b)">{{ error }}</p>
    <div v-else-if="loading" class="muted">加载中...</div>
    <div v-else-if="detail" style="display: grid; gap: 16px">
      <div class="card" style="padding: 16px">
        <h3 style="margin: 0 0 8px 0">{{ detail.displayAlias }}</h3>
        <div style="display: flex; flex-wrap: wrap; gap: 24px">
          <div><span class="muted">来源系统：</span>{{ detail.sourceSystemId || '—' }}</div>
          <div><span class="muted">当前部门：</span>{{ detail.currentDepartmentId || '待识别 / 不在授权范围' }}</div>
          <div><span class="muted">活跃终端：</span><strong class="tabular">{{ detail.activeInstallations }}</strong></div>
          <div><span class="muted">运行次数：</span><strong class="tabular">{{ detail.executions }}</strong></div>
          <div>
            <span class="muted">核验 / 唯一成果：</span>
            <strong class="tabular">
              {{ detail.verifiedRecords }} / {{ detail.uniqueOutcomes === null ? '不可确定' : detail.uniqueOutcomes }}
            </strong>
          </div>
        </div>
      </div>

      <div class="card" style="padding: 16px">
        <h4 style="margin: 0 0 8px 0">工作流分布</h4>
        <table v-if="detail.workflowBreakdown.length" class="data-table" style="width: 100%">
          <thead><tr><th>工作流</th><th>运行次数</th><th>异常次数</th></tr></thead>
          <tbody>
            <tr v-for="wf in detail.workflowBreakdown" :key="wf.workflowId">
              <td>{{ wf.workflowId }}</td>
              <td class="tabular">{{ wf.executions }}</td>
              <td class="tabular">{{ wf.errorRuns }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="muted">暂无工作流记录。</div>
      </div>

      <div class="card" style="padding: 16px">
        <h4 style="margin: 0 0 8px 0">授权范围内历史部门变更</h4>
        <table v-if="detail.departmentHistory.length" class="data-table" style="width: 100%">
          <thead><tr><th>部门</th><th>生效开始</th><th>生效结束</th><th>来源</th><th>可信度</th><th>状态</th></tr></thead>
          <tbody>
            <tr v-for="(h, idx) in detail.departmentHistory" :key="idx">
              <td>{{ h.department_id || '未分配' }}</td>
              <td>{{ h.valid_from }}</td>
              <td>{{ h.valid_to || '至今' }}</td>
              <td>{{ h.source }}</td>
              <td>{{ h.confidence }}</td>
              <td>{{ h.status }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="muted">暂无历史部门记录。</div>
      </div>

      <div v-if="detail.installations.length" class="card" style="padding: 16px">
        <h4 style="margin: 0 0 8px 0">关联终端（仅授权运维/管理员可见）</h4>
        <table class="data-table" style="width: 100%">
          <thead><tr><th>安装实例</th><th>运行次数</th><th>最近业务时间</th></tr></thead>
          <tbody>
            <tr v-for="inst in detail.installations" :key="inst.installationId">
              <td>{{ inst.installationId }}</td>
              <td class="tabular">{{ inst.executions }}</td>
              <td>{{ inst.lastBusinessAt || '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </section>
</template>
