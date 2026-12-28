<script setup lang="ts">
import { useSession } from '../../composables/useSession'
import PolicyCenterPanel from '../../components/PolicyCenterPanel.vue'
import ErrorState from '../../components/common/ErrorState.vue'

const { token } = useSession()
</script>

<template>
  <section class="policy-page">
    <PolicyCenterPanel v-if="token" :token="token" />
    <ErrorState v-else message="请先登录后管理遥测策略" :retryable="false" />
  </section>
</template>

<style scoped>
.policy-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
</style>
