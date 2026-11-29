<script setup lang="ts">
import { computed, inject, ref, type Ref } from 'vue'
import PageHead from '../../shell/components/PageHead.vue'
import { bg } from '../../shell/assets'
import QueryTemplateSection from '../../floating/QueryTemplateSection.vue'
import LimitQuerySection from '../../floating/LimitQuerySection.vue'
import FilingSearchQuery from '../components/FilingSearchQuery.vue'
import FeeSearchQuery from '../components/FeeSearchQuery.vue'
import PatentSearchQuery from '../components/PatentSearchQuery.vue'
import type { MessageBridge } from '../../shared/message'
import { useWorkspace } from '../composables/useWorkspace'

const bridge = inject<MessageBridge>('bridge')
const activeRoute = inject<Ref<string> | undefined>('activeRoute', undefined)
const { connection } = useWorkspace()
const ready = computed(() => connection.value.sessionStatus === 'authenticated')
const patentActive = computed(() => !activeRoute || activeRoute.value === '/templates')
const surface = ref<'file' | 'limit' | 'filing' | 'fee' | 'patent'>('file')
</script>

<template>
  <PageHead title="查询模板" desc="在这里维护各查询模块的常用条件。" :art="bg('发文前预览一次.png')" />
  <section v-if="!ready" class="card"><p class="empty">尚未确认 EASY 用户，不能读取查询模板。</p></section>
  <template v-else>
    <section class="card template-switch">
      <div class="inline-actions">
        <button type="button" :class="surface === 'file' ? 'solid' : 'ghost'" @click="surface = 'file'">文件管理</button>
        <button type="button" :class="surface === 'limit' ? 'solid' : 'ghost'" @click="surface = 'limit'">期限监控</button>
        <button type="button" :class="surface === 'filing' ? 'solid' : 'ghost'" @click="surface = 'filing'">递交管理</button>
        <button type="button" :class="surface === 'fee' ? 'solid' : 'ghost'" @click="surface = 'fee'">费用查询</button>
        <button type="button" :class="surface === 'patent' ? 'solid' : 'ghost'" @click="surface = 'patent'">专利查询</button>
      </div>
      <p class="hint">{{ surface === 'file' ? '文件管理的模板。点上面的名字套用，改完可以存到本机和原网站。' : surface === 'limit' ? '期限监控的模板。点上面的名字套用，改完保存到原网站。' : surface === 'fee' ? '费用查询的模板。点上面的名字套用，改完保存到原网站。' : surface === 'patent' ? '套用或修改专利查询条件后，可命名并保存到当前 EASY 账号。' : '递交管理的模板。点上面的名字套用，改完条件更新回去。只存在本机：原站没有模板功能。' }}</p>
    </section>
    <QueryTemplateSection v-if="surface === 'file'" :bridge="bridge" :can-search="false" :user-id="connection.operatorId" :origin="connection.easyOrigin" mode="history" :page-size="20" />
    <LimitQuerySection v-else-if="surface === 'limit'" :bridge="bridge" :user-id="connection.operatorId" :can-search="false" />
    <FilingSearchQuery v-else-if="surface === 'filing'" :bridge="bridge" :user-id="connection.operatorId" :can-search="false" manage />
    <FeeSearchQuery v-else-if="surface === 'fee'" :bridge="bridge" :user-id="connection.operatorId" :can-search="false" manage />
    <PatentSearchQuery v-else :key="JSON.stringify([connection.easyOrigin, connection.operatorId])" :bridge="bridge" :user-id="connection.operatorId" :can-search="false" :is-active="patentActive" manage />
  </template>
</template>
