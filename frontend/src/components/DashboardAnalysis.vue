<script setup lang="ts">
import { computed, ref } from 'vue'
import BreakdownList from './BreakdownList.vue'
import { computeTradeInsights, TAG_FIELDS, type InsightTrade } from '../lib/insights'

const props = defineProps<{ trades: InsightTrade[] }>()

const insights = computed(() => computeTradeInsights(props.trades))
const activeTag = ref<string>('timeframe')
const tagItems = computed(() => (insights.value.tags[activeTag.value] || []).slice(0, 8))
const hasOutcome = computed(() =>
  props.trades.some((trade) => trade.return_amount !== null && trade.return_amount !== undefined)
)

const distStats = computed(() => {
  let wins = 0
  let losses = 0
  let grossWin = 0
  let grossLoss = 0
  for (const trade of props.trades) {
    const amount = Number(trade.return_amount)
    if (!Number.isFinite(amount) || trade.return_amount === null || trade.return_amount === undefined) continue
    if (amount > 0) {
      wins += 1
      grossWin += amount
    } else if (amount < 0) {
      losses += 1
      grossLoss += Math.abs(amount)
    }
  }
  return {
    wins,
    losses,
    avgWin: wins ? grossWin / wins : 0,
    avgLoss: losses ? grossLoss / losses : 0,
    payoff: losses && grossLoss > 0 ? grossWin / grossLoss : null
  }
})
const maxHist = computed(() => Math.max(1, ...insights.value.histogram.map((bin) => bin.count)))
const maxMonthly = computed(() => Math.max(1, ...insights.value.monthly.map((item) => Math.abs(item.total_return))))

function money(value: number) {
  const n = Number(value || 0)
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}`
}
function signed(value: number) {
  const n = Number(value || 0)
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}`
}
function monthHeight(value: number) {
  return Math.max(3, (Math.abs(value) / maxMonthly.value) * 100)
}
function compact(value: number) {
  const n = Number(value || 0)
  if (Math.abs(n) >= 10000) return `${n > 0 ? '+' : ''}${(n / 1000).toFixed(0)}k`
  if (Math.abs(n) >= 1000) return `${n > 0 ? '+' : ''}${(n / 1000).toFixed(1)}k`
  return `${n > 0 ? '+' : ''}${n.toFixed(0)}`
}
function streakText() {
  const streak = insights.value.streaks
  if (!streak.currentType || !streak.currentCount) return '暂无连续'
  return `${streak.currentType === 'win' ? '连胜' : '连亏'} ${streak.currentCount} 笔`
}
</script>

<template>
  <div v-if="hasOutcome" class="analysis-wrap">
    <div class="analysis-grid">
      <section class="panel analysis-card">
        <header class="panel-head">
          <div>
            <h3>交易方向</h3>
            <span class="subtle">做多与做空的表现对比</span>
          </div>
        </header>
        <div class="panel-body">
          <BreakdownList :items="insights.directions" />
        </div>
      </section>

      <section class="panel analysis-card">
        <header class="panel-head">
          <div>
            <h3>连续战绩</h3>
            <span class="subtle">按已出结果的交易顺序</span>
          </div>
        </header>
        <div class="panel-body streak-grid">
          <div>
            <span>最大连胜</span><strong class="positive">{{ insights.streaks.maxWin || '—' }}</strong>
          </div>
          <div>
            <span>最大连亏</span><strong class="negative">{{ insights.streaks.maxLoss || '—' }}</strong>
          </div>
          <div>
            <span>当前状态</span
            ><strong
              :class="
                insights.streaks.currentType === 'loss'
                  ? 'negative'
                  : insights.streaks.currentType === 'win'
                    ? 'positive'
                    : ''
              "
              >{{ streakText() }}</strong
            >
          </div>
        </div>
      </section>

      <section class="panel analysis-card span-2 time-panel">
        <header class="panel-head">
          <div>
            <h3>时间规律</h3>
            <span class="subtle">按开仓时间（北京时间）统计</span>
          </div>
        </header>
        <div class="panel-body time-columns">
          <div>
            <h4>星期几</h4>
            <BreakdownList :items="insights.weekdays" />
          </div>
          <div>
            <h4>交易时段</h4>
            <BreakdownList :items="insights.sessions" />
          </div>
        </div>
      </section>

      <section class="panel analysis-card">
        <header class="panel-head">
          <div>
            <h3>盈亏分布</h3>
            <span class="subtle">每笔盈亏各区间有多少笔</span>
          </div>
        </header>
        <div class="panel-body">
          <div class="histogram" role="img" aria-label="单笔盈亏分布柱状图">
            <div
              v-for="(bin, index) in insights.histogram"
              :key="index"
              class="histogram-col"
              :class="bin.tone"
              :title="`${bin.label}：${bin.count} 笔`"
            >
              <div class="histogram-track">
                <i :style="{ height: `${(bin.count / maxHist) * 100}%` }"></i>
              </div>
              <span>{{ bin.count || '' }}</span>
              <small>{{ bin.label }}</small>
            </div>
          </div>
          <p class="analysis-note">横轴为单笔盈亏从亏到盈的区间，柱高表示落在该区间的交易笔数。</p>
          <div class="dist-stats">
            <div>
              <span>平均盈利</span><b class="positive">{{ money(distStats.avgWin) }}</b>
            </div>
            <div>
              <span>平均亏损</span><b class="negative">{{ money(-distStats.avgLoss) }}</b>
            </div>
            <div>
              <span>平均盈亏比</span><b>{{ distStats.payoff === null ? '∞' : distStats.payoff.toFixed(2) }}</b>
            </div>
          </div>
        </div>
      </section>

      <section class="panel analysis-card">
        <header class="panel-head">
          <div>
            <h3>月度趋势</h3>
            <span class="subtle">最近 12 个有交易的月份</span>
          </div>
        </header>
        <div class="panel-body">
          <div class="monthly-bars" role="img" aria-label="月度盈亏柱状图">
            <div
              v-for="item in insights.monthly"
              :key="item.key"
              class="monthly-col"
              :class="item.total_return >= 0 ? 'profit' : 'loss'"
              :title="`${item.fullLabel} · ${item.trades} 笔 · ${signed(item.total_return)}`"
            >
              <div class="monthly-track">
                <i :style="{ height: `${monthHeight(item.total_return)}%` }"></i>
              </div>
              <span :class="item.total_return >= 0 ? 'positive' : 'negative'">{{ compact(item.total_return) }}</span>
              <small>{{ item.label }}</small>
            </div>
          </div>
        </div>
      </section>

      <section class="panel analysis-card span-2">
        <header class="panel-head tags-head">
          <div>
            <h3>标签表现</h3>
            <span class="subtle">按交易标签拆分的盈亏与胜率（前 8 项）</span>
          </div>
          <div class="tag-tabs" role="tablist" aria-label="标签维度">
            <button
              v-for="field in TAG_FIELDS"
              :key="field.key"
              type="button"
              role="tab"
              :aria-selected="activeTag === field.key"
              :class="{ active: activeTag === field.key }"
              @click="activeTag = field.key"
            >
              {{ field.label }}
            </button>
          </div>
        </header>
        <div class="panel-body">
          <BreakdownList v-if="tagItems.length" :items="tagItems" />
          <div v-else class="empty-box compact"><strong>该维度暂无标签数据</strong></div>
        </div>
      </section>
    </div>
  </div>
</template>
