<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'

interface SharedImage {
  id: number
  name: string
  caption: string
  category: string
  tags: string
  resource_url?: string | null
  size: number
  created_at: string
  url: string
}
interface SharePayload {
  title: string
  target_type: 'image' | 'folder'
  expires_at?: string | null
  has_password: boolean
  locked: boolean
  content?: any
  error?: string
}

const route = useRoute(),
  token = String(route.params.token || ''),
  loading = ref(true),
  unlocking = ref(false),
  password = ref(''),
  payload = ref<SharePayload | null>(null),
  error = ref('')
const images = computed<SharedImage[]>(() =>
  payload.value?.target_type === 'image'
    ? [payload.value.content?.image].filter(Boolean)
    : payload.value?.content?.images || []
)
function size(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1048576).toFixed(1)} MB`
}
function expiry(value?: string | null) {
  return value ? `有效至 ${new Date(`${value.replace(' ', 'T')}Z`).toLocaleString()}` : '永久有效'
}
async function load() {
  loading.value = true
  error.value = ''
  try {
    const response = await fetch(`/api/public/shares/${token}`, { credentials: 'same-origin' })
    const data = (await response.json()) as SharePayload
    if (response.status === 401) {
      payload.value = data
      return
    }
    if (!response.ok) throw new Error(data.error || '分享加载失败')
    payload.value = data
    document.title = `${data.title} · 分享`
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '分享加载失败'
  } finally {
    loading.value = false
  }
}
async function unlock() {
  if (!password.value) return
  unlocking.value = true
  error.value = ''
  try {
    const response = await fetch(`/api/public/shares/${token}/unlock`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: password.value })
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || '密码验证失败')
    password.value = ''
    await load()
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '密码验证失败'
  } finally {
    unlocking.value = false
  }
}
onMounted(load)
</script>

<template>
  <main class="public-share-page">
    <header class="public-share-brand"><span>◫</span><strong>交易日志分享</strong></header>
    <n-spin :show="loading">
      <section v-if="error" class="share-state-card">
        <div class="share-state-icon">!</div>
        <h1>无法访问</h1>
        <p>{{ error }}</p>
      </section>
      <section v-else-if="payload?.locked" class="share-state-card">
        <div class="share-state-icon">🔒</div>
        <h1>{{ payload.title }}</h1>
        <p>此分享受密码保护 · {{ expiry(payload.expires_at) }}</p>
        <n-input
          v-model:value="password"
          type="password"
          show-password-on="click"
          placeholder="输入分享密码"
          @keyup.enter="unlock"
        />
        <n-button type="primary" block :loading="unlocking" @click="unlock">验证并查看</n-button>
      </section>
      <template v-else-if="payload?.content">
        <header class="shared-content-head">
          <div>
            <span>{{ payload.target_type === 'folder' ? '图片文件夹' : '图片' }}</span>
            <h1>{{ payload.title }}</h1>
            <p>{{ expiry(payload.expires_at) }} · 只读分享</p>
          </div>
        </header>
        <section class="shared-gallery">
          <div v-if="payload.target_type === 'folder'" class="shared-folder-summary">
            <span class="folder-symbol">▰</span>
            <div>
              <strong>{{ payload.content.folder.name }}</strong><small>{{ images.length }} 张图片</small>
            </div>
          </div>
          <div v-if="images.length" class="shared-image-grid">
            <article v-for="image in images" :key="image.id">
              <a :href="image.url" target="_blank"><img :src="image.url" loading="lazy" /></a>
              <div>
                <strong>{{ image.name }}</strong><small
                  >{{ size(image.size) }} · {{ image.created_at?.slice(0, 10) }}</small
                >
                <p v-if="image.caption">{{ image.caption }}</p>
                <small v-if="image.tags"># {{ image.tags }}</small
                ><a v-if="image.resource_url" :href="image.resource_url" target="_blank" rel="noopener">关联资料 ↗</a>
              </div>
            </article>
          </div>
          <div v-else class="share-state-card compact">
            <h2>文件夹为空</h2>
            <p>分享者还没有放入图片。</p>
          </div>
        </section>
      </template>
    </n-spin>
  </main>
</template>
