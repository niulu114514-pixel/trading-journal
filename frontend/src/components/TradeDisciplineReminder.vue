<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { api } from '../services/api'

interface ReminderPayload {
  enabled: boolean
  source_date: string | null
  rules: string[]
  commitments: string[]
}

const loading = ref(true)
const data = ref<ReminderPayload | null>(null)
const collapsed = ref(false)

const visible = computed(() => {
  if (!data.value || !data.value.enabled) return false
  return data.value.rules.length > 0 || data.value.commitments.length > 0
})

onMounted(async () => {
  try {
    data.value = await api.get<ReminderPayload>('/discipline/reminder')
  } catch {
    data.value = null
  } finally {
    loading.value = false
  }
})
</script>

<template>
  <div v-if="!loading && visible && data" class="trade-discipline-reminder" role="note" aria-label="今日纪律红线提醒">
    <div class="reminder-head">
      <div class="reminder-title">
        <span class="reminder-dot" aria-hidden="true"></span>
        <strong>今日纪律红线</strong>
        <small v-if="data.source_date"
          >来自 {{ data.source_date }} 复盘{{ data.commitments.length ? '与置顶承诺' : '' }}</small
        >
      </div>
      <button type="button" class="reminder-toggle" :aria-expanded="!collapsed" @click="collapsed = !collapsed">
        {{ collapsed ? '展开' : '收起' }}
      </button>
    </div>
    <ul v-show="!collapsed" class="reminder-list">
      <li v-for="(item, index) in data.rules" :key="'r' + index" class="reminder-rule-item">{{ item }}</li>
      <li v-for="(item, index) in data.commitments" :key="'c' + index" class="reminder-commit-item">
        <span class="commit-badge">承诺</span>{{ item }}
      </li>
    </ul>
    <p v-if="!collapsed" class="reminder-foot">开仓前默读一遍 · 仅作自检提醒，不影响保存交易</p>
  </div>
</template>

<style scoped>
.trade-discipline-reminder {
  margin-bottom: 14px;
  padding: 11px 14px;
  border-radius: 12px;
  border: 1px solid rgba(217, 119, 6, 0.28);
  background: rgba(245, 158, 11, 0.07);
}
.reminder-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.reminder-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  color: var(--text);
}
.reminder-title strong {
  font-size: 13.5px;
}
.reminder-title small {
  color: var(--muted);
  font-size: 11.5px;
}
.reminder-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #d97706;
  box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.16);
}
.reminder-toggle {
  border: none;
  background: transparent;
  color: var(--accent);
  font-size: 12px;
  cursor: pointer;
  padding: 2px 6px;
}
.reminder-list {
  margin: 8px 0 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.reminder-list li {
  color: var(--text);
  font-size: 13px;
  line-height: 1.55;
}
.reminder-commit-item {
  list-style: none;
  margin-left: -18px;
  display: flex;
  align-items: baseline;
  gap: 6px;
}
.commit-badge {
  display: inline-block;
  padding: 0 6px;
  border-radius: 5px;
  font-size: 11px;
  background: rgba(217, 119, 6, 0.15);
  color: #b45309;
  font-weight: 600;
}
.reminder-foot {
  margin: 8px 0 0;
  color: var(--muted);
  font-size: 11px;
}
</style>
