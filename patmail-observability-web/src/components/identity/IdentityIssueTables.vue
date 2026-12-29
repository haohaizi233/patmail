<script setup lang="ts">
import { computed, ref } from 'vue'
import type { IdentityIssuesResponse } from '../../models/identity'
import { accountStateLabel, departmentStateLabel, observationMethodLabel } from '../../utils/domain-labels'
import { formatDateTimeInTz } from '../../utils/duration-format'
import EmptyState from '../common/EmptyState.vue'
import StatusBadge from '../common/StatusBadge.vue'
import TruncatedText from '../common/TruncatedText.vue'

const props = defineProps<{
  issues: IdentityIssuesResponse
  timezone: string
  canWrite: boolean
}>()

const emit = defineEmits<{
  prefillConflict: [accountId: string, departmentId: string | null, validFrom: string]
  prefillObservation: [obsRef: string, installationId: string]
}>()

const obsSearch = ref('')

const filteredObservations = computed(() => {
  const q = obsSearch.value.trim().toLowerCase()
  if (!q) return props.issues.departmentObservationIssues
  return props.issues.departmentObservationIssues.filter(o =>
    o.observation_ref.toLowerCase().includes(q) ||
    o.source_system_id.toLowerCase().includes(q) ||
    o.subject_ref.toLowerCase().includes(q) ||
    (o.external_dept_key || '').toLowerCase().includes(q),
  )
})
</script>

<template>
  <div class="page-stack">
    <div class="grid-12">
      <section class="card col-span-5">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">
              事件归属异常汇总
              <span class="badge neutral tabular">{{ issues.attributionSummary.length }}</span>
            </h3>
            <span class="card-sub">按账号状态与部门解析状态聚合</span>
          </div>
        </div>
        <div v-if="issues.attributionSummary.length" class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>账号归属状态</th>
                <th>部门解析状态</th>
                <th>事件数</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(s, idx) in issues.attributionSummary" :key="idx">
                <td><StatusBadge :status="s.account_state" :label="accountStateLabel(s.account_state)" /></td>
                <td><StatusBadge :status="s.department_state" :label="departmentStateLabel(s.department_state)" /></td>
                <td class="tabular"><strong>{{ s.cnt }}</strong></td>
              </tr>
            </tbody>
          </table>
        </div>
        <EmptyState v-else title="当前无待核验归属问题" description="所有已入库事件的账号与部门归属均正常。" />
      </section>

      <section class="card col-span-7">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">
              同时间部门冲突
              <span class="badge neutral tabular">{{ issues.departmentConflicts.length }}</span>
            </h3>
            <span class="card-sub">同一账号在相同生效时间存在多条部门记录</span>
          </div>
        </div>
        <div v-if="issues.departmentConflicts.length" class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>账号 ID</th>
                <th>部门</th>
                <th>生效时间</th>
                <th>原因 / 状态</th>
                <th v-if="canWrite">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in issues.departmentConflicts" :key="c.history_id">
                <td><TruncatedText :text="c.account_id" mono max-width="160px" copyable /></td>
                <td>{{ c.department_id || '—' }}</td>
                <td class="nowrap muted">{{ formatDateTimeInTz(c.valid_from, timezone, c.valid_from) }}</td>
                <td><StatusBadge :status="c.status" :label="c.reason_code || c.status" /></td>
                <td v-if="canWrite">
                  <button
                    type="button"
                    class="btn sm ghost"
                    @click="emit('prefillConflict', c.account_id, c.department_id, c.valid_from)"
                  >
                    去修订
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <EmptyState v-else title="暂无部门冲突" description="当前未检测到同时间重叠的部门归属记录。" />
      </section>
    </div>

    <section class="card">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">
            待处理部门观测
            <span class="badge neutral tabular">{{ filteredObservations.length }}</span>
          </h3>
          <span class="card-sub">终端上报但尚未映射到组织业务部门树的观测记录</span>
        </div>
        <input
          v-model="obsSearch"
          class="field-input compact"
          placeholder="搜索引用 / 来源 / 外部部门键"
          style="width: 240px"
        />
      </div>
      <div v-if="filteredObservations.length" class="table-wrap table-scroll-y">
        <table>
          <thead>
            <tr>
              <th>观测引用</th>
              <th>来源系统</th>
              <th>账号引用</th>
              <th>外部部门键</th>
              <th>采集方式</th>
              <th>解析状态</th>
              <th>观测时间</th>
              <th v-if="canWrite">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="obs in filteredObservations" :key="`${obs.installation_id}-${obs.observation_ref}`">
              <td><TruncatedText :text="obs.observation_ref" mono max-width="150px" copyable /></td>
              <td>{{ obs.source_system_id }}</td>
              <td><TruncatedText :text="obs.subject_ref" mono max-width="140px" /></td>
              <td class="mono">{{ obs.external_dept_key || '—' }}</td>
              <td>{{ observationMethodLabel(obs.method) }}</td>
              <td><StatusBadge :status="obs.resolution_state" :label="departmentStateLabel(obs.resolution_state)" /></td>
              <td class="nowrap muted">{{ formatDateTimeInTz(obs.observed_at, timezone, obs.observed_at) }}</td>
              <td v-if="canWrite">
                <button
                  type="button"
                  class="btn sm ghost"
                  @click="emit('prefillObservation', obs.observation_ref, obs.installation_id)"
                >
                  审核
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState v-else title="暂无待处理部门观测" description="所有终端上报的部门观测均已完成解析或无搜索匹配。" />
    </section>
  </div>
</template>
