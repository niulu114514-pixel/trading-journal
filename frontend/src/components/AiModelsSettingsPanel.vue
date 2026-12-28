<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useMessage } from 'naive-ui'
import { api } from '../services/api'

type ProviderMode = 'cf_only' | 'custom_only' | 'custom_first' | 'cf_first'

interface CustomAiSettings {
  provider_mode: ProviderMode
  base_url: string
  models: string[]
  timeout_ms: number
}
interface ModeOption {
  value: ProviderMode
  label: string
  hint: string
}
interface SettingsPayload {
  settings: CustomAiSettings
  api_key_set: boolean
  api_key_masked: string
  cf_models: string[]
  provider_mode_options: ModeOption[]
}

const message = useMessage()
const loading = ref(false)
const saving = ref(false)
const fetchingModels = ref(false)
const testingChat = ref(false)
const clearKey = ref(false)
const apiKeySet = ref(false)
const errorText = ref('')

const cfModels = ref<string[]>([])
const modeOptions = ref<ModeOption[]>([
  { value: 'cf_only', label: '仅用 Cloudflare 内置模型', hint: '默认模式，走 Workers AI 与 Neurons 免费额度' },
  { value: 'custom_only', label: '仅用自定义模型', hint: '只调用下方 OpenAI 兼容接口，不消耗 CF Neurons' },
  { value: 'custom_first', label: '自定义优先 · CF 兜底', hint: '先按顺序尝试自定义模型，全部失败再回退 CF 内置模型' },
  { value: 'cf_first', label: 'CF 优先 · 自定义兜底', hint: '优先用 CF 内置模型，失败时再尝试自定义模型' }
])

const form = reactive({
  provider_mode: 'cf_only' as ProviderMode,
  base_url: '',
  api_key: '',
  models: [] as string[],
  timeout_seconds: 60
})

const fetchedModels = ref<string[]>([])
const fetchMeta = ref('')
const fetchWarning = ref('')
const testResult = reactive({ ok: false, text: '' })

const modelOptions = computed(() => {
  const all = [...new Set([...fetchedModels.value, ...form.models])]
  return all.map((m) => ({ label: m, value: m }))
})

const activeModeLabel = computed(
  () => modeOptions.value.find((o) => o.value === form.provider_mode)?.label || form.provider_mode
)

function applyPayload(data: SettingsPayload) {
  form.provider_mode = data.settings.provider_mode
  form.base_url = data.settings.base_url || ''
  form.models = [...(data.settings.models || [])]
  form.timeout_seconds = Math.round((data.settings.timeout_ms || 60_000) / 1000)
  form.api_key = ''
  clearKey.value = false
  apiKeySet.value = Boolean(data.api_key_set)
  cfModels.value = data.cf_models || []
  if (Array.isArray(data.provider_mode_options) && data.provider_mode_options.length) {
    modeOptions.value = data.provider_mode_options
  }
}

async function load() {
  loading.value = true
  errorText.value = ''
  try {
    const data = await api.get<SettingsPayload>('/ai-models/settings')
    applyPayload(data)
  } catch (e) {
    errorText.value = e instanceof Error ? e.message : '加载失败'
  } finally {
    loading.value = false
  }
}

async function fetchModels(forceRefresh = true) {
  if (fetchingModels.value) return
  fetchingModels.value = true
  fetchWarning.value = ''
  fetchMeta.value = ''
  testResult.text = ''
  try {
    const res = await api.post<{
      ok: boolean
      models: string[]
      count: number
      from_cache: boolean
      latency_ms: number
      endpoint: string
      warning: string | null
    }>('/ai-models/fetch-models', {
      base_url: form.base_url,
      ...(form.api_key.trim() ? { api_key: form.api_key.trim() } : {}),
      refresh: forceRefresh
    })
    fetchedModels.value = res.models || []
    fetchWarning.value = res.warning || ''
    fetchMeta.value = res.from_cache
      ? `命中缓存，共 ${res.count} 个模型（5 分钟内重复拉取走 KV 缓存）`
      : `获取到 ${res.count} 个模型 · 耗时 ${(res.latency_ms / 1000).toFixed(2)}s`
    if (res.models.length) message.success(`成功拉取 ${res.count} 个模型，可多选或继续手动输入`)
    else message.warning('接口已连通，未返回模型列表，可手动输入模型名称')
  } catch (e) {
    const msg = e instanceof Error ? e.message : '拉取模型失败'
    fetchWarning.value = msg
    message.error(msg)
  } finally {
    fetchingModels.value = false
  }
}

function moveModel(index: number, delta: number) {
  const target = index + delta
  if (target < 0 || target >= form.models.length) return
  const next = [...form.models]
  const [item] = next.splice(index, 1)
  next.splice(target, 0, item)
  form.models = next
}

function removeModel(model: string) {
  form.models = form.models.filter((m) => m !== model)
}

async function testChat() {
  if (testingChat.value) return
  testResult.text = ''
  testResult.ok = false
  const model = form.models[0]
  if (!model) {
    message.warning('请先选择或输入至少 1 个模型（默认测试列表中的第 1 个模型）')
    return
  }
  testingChat.value = true
  try {
    const res = await api.post<{ ok: boolean; model: string; reply: string; latency_ms: number }>(
      '/ai-models/test-chat',
      {
        base_url: form.base_url,
        ...(form.api_key.trim() ? { api_key: form.api_key.trim() } : {}),
        model
      }
    )
    testResult.ok = true
    testResult.text = `连接成功！模型 ${res.model} 回复「${res.reply}」，耗时 ${(res.latency_ms / 1000).toFixed(2)}s（未发送任何交易数据）`
  } catch (e) {
    testResult.ok = false
    testResult.text = e instanceof Error ? e.message : '测试对话失败'
  } finally {
    testingChat.value = false
  }
}

async function save() {
  if (saving.value) return
  saving.value = true
  errorText.value = ''
  try {
    const payload: Record<string, unknown> = {
      provider_mode: form.provider_mode,
      base_url: form.base_url.trim(),
      models: form.models,
      timeout_ms: Math.round(Number(form.timeout_seconds || 60) * 1000)
    }
    if (clearKey.value) payload.clear_api_key = true
    else if (form.api_key.trim()) payload.api_key = form.api_key.trim()
    const res = await api.put<{ settings: CustomAiSettings; api_key_set: boolean }>('/ai-models/settings', payload)
    form.api_key = ''
    clearKey.value = false
    apiKeySet.value = Boolean(res.api_key_set)
    if (res.settings)
      applyPayload({
        settings: res.settings,
        api_key_set: res.api_key_set,
        api_key_masked: '',
        cf_models: cfModels.value,
        provider_mode_options: modeOptions.value
      })
    message.success('AI 模型设置已保存，立即生效（下次日评/单笔分析自动使用）')
  } catch (e) {
    const msg = e instanceof Error ? e.message : '保存失败'
    errorText.value = msg
    message.error(msg)
  } finally {
    saving.value = false
  }
}

onMounted(load)
</script>

<template>
  <div class="ai-models-panel settings-stack">
    <section class="settings-card panel">
      <header class="settings-card-head">
        <div>
          <h3>模型来源选择</h3>
          <p>
            决定纪律日评与单笔「立即分析」使用哪里的模型；内置模型用 CF 免费 Neurons，自定义接口用你自己的 OpenAI
            兼容服务。
          </p>
        </div>
        <n-tag type="info" size="small" round :bordered="false" class="current-mode-tag"
          >当前：{{ activeModeLabel }}</n-tag
        >
      </header>
      <div class="provider-mode-grid" role="radiogroup" aria-label="模型来源模式">
        <button
          v-for="opt in modeOptions"
          :key="opt.value"
          type="button"
          class="provider-mode-btn"
          :class="{ active: form.provider_mode === opt.value }"
          role="radio"
          :aria-checked="form.provider_mode === opt.value"
          :data-mode="opt.value"
          @click="form.provider_mode = opt.value"
        >
          <strong>{{ opt.label }}</strong>
          <small>{{ opt.hint }}</small>
        </button>
      </div>
      <div class="cf-models-box">
        <span>Cloudflare 内置模型（主 / 备 / 第三）：</span>
        <code v-for="m in cfModels" :key="m">{{ m.split('/').pop() }}</code>
      </div>
    </section>

    <section class="settings-card panel">
      <header class="settings-card-head">
        <div>
          <h3>自定义 OpenAI 兼容接口</h3>
          <p>支持 HTTP / HTTPS、IP:端口；填写根地址、带 /v1 地址或完整 …/chat/completions 地址均可自动识别。</p>
        </div>
      </header>

      <div class="form-body">
        <label class="field-label">
          <span>接口地址（Base URL）</span>
          <n-input
            v-model:value="form.base_url"
            placeholder="例如 http://192.168.1.100:8000/v1 或 https://api.example.com/v1"
            class="base-url-input"
            clearable
          />
          <small class="field-hint">
            示例：vLLM/Ollama 填 <code>http://IP:端口/v1</code>；本地或内网 IP 需要公网可达（或内网穿透）Cloudflare
            才能访问。
          </small>
        </label>

        <div class="two-col-fields">
          <label class="field-label">
            <span>API Key（可选，本地服务无鉴权可留空）</span>
            <n-input
              v-model:value="form.api_key"
              type="password"
              show-password-on="click"
              :placeholder="apiKeySet && !clearKey ? '已保存 Key，留空则保持不变' : '输入 Bearer API Key'"
              class="api-key-input"
            />
            <small v-if="apiKeySet" class="field-hint">
              已加密保存 <code>••••••••</code>
              <a v-if="!clearKey" href="javascript:void(0)" class="inline-link" @click="clearKey = true">清除</a>
              <a v-else href="javascript:void(0)" class="inline-link" @click="clearKey = false">撤销清除</a>
            </small>
          </label>

          <label class="field-label">
            <span>单次请求超时（秒）</span>
            <n-input-number v-model:value="form.timeout_seconds" :min="10" :max="180" :step="5" class="timeout-input" />
            <small class="field-hint">本地较慢模型建议 60–120 秒；超时会真正中止 HTTP 请求。</small>
          </label>
        </div>
      </div>
    </section>

    <section class="settings-card panel">
      <header class="settings-card-head">
        <div>
          <h3>模型列表（多选 / 手动输入）</h3>
          <p>从接口自动拉取模型多选，或直接输入模型名回车添加；下方可调整优先尝试顺序。</p>
        </div>
        <n-button
          size="small"
          type="primary"
          secondary
          class="fetch-models-btn"
          :loading="fetchingModels"
          @click="fetchModels(true)"
        >
          自动获取模型
        </n-button>
      </header>

      <div class="form-body">
        <n-select
          v-model:value="form.models"
          multiple
          filterable
          tag
          :options="modelOptions"
          placeholder="点击选择模型，或直接输入模型名称后回车添加"
          class="models-select"
        />
        <div v-if="fetchMeta" class="fetch-meta-text">{{ fetchMeta }}</div>

        <div v-if="form.models.length" class="model-order-box">
          <span class="order-title">尝试顺序（先点先调，失败自动切下一个）：</span>
          <div class="model-order-list">
            <div v-for="(m, idx) in form.models" :key="m" class="model-order-chip">
              <span class="order-num">{{ idx + 1 }}.</span>
              <strong>{{ m }}</strong>
              <button type="button" :disabled="idx === 0" title="上移" @click="moveModel(idx, -1)">↑</button>
              <button type="button" :disabled="idx === form.models.length - 1" title="下移" @click="moveModel(idx, 1)">
                ↓
              </button>
              <button type="button" title="移除" class="remove-chip" @click="removeModel(m)">×</button>
            </div>
          </div>
        </div>

        <div class="test-action-row">
          <n-button
            size="small"
            secondary
            class="test-chat-btn"
            :loading="testingChat"
            :disabled="!form.models.length"
            @click="testChat"
          >
            测试对话（用第 1 个模型）
          </n-button>
          <small class="field-hint">只发送固定测试词「正常」验证接口可用性，不发送你的交易数据。</small>
        </div>

        <n-alert
          v-if="testResult.text"
          :type="testResult.ok ? 'success' : 'error'"
          :bordered="false"
          class="test-result-alert"
        >
          {{ testResult.text }}
        </n-alert>
        <n-alert
          v-if="fetchWarning"
          :type="
            fetchMeta &&
            !fetchWarning.startsWith('无法') &&
            !fetchWarning.startsWith('模型列表') &&
            !fetchWarning.startsWith('连接')
              ? 'info'
              : 'warning'
          "
          :bordered="false"
        >
          {{ fetchWarning }}
        </n-alert>
      </div>
    </section>

    <n-alert v-if="errorText" type="error" :bordered="false">{{ errorText }}</n-alert>

    <div class="ai-models-footer">
      <n-button type="primary" class="save-ai-models-btn" :loading="saving" @click="save">保存模型设置</n-button>
      <small class="field-hint">API Key 使用 AES-GCM 加密存储，仅在你登录后调用后端使用，不会明文返回前端。</small>
    </div>
  </div>
</template>

<style scoped>
.provider-mode-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 14px;
}
.provider-mode-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
  padding: 12px 14px;
  border-radius: 11px;
  border: 1px solid var(--line);
  background: var(--panel-2);
  color: var(--text-strong);
  cursor: pointer;
  text-align: left;
  transition:
    border-color 0.16s ease,
    background 0.16s ease;
}
.provider-mode-btn strong {
  font-size: 13.5px;
}
.provider-mode-btn small {
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.45;
}
.provider-mode-btn.active {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, var(--panel));
}
.cf-models-box {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--muted);
}
.cf-models-box code {
  padding: 2px 6px;
  border-radius: 5px;
  background: var(--panel-2);
  border: 1px solid var(--line);
  font-size: 11px;
}
.form-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.field-label {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.field-label > span {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-strong);
}
.two-col-fields {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
  gap: 14px;
}
.field-hint {
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.5;
}
.inline-link {
  margin-left: 8px;
  color: var(--accent);
}
.fetch-meta-text {
  font-size: 12px;
  color: var(--green, #139864);
}
.model-order-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.order-title {
  font-size: 12px;
  color: var(--muted);
}
.model-order-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.model-order-chip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel-2);
}
.model-order-chip strong {
  flex: 1;
  font-size: 12.5px;
  font-family: ui-monospace, monospace;
  word-break: break-all;
}
.order-num {
  color: var(--muted);
  font-size: 11.5px;
  width: 18px;
}
.model-order-chip button {
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--text-2);
  border-radius: 5px;
  width: 24px;
  height: 24px;
  cursor: pointer;
  line-height: 1;
}
.model-order-chip button:disabled {
  opacity: 0.4;
  cursor: default;
}
.model-order-chip .remove-chip {
  color: var(--red, #d64545);
}
.test-action-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.ai-models-footer {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
}
@media (max-width: 767px) {
  .provider-mode-grid,
  .two-col-fields {
    grid-template-columns: 1fr;
  }
}
</style>
