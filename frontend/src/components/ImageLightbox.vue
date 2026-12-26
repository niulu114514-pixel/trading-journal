<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'

export interface LightboxImage {
  url: string
  label?: string | null
}

const props = withDefaults(
  defineProps<{
    show: boolean
    images: LightboxImage[]
    startIndex?: number
  }>(),
  { startIndex: 0 }
)

const emit = defineEmits<{
  (event: 'update:show', value: boolean): void
}>()

const current = ref(0)
const touchStartX = ref<number | null>(null)
const touchStartY = ref<number | null>(null)
let savedBodyOverflow = ''

const total = computed(() => props.images.length)
const currentImage = computed(() => props.images[current.value] || null)
const counterText = computed(() => (total.value > 1 ? `${current.value + 1} / ${total.value}` : '1 / 1'))

function close() {
  emit('update:show', false)
}

function goTo(index: number) {
  if (!total.value) return
  current.value = (index + total.value) % total.value
}

function prev() {
  goTo(current.value - 1)
}

function next() {
  goTo(current.value + 1)
}

function onKeydown(event: KeyboardEvent) {
  if (!props.show) return
  // 捕获阶段拦截 Esc / 方向键，避免触发底层交易详情弹窗或日历弹窗的键盘事件。
  if (event.key === 'Escape' || event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault()
    event.stopPropagation()
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
  }
  if (event.key === 'Escape') close()
  else if (event.key === 'ArrowLeft' && total.value > 1) prev()
  else if (event.key === 'ArrowRight' && total.value > 1) next()
}

function onTouchStart(event: TouchEvent) {
  if (event.touches.length !== 1) {
    touchStartX.value = null
    return
  }
  touchStartX.value = event.touches[0].clientX
  touchStartY.value = event.touches[0].clientY
}

function onTouchEnd(event: TouchEvent) {
  if (touchStartX.value === null || touchStartY.value === null || total.value <= 1) return
  const touch = event.changedTouches[0]
  if (!touch) return
  const dx = touch.clientX - touchStartX.value
  const dy = touch.clientY - touchStartY.value
  touchStartX.value = null
  touchStartY.value = null
  if (Math.abs(dx) >= 45 && Math.abs(dx) > Math.abs(dy) * 1.2) {
    if (dx < 0) next()
    else prev()
  }
}

watch(
  () => [props.show, props.startIndex, props.images.length] as const,
  ([show]) => {
    if (show) {
      const maxIdx = Math.max(0, props.images.length - 1)
      current.value = Math.min(Math.max(0, props.startIndex), maxIdx)
      savedBodyOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
      window.addEventListener('keydown', onKeydown, true)
    } else {
      document.body.style.overflow = savedBodyOverflow
      window.removeEventListener('keydown', onKeydown, true)
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  document.body.style.overflow = savedBodyOverflow
  window.removeEventListener('keydown', onKeydown, true)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="ilb-fade">
      <div
        v-if="show && currentImage"
        class="image-lightbox"
        role="dialog"
        aria-modal="true"
        aria-label="K线大图预览"
        @click.self="close"
      >
        <header class="ilb-header" @click.self="close">
          <span class="ilb-title">{{ currentImage.label || '当日 K 线' }}</span>
          <span class="ilb-counter">{{ counterText }}</span>
          <button type="button" class="ilb-close" aria-label="关闭图片预览" @click="close">
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
              <path
                d="M6 6l12 12M18 6L6 18"
                stroke="currentColor"
                stroke-width="2.2"
                stroke-linecap="round"
                fill="none"
              />
            </svg>
          </button>
        </header>

        <div class="ilb-stage" @click.self="close" @touchstart.passive="onTouchStart" @touchend.passive="onTouchEnd">
          <img
            :key="currentImage.url"
            class="ilb-img"
            :src="currentImage.url"
            :alt="currentImage.label || 'K线大图'"
            draggable="false"
            @click.stop
          />
          <template v-if="total > 1">
            <button type="button" class="ilb-nav ilb-prev" aria-label="上一张" @click.stop="prev">
              <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
                <path
                  d="M15 5l-7 7 7 7"
                  stroke="currentColor"
                  stroke-width="2.4"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  fill="none"
                />
              </svg>
            </button>
            <button type="button" class="ilb-nav ilb-next" aria-label="下一张" @click.stop="next">
              <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
                <path
                  d="M9 5l7 7-7 7"
                  stroke="currentColor"
                  stroke-width="2.4"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  fill="none"
                />
              </svg>
            </button>
          </template>
        </div>

        <footer class="ilb-footer" @click.self="close">
          <div v-if="total > 1" class="ilb-dots">
            <button
              v-for="(_, index) in images"
              :key="index"
              type="button"
              class="ilb-dot"
              :class="{ active: index === current }"
              :aria-label="`查看第 ${index + 1} 张`"
              @click="goTo(index)"
            ></button>
          </div>
          <p>{{ total > 1 ? '左右滑动切换 · 点击空白处关闭' : '点击空白处或右上角关闭' }}</p>
        </footer>
      </div>
    </Transition>
  </Teleport>
</template>
