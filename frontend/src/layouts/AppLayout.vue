<script setup lang="ts">
import { computed, h, onMounted, onUnmounted, ref } from 'vue'
import { NButton, NIcon, NMenu, useDialog } from 'naive-ui'
import { RouterView, useRoute, useRouter } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { useTheme } from '../stores/theme'

const router = useRouter()
const route = useRoute()
const auth = useAuthStore()
const theme = useTheme()
const dialog = useDialog()
const collapsed = ref(window.innerWidth < 900)

const glyph = (value: string) => () => h(NIcon, null, { default: () => h('span', { class: 'menu-glyph' }, value) })
// 导航只定义一次：桌面侧栏用完整名称，手机底部标签栏用短名称。
const navItems = [
  { key: '/dashboard', label: '数据看板', short: '看板', icon: '▦' },
  { key: '/journal', label: '交易日志', short: '日志', icon: '◆' },
  { key: '/images', label: '图片图床', short: '图床', icon: '▧' },
  { key: '/settings', label: '设置', short: '设置', icon: '✦' },
  { key: '/mcp', label: 'MCP 服务', short: 'MCP', icon: '▤' }
]
const menuOptions = navItems.map((item) => ({ label: item.label, key: item.key, icon: glyph(item.icon) }))
const activeKey = computed(() => '/' + route.path.split('/')[1])

function onResize() {
  if (window.innerWidth < 720) collapsed.value = true
}
onMounted(() => window.addEventListener('resize', onResize, { passive: true }))
onUnmounted(() => window.removeEventListener('resize', onResize))

function logout() {
  dialog.warning({
    title: '退出登录',
    content: '确定退出当前会话吗？',
    positiveText: '退出',
    negativeText: '取消',
    async onPositiveClick() {
      await auth.logout()
      await router.replace('/login')
    }
  })
}
</script>

<template>
  <div class="app-shell" :class="{ 'is-collapsed': collapsed }">
    <aside class="app-sidebar">
      <button class="brand" @click="collapsed = !collapsed">
        <span class="brand-mark"><i></i><i></i><i></i></span>
        <span class="brand-text">交易日志</span>
      </button>
      <n-menu
        :collapsed="collapsed"
        :collapsed-width="64"
        :collapsed-icon-size="20"
        :value="activeKey"
        :options="menuOptions"
        @update:value="(key) => router.push(String(key))"
      />
      <div class="sidebar-foot">
        <div class="session-state">
          <span></span><b>{{ auth.username || '已登录' }}</b>
        </div>
        <div class="sidebar-foot-actions">
          <n-button
            quaternary
            @click="theme.toggle()"
            :aria-label="theme.resolved.value === 'dark' ? '切换到浅色主题' : '切换到深色主题'"
            :title="theme.resolved.value === 'dark' ? '切换到浅色主题' : '切换到深色主题'"
          >
            <span class="theme-toggle-icon">{{ theme.resolved.value === 'dark' ? '☀' : '☾' }}</span>
            <span class="logout-text">{{ theme.resolved.value === 'dark' ? '浅色' : '深色' }}</span>
          </n-button>
          <n-button quaternary @click="logout" title="退出登录" aria-label="退出登录"
            ><span class="logout-icon">↪</span><span class="logout-text">退出</span></n-button
          >
        </div>
      </div>
    </aside>
    <main class="app-main">
      <router-view v-slot="{ Component }">
        <transition name="page" mode="out-in"><component :is="Component" /></transition>
      </router-view>
    </main>
    <!-- 手机端主导航：固定在底部，不占用内容宽度 -->
    <nav class="mobile-tabbar" aria-label="主导航">
      <button
        v-for="item in navItems"
        :key="item.key"
        type="button"
        :class="{ active: activeKey === item.key }"
        :aria-current="activeKey === item.key ? 'page' : undefined"
        @click="router.push(item.key)"
      >
        <i>{{ item.icon }}</i><span>{{ item.short }}</span>
      </button>
      <button type="button" class="exit" aria-label="退出登录" @click="logout"><i>↪</i><span>退出</span></button>
    </nav>
  </div>
</template>
