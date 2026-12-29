<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useSession } from '../../composables/useSession'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { fetchAccountCoverage, fetchAccounts } from '../../services/identity-api'
import type { AccountCoverageResponse, AccountSummaryItem } from '../../models/identity'

const router = useRouter()
const { token } = useSession()
const { begin } = useRequestCancellation()

const loading = ref(false)
const error = ref('')
const coverage = ref<AccountCoverageResponse | null>(null)
const items = ref<AccountSummaryItem[]>([])
const total = ref(0)
const page = ref(1)
const sourceSystemId = ref('')
const businessDepartmentId = ref('')

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined) return '—'
  return `${(v * 100).toFixed(1)}%`
}

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('accounts')
  loading.value = true
  error.value = ''
  try {
    const [cov, list] = await Promise.all([
      fetchAccountCoverage(token.value, { sourceSystemId: sourceSystemId.value || undefined }, req.signal),
      fetchAccounts(
        token.value,
        {
          sourceSystemId: sourceSystemId.value || undefined,
          businessDepartmentId: businessDepartmentId.value || undefined,
          page: page.value,
          pageSize: 20,
        },
        req.signal,
      ),
    ])
    if (req.isCurrent()) {
      coverage.value = cov
      items.value = list.items
      total.value = list.total
    }
  } catch (err) {
    if (req.isCurrent()) {
      error.value = err instanceof Error ? err.message : '加载账号统计失败'
    }
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

watch([sourceSystemId, businessDepartmentId, page], () => {
  void load()
})

onMounted(() => {
  void load()
})
</script>

<template>
  <section class="page-section">
    <div v-if="coverage" class="card" style="margin-bottom: 16px; padding: 16px">
      <div style="display: flex; flex-wrap: wrap; gap: 24px">
        <div>
          <div class="muted">活跃知易通账号</div>
          <div class="tabular" style="font-size: 24px; font-weight: 600">{{ coverage.activeAccounts }}</div>
        </div>
        <div>
          <div class="muted">活跃终端（安装实例）</div>
          <div class="tabular" style="font-size: 24px; font-weight: 600">{{ coverage.activeInstallations }}</div>
        </div>
        <div>
          <div class="muted">有效运行次数</div>
          <div class="tabular" style="font-size: 24px; font-weight: 600">{{ coverage.executions }}</div>
        </div>
        <div>
          <div class="muted">账号识别率</div>
          <div class="tabular" style="font-size: 24px; font-weight: 600">{{ fmtPct(coverage.identityCoverage) }}</div>
        </div>
        <div>
          <div class="muted">业务部门识别率</div>
          <div class="tabular" style="font-size: 24px; font-weight: 600">{{ fmtPct(coverage.departmentCoverage) }}</div>
        </div>
        <div>
          <div class="muted">核验记录 / 唯一成果</div>
          <div class="tabular" style="font-size: 24px; font-weight: 600">
            {{ coverage.verifiedRecords }} /
            {{ coverage.uniqueOutcomes === null ? '不可确定' : coverage.uniqueOutcomes }}
          </div>
        </div>
      </div>
      <p class="muted" style="margin-top: 8px; font-size: 12px">
        知易通账号数不等于自然人数；同一账号可在多台终端使用；跨部门活跃账号不可直接相加。
      </p>
    </div>

    <div class="card" style="padding: 16px">
      <div style="display: flex; gap: 12px; align-items: center; margin-bottom: 12px; flex-wrap: wrap">
        <select v-model="sourceSystemId" class="input" style="max-width: 180px">
          <option value="">全部来源系统</option>
          <option value="large">large（大客户）</option>
          <option value="sme">sme（中小客户）</option>
          <option value="pcl">pcl</option>
        </select>
        <input v-model="businessDepartmentId" class="input" placeholder="业务部门 ID 筛选" style="max-width: 220px" />
        <button class="btn" :disabled="loading" @click="load">刷新</button>
      </div>

      <p v-if="error" class="muted" style="color: var(--color-danger, #c0392b)">{{ error }}</p>
      <div v-else-if="loading" class="muted">加载中...</div>
      <div v-else-if="!items.length" class="muted">当前范围尚无已识别账号。</div>
      <table v-else class="data-table" style="width: 100%">
        <thead>
          <tr>
            <th>账号别名</th>
            <th>来源</th>
            <th>发生时部门</th>
            <th>活跃终端</th>
            <th>运行次数</th>
            <th>异常运行</th>
            <th>核验记录</th>
            <th>唯一成果</th>
            <th>最近业务时间</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in items" :key="row.accountId">
            <td>{{ row.displayAlias }}</td>
            <td>{{ row.sourceSystemId || '—' }}</td>
            <td>{{ row.departmentsInRange.length ? row.departmentsInRange.join(', ') : '待识别部门' }}</td>
            <td class="tabular">{{ row.activeInstallations }}</td>
            <td class="tabular">{{ row.executions }}</td>
            <td class="tabular">{{ row.errorRuns }}</td>
            <td class="tabular">{{ row.verifiedRecords }}</td>
            <td class="tabular">{{ row.uniqueOutcomes === null ? '不可确定' : row.uniqueOutcomes }}</td>
            <td>{{ row.lastBusinessAt || '—' }}</td>
            <td>
              <button class="btn btn-sm" @click="router.push(`/accounts/${encodeURIComponent(row.accountId)}`)">详情</button>
            </td>
          </tr>
        </tbody>
      </table>
      <div v-if="total > 20" style="display: flex; gap: 8px; justify-content: flex-end; margin-top: 12px">
        <button class="btn btn-sm" :disabled="page <= 1" @click="page -= 1">上一页</button>
        <span class="muted">第 {{ page }} 页 / 共 {{ total }} 个账号</span>
        <button class="btn btn-sm" :disabled="page * 20 >= total" @click="page += 1">下一页</button>
      </div>
    </div>
  </section>
</template>
