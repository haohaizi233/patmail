<script setup lang="ts">
import { ref } from 'vue'
import AppShell from './app/AppShell.vue'
import { useSession } from './composables/useSession'

const { isAuthenticated, loginError, loginLoading, login } = useSession()
const loginUser = ref('')
const loginPass = ref('')
const showPass = ref(false)

async function onSubmit(): Promise<void> {
  const ok = await login(loginUser.value, loginPass.value)
  if (ok) loginPass.value = ''
}

function clearErr(): void {
  if (loginError.value) loginError.value = ''
}
</script>

<template>
  <div v-if="!isAuthenticated" class="login-shell">
    <div class="login-card">
      <div class="login-brand">
        <div class="brand-mark" aria-hidden="true">P</div>
        <div>
          <h2 class="login-title">PatMail Observability</h2>
          <p class="login-sub">企业自动化管理驾驶舱与专业可观测平台</p>
        </div>
      </div>
      <p class="text-secondary" style="margin: 0; font-size: 13px;">
        请使用管理员签发的账号登录（服务端 RBAC 会话认证）。
      </p>
      <form class="login-form" @submit.prevent="onSubmit">
        <label class="field-label">
          <span>用户名</span>
          <input
            v-model="loginUser"
            class="field-input"
            placeholder="输入管理员用户名"
            autocomplete="username"
            required
            @input="clearErr"
          />
        </label>
        <label class="field-label">
          <span>密码</span>
          <div style="display: flex; gap: 6px; align-items: center;">
            <input
              v-model="loginPass"
              class="field-input"
              style="flex: 1; min-width: 0;"
              :type="showPass ? 'text' : 'password'"
              placeholder="输入登录密码"
              autocomplete="current-password"
              required
              @input="clearErr"
            />
            <button type="button" class="btn sm ghost" :aria-label="showPass ? '隐藏密码' : '显示密码'" @click="showPass = !showPass">
              {{ showPass ? '隐藏' : '显示' }}
            </button>
          </div>
        </label>
        <div v-if="loginError" class="alert-banner err">{{ loginError }}</div>
        <button class="btn primary login-submit" type="submit" :disabled="loginLoading">
          {{ loginLoading ? '登录中…' : '登录控制台' }}
        </button>
      </form>
    </div>
  </div>

  <AppShell v-else />
</template>
