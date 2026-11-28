<script setup>
import { computed, ref, useId } from 'vue'
import Avatar from './Avatar.vue'
import WorkspaceScrollbar from './WorkspaceScrollbar.vue'
import { bg, icon } from '../assets'
import { nav } from '../data'

const props = defineProps({
  // eslint-disable-next-line vue/require-default-prop -- 存量豁免：optional prop 由父组件保证传入
  page: String,
  items: { type: Array, default: null },
  profileName: { type: String, default: '林小樱' },
  profileDept: { type: String, default: '知识产权部' },
  avatarSrc: { type: String, default: '' },
  showDemo: { type: Boolean, default: true },
  showSettings: { type: Boolean, default: true },
  showMode: { type: Boolean, default: false },
  mode: { type: String, default: 'large' },
  modeBusy: { type: Boolean, default: false },
  workspaceScrollbar: { type: Boolean, default: false }
})
const emit = defineEmits(['navigate', 'settings', 'preview', 'mode'])
const menu = computed(() => props.items || nav)
const expanded = ref(false)
const workspace = ref(null)
const workspaceId = useId()
const isQueryPage = computed(() => menu.value.some(item => item.children?.some(child => child.name === props.page)))
const ICON_CROP = {
  44: { viewBox: '259 282 670 670', size: 1254 },
  45: { viewBox: '167 148 910 910', size: 1254 },
  46: { viewBox: '139 138 744 744', size: 1024 }
}
</script>

<template>
  <div class="shell">
    <header class="topbar">
      <button class="logo-btn" @click="emit('navigate', '首页')">
        <img :src="bg('专利发文自动化.png')" alt="PatMail 专利发文自动化" />
      </button>
      <img class="slogan" :src="bg('让每一封专业邮件，都温柔且高效.png')" alt="让每一封专业邮件都温柔且高效" />
      <div class="top-actions">
        <slot name="top-actions" />
      </div>
      <button class="profile" @click="emit('settings', '个人资料')">
        <img v-if="avatarSrc" class="avatar-face" :src="avatarSrc" alt="" v-hint="'点击放大'" @click.stop="emit('preview')" />
        <Avatar v-else />
        <span><b>{{ profileName }}</b><small>{{ profileDept }}</small></span>
        <svg viewBox="0 0 12 12"><path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
      </button>
      <img class="daily" :src="bg('今天也要高效发文.png')" alt="今天也要高效发文呀" />
    </header>
    <div class="frame" :class="{ 'frame-with-scrollbar': workspaceScrollbar }">
      <aside class="sidebar">
        <nav>
          <div v-for="item in menu" :key="item.name" class="nav-entry">
          <button :class="{ active: page === item.name || (item.children && isQueryPage) }" :aria-expanded="item.children ? expanded : undefined" @click="item.children ? expanded = !expanded : emit('navigate', item.name)">
            <svg v-if="ICON_CROP[item.icon]" class="nav-icon" :viewBox="ICON_CROP[item.icon].viewBox" aria-hidden="true"><image :href="icon(item.icon)" :width="ICON_CROP[item.icon].size" :height="ICON_CROP[item.icon].size" /></svg>
            <img v-else-if="item.icon" class="nav-icon" :src="icon(item.icon)" alt="" />
            <svg v-else-if="item.path === 'home'" viewBox="0 0 24 24"><path d="M4 11.5 12 5l8 6.5V20a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>
            <svg v-else-if="item.path === 'task'" viewBox="0 0 24 24"><rect x="5" y="4" width="14" height="16" rx="2" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M8 9h8M8 13h8M8 17h5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
            <svg v-else-if="item.path === 'rule'" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M18.4 5.6l-1.8 1.8M7.4 16.6l-1.8 1.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
            <svg v-else-if="item.path === 'users'" viewBox="0 0 24 24"><circle cx="9" cy="9" r="3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M4 19c.6-3 2.4-4.5 5-4.5S13.4 16 14 19" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="16.5" cy="9" r="2.2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M16 14.6c2 .3 3.4 1.5 4 3.4" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>
            <svg v-else-if="item.path === 'file'" viewBox="0 0 24 24"><path d="M4 7.5A1.5 1.5 0 0 1 5.5 6H10l2 2h6.5A1.5 1.5 0 0 1 20 9.5v8A1.5 1.5 0 0 1 18.5 19h-13A1.5 1.5 0 0 1 4 17.5z" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>
            <svg v-else-if="item.path === 'limit'" viewBox="0 0 24 24"><circle cx="12" cy="13" r="7" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 9.5V13l2.5 1.5M9 4h6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
            <svg v-else-if="item.path === 'record'" viewBox="0 0 24 24"><rect x="6" y="3.5" width="12" height="17" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M9 8h6M9 12h6M9 16h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
            <svg v-else-if="item.path === 'contact'" viewBox="0 0 24 24"><rect x="4" y="6" width="16" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m5 8 7 5 7-5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>
            <svg v-else viewBox="0 0 24 24"><path d="M5 19V10M10 19V5M15 19v-7M20 19V8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
            <span>{{ item.name }}</span>
            <span v-if="item.children" class="nav-chevron" aria-hidden="true">{{ expanded ? '⌄' : '›' }}</span>
          </button>
          <div v-if="item.children && expanded" class="nav-children" :aria-label="item.name">
            <button v-for="child in item.children" :key="child.name" :class="{ active: page === child.name }" :aria-current="page === child.name ? 'page' : undefined" @click="emit('navigate', child.name)">
              <svg v-if="ICON_CROP[child.icon]" class="nav-icon" :viewBox="ICON_CROP[child.icon].viewBox" aria-hidden="true"><image :href="icon(child.icon)" :width="ICON_CROP[child.icon].size" :height="ICON_CROP[child.icon].size" /></svg>
              <img v-else class="nav-icon" :src="icon(child.icon)" alt="" />
              <span>{{ child.name }}</span>
            </button>
          </div>
          </div>
        </nav>
        <img class="mascot" :src="bg('专业细节，守护创新.png')" alt="专注细节 守护创新 让知识更有力量" />
        <button v-if="showSettings" class="settings" :class="{ active: page === '系统设置' }" @click="emit('settings', '系统设置')">
          <img class="nav-icon" :src="icon(39)" alt="" />
          系统设置
        </button>
        <div v-if="showMode" class="mode-switch" role="group" aria-label="客户系统">
          <button type="button" :class="{ on: mode === 'large' }" :disabled="modeBusy" v-hint="'http://183.36.43.66:88 或 http://d.hiseeip.com:88'" @click="emit('mode', 'large')">大客户</button>
          <button type="button" :class="{ on: mode === 'sme' }" :disabled="modeBusy" v-hint="'http://183.36.43.44:88 或 http://z.hiseeip.com:88'" @click="emit('mode', 'sme')">中小客户</button>
        </div>
        <button v-if="showDemo" class="float-entry" @click="emit('navigate', '浮窗')">发文浮窗预览</button>
      </aside>
      <div :id="workspaceId" ref="workspace" class="workspace">
        <div class="workspace-body">
          <slot />
        </div>
        <footer class="site-foot">
          <span>© 2026 PatMail　专利发文自动化系统 v1.6.4　|　让知识产权服务更简单、更温暖、更高效 ♡</span>
          <span>Innovation for a Brighter Tomorrow. ♡</span>
        </footer>
      </div>
      <WorkspaceScrollbar v-if="workspaceScrollbar && workspace" :scroller="workspace" :controls="workspaceId" />
    </div>
  </div>
</template>
