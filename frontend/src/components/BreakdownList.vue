<script setup lang="ts">
import { computed } from 'vue'
import type { GroupStat } from '../lib/insights'

const props = defineProps<{ items: GroupStat[] }>()

const maxAbs = computed(() => Math.max(1, ...props.items.map((item) => Math.abs(item.total_return))))

function money(value: number) {
  const n = Number(value || 0)
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}`
}
function width(item: GroupStat) {
  if (!item.trades) return 0
  return Math.max(4, (Math.abs(item.total_return) / maxAbs.value) * 100)
}
</script>

<template>
  <div class="breakdown-list">
    <div v-for="item in items" :key="item.key" class="breakdown-row" :class="{ empty: !item.trades }">
      <div class="breakdown-top">
        <strong>{{ item.label }}</strong>
        <span v-if="item.trades">{{ item.trades }} 笔 · 胜率 {{ item.winRate.toFixed(0) }}%</span>
        <span v-else>暂无交易</span>
        <b v-if="item.trades" :class="item.total_return >= 0 ? 'positive' : 'negative'">{{
          money(item.total_return)
        }}</b>
        <b v-else class="muted-value">—</b>
      </div>
      <div v-if="item.trades" class="breakdown-bar">
        <i :class="item.total_return >= 0 ? 'profit' : 'loss'" :style="{ width: `${width(item)}%` }"></i>
      </div>
    </div>
  </div>
</template>
