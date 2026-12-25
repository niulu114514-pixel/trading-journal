<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { useDialog, useMessage } from 'naive-ui'
import { api } from '../services/api'

interface DashboardShare {
  id: number
  url: string
  title: string
  expires_at: string | null
  access_count: number
  last_accessed_at: string | null
  revoked_at: string | null
  created_at: string
  status: 'active' | 'expired' | 'revoked'
}

const props = defineProps<{ show: boolean }>()
const emit = defineEmits<{ (event: 'update:show', value: boolean): void }>()
const message = useMessage()
const dialog = useDialog()
const loading = ref(false)
const creating = ref(false)
const links = ref<DashboardShare[]>([])
const form = reactive({ title: '交易数据看板', duration: '7d' as '7d' | '30d' | 'custom' | 'permanent', customDays: 7 })
const durationOptions = [
  { label: '7 天', value: '7d' },
  { label: '30 天', value: '30d' },
  { label: '自定义天数', value: 'custom' },
  { label: '永不过期', value: 'permanent' }
]
const visible = computed({ get: () => props.show, set: (value) => emit('update:show', value) })

function expiresInDays(): number {
  if (form.duration === '7d') return 7
  if (form.duration === '30d') return 30
  if (form.duration === 'permanent') return 0
  return Math.floor(Number(form.customDays) || 0)
}
function statusLabel(link: DashboardShare) {
  return link.status === 'active' ? '有效' : link.status === 'expired' ? '已过期' : '已停用'
}
function statusType(link: DashboardShare) {
  return link.status === 'active' ? 'success' : 'default'
}
function expiryLabel(value?: string | null) {
  return value ? `有效至 ${new Date(`${value.replace(' ', 'T')}Z`).toLocaleString()}` : '永久有效'
}
async function load() {
  loading.value = true
  try {
    links.value = await api.get<DashboardShare[]>('/dashboard-shares')
  } catch (error) {
    message.error(error instanceof Error ? error.message : '分享列表加载失败')
  } finally {
    loading.value = false
  }
}
async function copy(url: string) {
  try {
    await navigator.clipboard.writeText(url)
    message.success('分享链接已复制')
  } catch {
    message.warning(`复制失败，请手动复制：${url}`)
  }
}
async function create() {
  const days = expiresInDays()
  if (form.duration === 'custom' && (days < 1 || days > 3650))
    return message.error('自定义有效期需为 1–3650 天；长期有效请选择「永不过期」')
  creating.value = true
  try {
    const result = await api.post<{ url: string }>('/dashboard-shares', {
      title: form.title.trim() || '交易数据看板',
      expires_in_days: days
    })
    await copy(result.url)
    form.title = '交易数据看板'
    await load()
  } catch (error) {
    message.error(error instanceof Error ? error.message : '创建分享链接失败')
  } finally {
    creating.value = false
  }
}
function revoke(link: DashboardShare) {
  dialog.warning({
    title: '停用看板分享',
    content: '停用后，已发送的链接会立即失效，记录仍保留在历史分享中。',
    positiveText: '确认停用',
    negativeText: '保留',
    async onPositiveClick() {
      await api.post(`/dashboard-shares/${link.id}/revoke`, {})
      message.success('分享已停用')
      await load()
    }
  })
}
function removeLink(link: DashboardShare) {
  dialog.error({
    title: '永久删除分享链接',
    content: `确定删除“${link.title}”的分享记录吗？删除后无法恢复。`,
    positiveText: '永久删除',
    negativeText: '保留',
    async onPositiveClick() {
      await api.del(`/dashboard-shares/${link.id}`)
      message.success('分享链接已永久删除')
      await load()
    }
  })
}

watch(
  () => props.show,
  (show) => {
    if (!show) return
    form.title = '交易数据看板'
    form.duration = '7d'
    form.customDays = 7
    void load()
  }
)
</script>

<template>
  <n-modal v-model:show="visible" preset="card" title="分享数据看板" class="share-dialog dashboard-share-dialog">
    <n-alert type="info" :bordered="false"
      >任何拿到链接的人无需登录即可查看看板、交易记录与复盘日志；可设有效天数或选择永不过期。停用会让链接立即失效。</n-alert
    >
    <n-form label-placement="top" class="share-create-form">
      <n-form-item label="分享标题">
        <n-input v-model:value="form.title" maxlength="80" placeholder="交易数据看板" />
      </n-form-item>
      <n-grid responsive="screen" cols="1 s:2" :x-gap="12">
        <n-form-item-gi label="有效期">
          <n-select v-model:value="form.duration" :options="durationOptions" />
        </n-form-item-gi>
        <n-form-item-gi v-if="form.duration === 'custom'" label="自定义天数（1–3650）">
          <n-input-number v-model:value="form.customDays" :min="1" :max="3650" :precision="0" style="width: 100%" />
        </n-form-item-gi>
      </n-grid>
      <n-button type="primary" block :loading="creating" @click="create">创建并复制链接</n-button>
    </n-form>
    <n-divider>历史分享</n-divider>
    <n-spin :show="loading">
      <div v-if="links.length" class="share-link-list">
        <article v-for="link in links" :key="link.id" :class="link.status">
          <div>
            <strong>{{ link.title }}</strong><small
              >{{ expiryLabel(link.expires_at) }} · 已访问 {{ link.access_count }} 次</small
            >
          </div>
          <n-tag size="small" :type="statusType(link)">{{ statusLabel(link) }}</n-tag>
          <n-button size="tiny" :disabled="link.status !== 'active'" @click="copy(link.url)">复制</n-button>
          <n-button size="tiny" ghost :disabled="link.status !== 'active'" @click="revoke(link)">停用</n-button>
          <n-button size="tiny" type="error" ghost @click="removeLink(link)">删除</n-button>
        </article>
      </div>
      <div v-else class="empty-box compact">
        <strong>暂无看板分享</strong>
        <p>创建后链接会自动复制。</p>
      </div>
    </n-spin>
  </n-modal>
</template>
