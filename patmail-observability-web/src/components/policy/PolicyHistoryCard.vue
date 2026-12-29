<script setup lang="ts">
import type { PolicyVersionItem } from '../../services/api'
import { policyVersionStatusLabel } from '../../utils/domain-labels'
import { formatDateTimeInTz } from '../../utils/duration-format'

defineProps<{
  versions: readonly PolicyVersionItem[]
  timezone: string
  canWrite?: boolean
}>()

const emit = defineEmits<{
  rollback: [revision: number]
}>()

function badgeClass(status: string): string {
  if (status === 'published' || status === 'active') return 'badge ok'
  if (status === 'draft') return 'badge warn'
  if (status === 'revoked') return 'badge err'
  return 'badge neutral'
}
</script>

<template>
  <div class="card">
    <div class="card-head">
      <div class="card-title-group">
        <h3 class="card-title">发布历史</h3>
        <span class="card-sub">历史策略版本审计与一键回滚</span>
      </div>
    </div>
    <div v-if="versions.length" class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>版本</th>
            <th>状态</th>
            <th>发布人</th>
            <th>时间</th>
            <th>说明</th>
            <th v-if="canWrite">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="v in versions" :key="`${v.policy_id}-${v.revision}`">
            <td><span class="badge neutral tabular">v{{ v.revision }}</span></td>
            <td>
              <span :class="badgeClass(v.status)" :title="v.status">
                {{ policyVersionStatusLabel(v.status) }}
              </span>
            </td>
            <td>{{ v.created_by }}</td>
            <td class="nowrap muted">{{ formatDateTimeInTz(v.published_at || v.created_at, timezone, '—') }}</td>
            <td>{{ v.notes || '-' }}</td>
            <td v-if="canWrite">
              <button
                v-if="v.status === 'superseded'"
                type="button"
                class="btn sm"
                @click="emit('rollback', v.revision)"
              >
                回滚
              </button>
              <span v-else class="muted">-</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty" style="padding: 18px 12px;">暂无历史发布记录</div>
  </div>
</template>
