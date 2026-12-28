<template>
  <div v-if="jobs.visibleTasks.length" class="task-center-root" :class="{ 'is-open': jobs.panelOpen }">
    <div v-if="jobs.panelOpen" class="task-center-backdrop" @click="jobs.closePanel()"></div>
    <section v-if="jobs.panelOpen" class="task-center-panel" role="region" aria-label="后台任务中心" @click.stop>
      <header class="task-center-head">
        <div>
          <strong>后台任务中心</strong>
          <small>刷新网页任务继续执行，重新打开自动恢复进度</small>
        </div>
        <div class="task-center-head-actions">
          <button type="button" class="task-link-btn sched-open-btn" @click="openSchedulerPage">定时</button>
          <button type="button" class="task-link-btn" @click="jobs.clearFinished()">清空已完成</button>
          <button type="button" class="task-close-btn" aria-label="关闭任务中心" @click="jobs.closePanel()">×</button>
        </div>
      </header>

      <div v-if="jobs.hasBrowserTransfers" class="task-transfer-warning">
        有文件正在从本设备上传，上传完成前请勿刷新或关闭网页（切换到其他菜单不影响上传）。
      </div>

      <div class="task-center-list">
        <article
          v-for="item in jobs.visibleTasks"
          :key="item.key"
          class="task-center-item"
          :class="`is-${item.status}`"
        >
          <div class="task-item-top">
            <span
              class="task-status-dot"
              :class="{ spin: item.status === 'running' || item.status === 'queued' }"
            ></span>
            <strong class="task-item-label">{{ item.label }}</strong>
            <span class="task-status-pill">{{ statusText(item.status) }}</span>
            <button
              v-if="!isActive(item)"
              type="button"
              class="task-dismiss-btn"
              aria-label="忽略该任务记录"
              title="从列表忽略（不影响已完成的结果）"
              @click="jobs.dismiss(item.key)"
            >
              ×
            </button>
          </div>
          <div class="task-bar" :class="{ indeterminate: isActive(item) && item.percent === null }">
            <i :style="{ width: `${item.percent !== null ? item.percent : isActive(item) ? 35 : 100}%` }"></i>
          </div>
          <p class="task-item-stage">{{ item.stage }}</p>
          <p v-if="item.localTransfer" class="task-item-local-warn">本地文件上传中 · 刷新网页会中断这一阶段</p>
          <p v-if="item.error" class="task-item-error">{{ item.error }}</p>
          <div
            v-if="item.downloadUrl || item.kind === 'discipline_review' || item.kind === 'discipline_single_analysis'"
            class="task-item-actions"
          >
            <a
              v-if="item.downloadUrl"
              class="task-download-btn"
              :href="item.downloadUrl"
              :download="item.downloadFilename || true"
              >下载备份包</a
            >
            <button
              v-if="
                (item.kind === 'discipline_review' || item.kind === 'discipline_single_analysis') &&
                item.status === 'completed'
              "
              type="button"
              class="task-view-link"
              @click="goDiscipline"
            >
              前往纪律页查看 ›
            </button>
          </div>
        </article>
      </div>
    </section>

    <button
      type="button"
      class="task-center-fab"
      :class="{ 'has-active': jobs.activeCount > 0 }"
      :aria-expanded="jobs.panelOpen"
      aria-label="后台任务中心"
      @click="togglePanel"
    >
      <span class="fab-indicator" :class="{ spin: jobs.activeCount > 0 }">{{
        jobs.activeCount > 0 ? '◌' : hasFailed ? '!' : '✓'
      }}</span>
      <span>{{ jobs.activeCount > 0 ? `后台任务 ${jobs.activeCount}` : hasFailed ? '任务提醒' : '后台任务' }}</span>
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useMessage } from 'naive-ui'
import { useJobsStore, type TaskItem, type TaskStatus } from '../stores/jobs'

const jobs = useJobsStore()
const message = useMessage()
const router = useRouter()

const hasFailed = computed(() => jobs.visibleTasks.some((item) => item.status === 'failed'))

function isActive(item: TaskItem) {
  return item.status === 'queued' || item.status === 'running'
}
function statusText(status: TaskStatus) {
  if (status === 'queued') return '排队中'
  if (status === 'running') return '进行中'
  if (status === 'completed') return '已完成'
  return '失败'
}

function togglePanel() {
  if (jobs.panelOpen) jobs.closePanel()
  else jobs.openPanel()
}

function openSchedulerPage() {
  jobs.closePanel()
  router.push('/settings/scheduler')
}

function goDiscipline() {
  jobs.closePanel()
  void router.push('/discipline')
}

function onBeforeUnload(event: BeforeUnloadEvent) {
  if (jobs.hasBrowserTransfers) {
    event.preventDefault()
    event.returnValue = ''
  }
}

function onAuthExpired() {
  jobs.stop()
}

watch(
  () => jobs.toastVersion,
  () => {
    for (const item of jobs.consumeToasts()) {
      const options = item.duration ? { duration: item.duration } : undefined
      message[item.type](item.text, options)
    }
  }
)

onMounted(() => {
  jobs.start()
  window.addEventListener('beforeunload', onBeforeUnload)
  window.addEventListener('auth:expired', onAuthExpired)
})

onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', onBeforeUnload)
  window.removeEventListener('auth:expired', onAuthExpired)
  jobs.closePanel()
})
</script>

<style scoped>
.task-center-root {
  position: relative;
}
.task-center-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2900;
  background: transparent;
}
.task-center-fab {
  position: fixed;
  right: 22px;
  bottom: 22px;
  z-index: 2850;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 38px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid var(--line-strong, rgba(100, 116, 139, 0.3));
  background: var(--panel, #ffffff);
  color: var(--text-strong, #1e293b);
  box-shadow: 0 6px 22px rgba(15, 23, 42, 0.12);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition:
    transform 0.15s,
    box-shadow 0.15s,
    border-color 0.15s;
}
.task-center-fab:hover {
  transform: translateY(-1px);
  box-shadow: 0 8px 26px rgba(15, 23, 42, 0.18);
}
.task-center-fab.has-active {
  background: var(--accent, #2f5d8a);
  border-color: transparent;
  color: #fff;
}
.fab-indicator {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  font-size: 15px;
  font-weight: 700;
}
.fab-indicator.spin {
  display: inline-block;
  animation: task-spin 1.1s linear infinite;
}
@keyframes task-spin {
  to {
    transform: rotate(360deg);
  }
}

.task-center-panel {
  position: fixed;
  right: 22px;
  bottom: 70px;
  z-index: 2950;
  width: min(390px, calc(100vw - 24px));
  max-height: min(64vh, 560px);
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border: 1px solid var(--line, #dfe6e1);
  background: var(--panel, #ffffff);
  box-shadow: 0 18px 48px rgba(15, 23, 42, 0.2);
  overflow: hidden;
}
.task-center-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--line, #e9efea);
  flex: none;
}
.task-center-head strong {
  display: block;
  font-size: 14px;
  color: var(--text-strong, #18231e);
}
.task-center-head small {
  display: block;
  margin-top: 2px;
  font-size: 11px;
  color: var(--muted, #6c7c74);
}
.task-center-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.task-link-btn {
  border: 0;
  background: transparent;
  color: var(--accent, #2f5d8a);
  font-size: 12px;
  cursor: pointer;
  padding: 4px 6px;
}
.task-close-btn {
  border: 0;
  background: transparent;
  color: var(--muted, #6c7c74);
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
  padding: 2px 4px;
}
.task-transfer-warning {
  margin: 10px 12px 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(217, 119, 6, 0.1);
  color: #b45309;
  font-size: 11.5px;
  line-height: 1.5;
}
.task-center-list {
  overflow-y: auto;
  padding: 10px 12px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.task-center-item {
  padding: 10px 11px;
  border-radius: 10px;
  border: 1px solid var(--line, #e5eae6);
  background: var(--panel-2, #f8faf8);
}
.task-item-top {
  display: flex;
  align-items: center;
  gap: 7px;
}
.task-status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #10b981;
  flex: none;
}
.task-center-item.is-running .task-status-dot,
.task-center-item.is-queued .task-status-dot {
  background: var(--accent, #2f5d8a);
}
.task-center-item.is-failed .task-status-dot {
  background: #ef4444;
}
.task-item-label {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  color: var(--text-strong, #18231e);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.task-status-pill {
  flex: none;
  font-size: 11px;
  color: var(--muted, #6c7c74);
}
.task-center-item.is-failed .task-status-pill {
  color: #dc2626;
}
.task-center-item.is-running .task-status-pill {
  color: var(--accent, #2f5d8a);
}
.task-dismiss-btn {
  border: 0;
  background: transparent;
  color: var(--muted, #8b9a92);
  font-size: 15px;
  cursor: pointer;
  padding: 0 2px;
  line-height: 1;
}
.task-bar {
  margin-top: 8px;
  height: 4px;
  border-radius: 99px;
  background: rgba(148, 163, 184, 0.2);
  overflow: hidden;
}
.task-bar i {
  display: block;
  height: 100%;
  background: var(--accent, #2f5d8a);
  border-radius: 99px;
  transition: width 0.3s ease;
}
.task-center-item.is-completed .task-bar i {
  background: #10b981;
}
.task-center-item.is-failed .task-bar i {
  background: #ef4444;
}
.task-bar.indeterminate i {
  animation: task-bar-slide 1.2s ease-in-out infinite;
}
@keyframes task-bar-slide {
  0% {
    margin-left: -35%;
  }
  100% {
    margin-left: 100%;
  }
}
.task-item-stage {
  margin: 6px 0 0;
  font-size: 11.5px;
  color: var(--muted, #6c7c74);
  line-height: 1.45;
  word-break: break-word;
}
.task-item-local-warn {
  margin: 4px 0 0;
  font-size: 11px;
  color: #d97706;
}
.task-item-error {
  margin: 5px 0 0;
  font-size: 11.5px;
  color: #dc2626;
  line-height: 1.45;
  word-break: break-word;
}
.task-item-actions {
  margin-top: 8px;
  display: flex;
  align-items: center;
  gap: 12px;
}
.task-download-btn {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  border-radius: 6px;
  background: var(--accent, #2f5d8a);
  color: #fff;
  font-size: 11.5px;
  text-decoration: none;
}
.task-view-link {
  border: 0;
  background: transparent;
  color: var(--accent, #2f5d8a);
  font-size: 11.5px;
  cursor: pointer;
  padding: 2px 0;
}

@media (max-width: 767px) {
  .task-center-fab {
    right: 14px;
    bottom: 78px;
    height: 36px;
    padding: 0 12px;
  }
  .task-center-panel {
    right: 12px;
    bottom: 122px;
    max-height: 58vh;
  }
}
</style>
