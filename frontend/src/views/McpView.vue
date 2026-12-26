<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useDialog, useMessage } from 'naive-ui'
import { api } from '../services/api'

interface Token {
  id: number
  name: string
  permissions: 'read' | 'write' | 'admin'
  token_mask: string
  created_at: string
  last_used_at?: string | null
}
function permissionLabel(value: Token['permissions']) {
  return value === 'read' ? 'read' : 'write'
}
/** D1 的 datetime('now') 是 UTC 文本，按 UTC 解析后转成本地时间展示 */
function fmtTime(value?: string | null) {
  if (!value) return ''
  const d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(value) ? value.replace(' ', 'T') + 'Z' : value)
  if (Number.isNaN(d.getTime())) return value
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

interface ToolProperty {
  key: string
  type?: string
  enum?: string[]
  description?: string
}
interface Tool {
  name: string
  title: string
  desc: string
  group: string
  write: boolean
  destructive: boolean
  required: string[]
  properties: ToolProperty[]
}
interface Catalog {
  server: { name: string; version: string }
  protocolVersion: string
  instructions: string
  tools: Tool[]
}
const GROUP_META: Record<string, { label: string; icon: string }> = {
  trades: { label: '交易', icon: '↗' },
  stats: { label: '统计', icon: '▥' },
  discipline: { label: '纪律复盘', icon: '◈' },
  images: { label: '每日K线与图片', icon: '▧' }
}
const GROUP_ORDER = ['trades', 'stats', 'discipline', 'images']

const message = useMessage(),
  dialog = useDialog(),
  tokens = ref<Token[]>([]),
  catalog = ref<Catalog | null>(null),
  loading = ref(false),
  showCreate = ref(false),
  showToken = ref(false),
  newToken = ref(''),
  query = ref(''),
  activeGroup = ref('全部'),
  expanded = ref<Set<string>>(new Set()),
  form = reactive({ name: '', permissions: 'read' })
const endpoint = computed(() => `${location.origin}/api/mcp`)
const groups = computed(() =>
  GROUP_ORDER.filter((key) => catalog.value?.tools.some((t) => t.group === key)).map((key) => ({
    key,
    name: GROUP_META[key].label,
    icon: GROUP_META[key].icon,
    tools: catalog.value!.tools.filter((t) => t.group === key)
  }))
)
const groupNames = computed(() => ['全部', ...groups.value.map((g) => g.name)])
const visibleGroups = computed(() =>
  groups.value
    .filter((g) => activeGroup.value === '全部' || g.name === activeGroup.value)
    .map((g) => ({
      ...g,
      tools: g.tools.filter(
        (t) => !query.value || `${t.name} ${t.title} ${t.desc}`.toLowerCase().includes(query.value.toLowerCase())
      )
    }))
    .filter((g) => g.tools.length)
)
const totalTools = computed(() => catalog.value?.tools.length ?? 0)
const writeCount = computed(() => catalog.value?.tools.filter((t) => t.write).length ?? 0)
function isExpanded(name: string) {
  return expanded.value.has(name)
}
function toggle(name: string) {
  const next = new Set(expanded.value)
  next.has(name) ? next.delete(name) : next.add(name)
  expanded.value = next
}
async function load() {
  loading.value = true
  try {
    const [t, c] = await Promise.all([api.get<Token[]>('/mcp/tokens'), api.get<Catalog>('/mcp/tools')])
    tokens.value = t
    catalog.value = c
  } finally {
    loading.value = false
  }
}
async function create() {
  if (!form.name.trim()) return message.error('请输入密钥名称')
  const result = await api.post<{ token: string }>('/mcp/tokens', form)
  newToken.value = result.token
  showCreate.value = false
  showToken.value = true
  form.name = ''
  await load()
}
function remove(token: Token) {
  dialog.warning({
    title: '删除 MCP 密钥',
    content: `删除“${token.name}”后，使用它的客户端会立即失去访问权限。`,
    positiveText: '删除',
    negativeText: '取消',
    async onPositiveClick() {
      try {
        await api.del(`/mcp/tokens/${token.id}`)
        message.success('密钥已删除')
        await load()
      } catch (error) {
        message.error(error instanceof Error ? error.message : '密钥删除失败')
      }
    }
  })
}
async function copy(value: string) {
  await navigator.clipboard.writeText(value)
  message.success('已复制')
}
onMounted(load)
</script>
<template>
  <section class="page">
    <header class="page-head">
      <div>
        <h1>MCP 服务</h1>
        <p>用精简的核心工具管理交易、统计、纪律复盘与每日 K 线</p>
      </div>
      <n-button type="primary" @click="showCreate = true">创建访问密钥</n-button>
    </header>
    <div class="mcp-hero panel">
      <div>
        <span class="service-dot"></span>
        <div>
          <strong>Trading Journal MCP</strong
          ><small
            >JSON-RPC 2.0 · Streamable HTTP · Bearer Auth<template v-if="catalog">
              · v{{ catalog.server.version }} · {{ catalog.protocolVersion }}</template
            ></small
          >
        </div>
      </div>
      <code>{{ endpoint }}</code><n-button size="small" @click="copy(endpoint)">复制端点</n-button>
    </div>
    <div class="mcp-metrics">
      <div class="panel">
        <span>可用工具</span><strong>{{ totalTools }}</strong>
      </div>
      <div class="panel">
        <span>只读工具</span><strong>{{ totalTools - writeCount }}</strong>
      </div>
      <div class="panel">
        <span>写入工具</span><strong>{{ writeCount }}</strong>
      </div>
      <div class="panel">
        <span>有效密钥</span><strong>{{ tokens.length }}</strong>
      </div>
    </div>
    <div class="mcp-grid">
      <div class="panel">
        <div class="panel-head">
          <h3>访问密钥</h3>
          <n-tag size="small">按权限隔离</n-tag>
        </div>
        <n-spin :show="loading"
          ><div class="token-list">
            <div v-for="token in tokens" :key="token.id" class="token-row">
              <div>
                <strong>{{ token.name }}</strong><code>{{ token.token_mask }}</code
                ><small
                  >创建于 {{ fmtTime(token.created_at) }} ·
                  {{ token.last_used_at ? `最近使用 ${fmtTime(token.last_used_at)}` : '从未使用' }}</small
                >
              </div>
              <n-tag size="small" :type="token.permissions === 'read' ? 'default' : 'success'">{{
                permissionLabel(token.permissions)
              }}</n-tag><n-button size="tiny" type="error" ghost @click="remove(token)">删除</n-button>
            </div>
            <div v-if="!tokens.length" class="empty-box compact"><strong>暂无密钥</strong></div>
          </div></n-spin
        >
      </div>
      <div class="panel service-info">
        <div class="panel-head">
          <h3>接入说明</h3>
          <n-tag type="success" size="small">运行中</n-tag>
        </div>
        <dl>
          <dt>认证请求头</dt>
          <dd><code>Authorization: Bearer mcp_xxx</code></dd>
          <dt>密钥保存</dt>
          <dd>完整密钥只在创建时显示一次，之后无法找回</dd>
          <dt>权限模型</dt>
          <dd>read 只读 · write 读写（含全部写入工具）</dd>
          <dt>时间与统计口径</dt>
          <dd>所有日期按北京时间理解；统计与网页看板同口径（盈亏比 = 盈利单平均幅度 ÷ 亏损单平均幅度）</dd>
          <dt>每日 K 线</dt>
          <dd>upload_chart_image 按日期上传，一张图关联当天全部交易</dd>
        </dl>
      </div>
    </div>
    <div class="panel tools-panel">
      <div class="tools-head">
        <div>
          <h3>可用工具</h3>
          <span>{{ visibleGroups.reduce((n, g) => n + g.tools.length, 0) }} / {{ totalTools }}</span>
        </div>
        <n-input v-model:value="query" clearable placeholder="搜索工具或能力" style="max-width: 300px" />
      </div>
      <div class="tool-tabs">
        <button
          v-for="name in groupNames"
          :key="name"
          :class="{ active: activeGroup === name }"
          @click="activeGroup = name"
        >
          {{ name }}
        </button>
      </div>
      <div class="tool-catalog">
        <section v-for="group in visibleGroups" :key="group.key">
          <header>
            <i>{{ group.icon }}</i>
            <div>
              <h4>{{ group.name }}</h4>
              <span>{{ group.tools.length }} 个工具</span>
            </div>
          </header>
          <div>
            <article
              v-for="tool in group.tools"
              :key="tool.name"
              :class="{ expanded: isExpanded(tool.name) }"
              @click="toggle(tool.name)"
            >
              <div class="tool-main">
                <div class="tool-title">
                  <code>{{ tool.name }}</code><span>{{ tool.title }}</span>
                </div>
                <p>{{ tool.desc }}</p>
                <ul v-if="isExpanded(tool.name) && tool.properties.length" class="tool-params">
                  <li v-for="prop in tool.properties" :key="prop.key">
                    <code>{{ prop.key }}</code><em v-if="tool.required.includes(prop.key)">必填</em
                    ><i v-if="prop.type">{{ prop.type }}</i
                    ><i v-if="prop.enum">{{ prop.enum.join(' / ') }}</i
                    ><span v-if="prop.description">{{ prop.description }}</span>
                  </li>
                </ul>
                <p v-if="isExpanded(tool.name) && !tool.properties.length" class="tool-noparams">无参数</p>
              </div>
              <n-tag
                size="tiny"
                :type="tool.destructive ? 'error' : tool.write ? 'warning' : 'success'"
                :bordered="false"
                >{{ tool.destructive ? '删除' : tool.write ? '写入' : '只读' }}</n-tag
              >
            </article>
          </div>
        </section>
      </div>
      <div v-if="!visibleGroups.length" class="empty-box compact"><strong>没有匹配的工具</strong></div>
    </div>
    <div class="panel mcp-guide">
      <div class="panel-head">
        <h3>客户端配置示例</h3>
        <n-button
          text
          type="primary"
          @click="
            copy(
              JSON.stringify(
                {
                  mcpServers: {
                    'trading-journal': {
                      type: 'streamable-http',
                      url: endpoint,
                      headers: { Authorization: 'Bearer mcp_xxx' }
                    }
                  }
                },
                null,
                2
              )
            )
          "
          >复制配置</n-button
        >
      </div>
      <pre>
{
  "mcpServers": {
    "trading-journal": {
      "type": "streamable-http",
      "url": "{{ endpoint }}",
      "headers": { "Authorization": "Bearer mcp_xxx" }
    }
  }
}</pre>
    </div>
    <n-modal v-model:show="showCreate" preset="card" title="创建 MCP 访问密钥" class="form-modal"
      ><n-form label-placement="top"
        ><n-form-item label="名称"><n-input v-model:value="form.name" placeholder="例如：Claude Desktop" /></n-form-item
        ><n-form-item label="权限"
          ><n-select
            v-model:value="form.permissions"
            :options="[
              { label: '只读 read', value: 'read' },
              { label: '读写 write', value: 'write' }
            ]"
        /></n-form-item>
        <div class="modal-actions">
          <n-button @click="showCreate = false">取消</n-button><n-button type="primary" @click="create">创建</n-button>
        </div></n-form
      ></n-modal
    >
    <n-modal v-model:show="showToken" preset="card" title="密钥创建成功" class="form-modal"
      ><n-alert type="warning" :show-icon="false">请立即复制并安全保存。关闭后无法再次查看完整密钥。</n-alert>
      <div class="new-token">
        <code>{{ newToken }}</code><n-button type="primary" @click="copy(newToken)">复制密钥</n-button>
      </div></n-modal
    >
  </section>
</template>
