<script setup lang="ts">
import { computed, reactive, watch } from 'vue'
import {
  DASHBOARD_EXPORT_BLOCKS,
  ALL_EXPORT_BLOCKS,
  currentMonthKey,
  defaultBlocksForKind,
  monthLabel,
  type DashboardExportBlock,
  type DashboardImageKind,
  type DashboardImageOptions
} from '../lib/dashboard-export'
import type { EquityGranularity, EquityRange } from '../lib/equity'

const props = defineProps<{
  show: boolean
  kind: DashboardImageKind | null
  range?: EquityRange
  granularity?: EquityGranularity
  month?: string
  months?: string[]
}>()
const emit = defineEmits<{
  (event: 'update:show', value: boolean): void
  (event: 'confirm', value: DashboardImageOptions): void
}>()

const rangeOptions: Array<{ label: string; value: EquityRange }> = [
  { label: '全部', value: 'all' },
  { label: '今年', value: 'ytd' },
  { label: '近 90 天', value: '90d' },
  { label: '近 30 天', value: '30d' }
]
const granularityOptions: Array<{ label: string; value: EquityGranularity }> = [
  { label: '按日', value: 'day' },
  { label: '按笔', value: 'trade' }
]
const form = reactive<DashboardImageOptions>({
  range: 'all',
  granularity: 'day',
  month: currentMonthKey(),
  blocks: []
})
const visible = computed({ get: () => props.show, set: (value: boolean) => emit('update:show', value) })
const title = computed(() =>
  props.kind === 'all' ? '下载全部看板' : props.kind === 'custom' ? '自选组合导出' : '导出看板图片'
)
const needsBlocks = computed(() => props.kind !== 'all')
const showEquityOptions = computed(() => props.kind === 'all' || form.blocks.includes('equity'))
const showCalendarOptions = computed(() => props.kind === 'all' || form.blocks.includes('calendar'))
const canSubmit = computed(() => !needsBlocks.value || form.blocks.length > 0)
const monthOptions = computed(() => {
  const keys = props.months?.length ? [...props.months] : [currentMonthKey()]
  if (form.month && !keys.includes(form.month)) keys.unshift(form.month)
  return keys.map((key) => ({ label: monthLabel(key), value: key }))
})

watch(
  () => props.show,
  (show) => {
    if (!show) return
    form.range = props.range || 'all'
    form.granularity = props.granularity || 'day'
    form.month = props.month || props.months?.[0] || currentMonthKey()
    form.blocks = props.kind === 'custom' ? [...ALL_EXPORT_BLOCKS] : defaultBlocksForKind(props.kind)
  }
)

function selectAll() {
  form.blocks = [...ALL_EXPORT_BLOCKS]
}
function clearBlocks() {
  form.blocks = []
}
function submit() {
  if (!canSubmit.value) return
  emit('confirm', {
    range: form.range,
    granularity: form.granularity,
    month: form.month,
    blocks: [...form.blocks]
  })
}
</script>

<template>
  <n-modal v-model:show="visible" preset="card" :title="title" class="dashboard-image-dialog">
    <n-form label-placement="top" class="dashboard-image-form">
      <div v-if="needsBlocks" class="image-block-field">
        <div class="image-block-head">
          <span>导出内容（可多选，合并为一张图片）</span>
          <div>
            <button type="button" @click="selectAll">全选</button>
            <button type="button" @click="clearBlocks">清空</button>
          </div>
        </div>
        <n-checkbox-group v-model:value="form.blocks">
          <div class="image-block-options">
            <n-checkbox
              v-for="block in DASHBOARD_EXPORT_BLOCKS"
              :key="block.key"
              :value="block.key"
              class="image-block-option"
            >
              {{ block.label }}
            </n-checkbox>
          </div>
        </n-checkbox-group>
        <p v-if="!form.blocks.length" class="image-block-error">请至少选择一项导出内容</p>
      </div>

      <template v-if="showEquityOptions">
        <n-grid responsive="screen" cols="1 s:2" :x-gap="12">
          <n-form-item-gi label="收益曲线时间范围">
            <n-select v-model:value="form.range" :options="rangeOptions" />
          </n-form-item-gi>
          <n-form-item-gi label="收益曲线粒度">
            <n-select v-model:value="form.granularity" :options="granularityOptions" />
          </n-form-item-gi>
        </n-grid>
      </template>
      <template v-if="showCalendarOptions">
        <n-form-item label="盈亏日历月份">
          <n-select v-model:value="form.month" filterable :options="monthOptions" />
        </n-form-item>
      </template>
      <p class="dashboard-image-hint">
        {{
          kind === 'all'
            ? '导出指标卡、收益曲线、盈亏日历与复盘洞察的高清 PNG，不含交易日志。'
            : !form.blocks.length
              ? '勾选需要导出的区块后下载高清 PNG。'
              : `已选 ${form.blocks.length} 项内容，合并为一张高清 PNG${showEquityOptions ? '；收益曲线按所选范围与粒度生成' : ''}${showCalendarOptions ? '；日历不会高亮今天' : ''}。`
        }}
      </p>
      <div class="modal-actions">
        <n-button @click="visible = false">取消</n-button>
        <n-button type="primary" :disabled="!canSubmit" @click="submit">下载 PNG</n-button>
      </div>
    </n-form>
  </n-modal>
</template>
