/**
 * MCP 工具目录：单一数据源。
 * - tools/list、/api/mcp/tools、McpView 前端都从这里读取；
 * - MCP_WRITE_METHODS 由 write/destructive 标记派生，不再手工维护第二份名单。
 */
export interface McpToolDef {
  name: string
  /** 一句话标题（前端与 /api/mcp/tools 使用） */
  title: string
  /** 完整描述（tools/list 返回给 MCP 客户端，决定模型何时调用、怎么传参） */
  desc: string
  inputSchema?: Record<string, unknown>
  /** 分组：交易 / 统计 / 纪律复盘 / 图片 */
  group: 'trades' | 'stats' | 'discipline' | 'images'
  /** 写操作需要 write 或 admin 密钥 */
  write: boolean
  /** 破坏性操作（删除、覆盖），前端用红色标识 */
  destructive?: boolean
  /** 幂等：同一输入重复调用结果一致 */
  idempotent?: boolean
}

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false
})

const ENTRY_TIME_DESC =
  '开仓时间。推荐 YYYY-MM-DD HH:mm:ss（按北京时间理解，可精确到秒）；也接受 YYYY-MM-DD HH:mm、纯日期、ISO 8601（如 2025-01-05T14:30:00+08:00 或 …Z）和 Unix 时间戳，服务端统一归一化为北京时间并保留秒'

const EXIT_TIME_DESC =
  '平仓时间（可选）。推荐 YYYY-MM-DD HH:mm:ss（按北京时间理解，可精确到秒）；也接受 YYYY-MM-DD HH:mm、纯日期、ISO 8601 和 Unix 时间戳。开/平仓时间精确到秒后，纪律复盘可据此分析持仓时长、秒级进出与平仓后快速反手。'

const tradeProperties = {
  symbol: { type: 'string', minLength: 1, maxLength: 50, description: '交易品种，如 XAUUSD' },
  code: { type: 'string', maxLength: 20, description: '交易编号（可选）' },
  lots: { type: 'number', minimum: 0.0001, maximum: 1e6, description: '手数，默认 1' },
  entry_price: { type: 'number', minimum: 0, description: '开仓价格' },
  exit_price: { type: 'number', minimum: 0, description: '平仓价格；填写后会与开仓价一起自动算出风险回报比' },
  direction: { type: 'string', enum: ['多', '空'], description: '方向，默认「多」' },
  timeframe: { type: 'string', description: '时间级别，多个用逗号分隔，如 5M,15M；默认 5M' },
  entry_time: { type: 'string', description: ENTRY_TIME_DESC },
  exit_time: { type: 'string', description: EXIT_TIME_DESC },
  trade_type: { type: 'string', maxLength: 20, description: '交易类型，如 趋势 / 震荡' },
  market_cycle: { type: 'string', maxLength: 30, description: '市场周期' },
  patterns: { type: 'string', maxLength: 255, description: '形态，多个用逗号分隔' },
  trade_logic: { type: 'string', maxLength: 2000, description: '入场逻辑' },
  exit_type: { type: 'string', maxLength: 20, description: '离场方式' },
  return_amount: { type: 'number', description: '盈亏金额（账户货币）。>0 胜、<0 败、=0 平，result 会据此自动推导' },
  risk_reward_ratio: { type: 'number', minimum: 0, description: '手动填写的风险回报比；留空则按开/平仓价自动计算' },
  result: { type: 'string', enum: ['胜', '败', '平'], description: '结果；填写 return_amount 时可省略（以金额为准）' },
  notes: { type: 'string', maxLength: 2000, description: '交易复盘' },
  mistake_tags: {
    type: 'string',
    maxLength: 255,
    description: '错误标签，多个用逗号分隔，如「追单,重仓,无计划」；可在纪律复盘中统计'
  }
}

export const MCP_TOOLS: McpToolDef[] = [
  // ---------- 交易 ----------
  {
    name: 'list_trades',
    title: '查询交易',
    group: 'trades',
    write: false,
    idempotent: true,
    desc: '分页查询交易记录，支持按品种、结果、方向、月份或任意日期区间筛选。按开仓时间倒序。',
    inputSchema: objectSchema({
      symbol: { type: 'string', description: '按品种精确筛选，如 XAUUSD' },
      result: { type: 'string', enum: ['胜', '败', '平'] },
      direction: { type: 'string', enum: ['多', '空'] },
      month: { type: 'string', description: '按月筛选，YYYY-MM' },
      from: { type: 'string', description: '开仓时间 ≥ 该日期，YYYY-MM-DD（北京时间）' },
      to: { type: 'string', description: '开仓时间 < 该日期，YYYY-MM-DD（北京时间）；可与 from 搭配使用' },
      page: { type: 'integer', minimum: 1, description: '页码，默认 1' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: '每页条数，默认 50，最大 200' }
    })
  },
  {
    name: 'get_trade',
    title: '交易详情',
    group: 'trades',
    write: false,
    idempotent: true,
    desc: '获取单笔交易的完整字段，含有效风险回报比（手动值优先，否则按开/平仓价计算）与当日全天 K 线图地址。',
    inputSchema: objectSchema({ id: { type: 'integer', minimum: 1 } }, ['id'])
  },
  {
    name: 'add_trade',
    title: '添加交易',
    group: 'trades',
    write: true,
    desc: '添加一笔交易，可填开仓与平仓时间（支持精确到秒）。填写 return_amount 时 result 自动推导；填写开/平仓价时风险回报比自动计算。全天 K 线请用 upload_chart_image 按日期单独上传。',
    inputSchema: objectSchema(tradeProperties, ['symbol', 'entry_time'])
  },
  {
    name: 'update_trade',
    title: '更新交易',
    group: 'trades',
    write: true,
    desc: '更新交易的部分字段（只传需要改的）。传 return_amount 会同步推导 result；传 entry_time / exit_time 会按北京时间归一化并保留秒。',
    inputSchema: objectSchema({ id: { type: 'integer', minimum: 1 }, ...tradeProperties }, ['id'])
  },
  {
    name: 'delete_trade',
    title: '删除交易',
    group: 'trades',
    write: true,
    destructive: true,
    desc: '删除一笔交易（不可恢复，月度统计会自动重算）。',
    inputSchema: objectSchema({ id: { type: 'integer', minimum: 1 } }, ['id'])
  },

  // ---------- 统计 ----------
  {
    name: 'get_stats',
    title: '交易统计',
    group: 'stats',
    write: false,
    idempotent: true,
    desc: '获取与网页看板同口径的汇总统计：胜率、盈亏比（盈利单平均幅度 ÷ 亏损单平均幅度）、利润因子、期望值等。默认统计全部；period 按北京时间自然日/周（周一起）/月/年取包含 anchor 的那一期。统计全部时建议改用 get_trend 看分布。',
    inputSchema: objectSchema({
      period: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: '统计周期；省略则统计全部' },
      anchor: {
        type: 'string',
        description: '锚点日期 YYYY-MM-DD（北京时间），默认今天；period=week 时取包含该日期的那一周'
      }
    })
  },
  {
    name: 'get_insights',
    title: '复盘洞察',
    group: 'stats',
    write: false,
    idempotent: true,
    desc: '与网页看板「复盘洞察」同口径：按做多/做空、星期几、交易时段（北京时间）、时间级别/形态/交易类型/市场周期/出场方式标签统计笔数、胜率与盈亏，并给出平均盈利/亏损/盈亏比、最大连胜/连亏与当前连续状态。只统计已填 return_amount 的交易。',
    inputSchema: objectSchema({
      from: { type: 'string', description: '开仓时间 ≥ 该日期，YYYY-MM-DD（北京时间）' },
      to: { type: 'string', description: '开仓时间 < 该日期，YYYY-MM-DD（北京时间）' },
      top: { type: 'integer', minimum: 1, maximum: 50, description: '每个标签维度最多返回多少项，默认 10' }
    })
  },
  {
    name: 'get_trend',
    title: '盈亏趋势',
    group: 'stats',
    write: false,
    idempotent: true,
    desc: '按日/周（周一起）/月/年分组的盈亏时间序列，字段口径与 get_stats 一致（含 avg_rr 盈亏比、profit_factor）。默认按月、最近 30 期，按时间倒序。',
    inputSchema: objectSchema({
      granularity: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: '分组粒度，默认 month' },
      from: { type: 'string', description: '开仓时间 ≥ 该日期，YYYY-MM-DD（北京时间）' },
      to: { type: 'string', description: '开仓时间 < 该日期，YYYY-MM-DD（北京时间）' },
      limit: { type: 'integer', minimum: 1, maximum: 120, description: '最多返回期数，默认 30，最大 120' }
    })
  },

  // ---------- 纪律复盘 ----------
  {
    name: 'get_discipline_review',
    title: '当日纪律复盘',
    group: 'discipline',
    write: false,
    idempotent: true,
    desc: '按日期只读查询已生成的 AI 纪律复盘（不会触发重新分析）：日评级 verdict（合规/一般/较差；规则兜底为无法判断、仅单笔分析占位为部分指正，另附 is_fallback / is_partial 布尔标识）、今日结论 summary、主要问题 problems、逐笔指正 trades（其内 verdict 为 good 合规 / mixed 有瑕疵 / mistake 错误 / unclear 证据不足）、明日规则 tomorrow_rules、降温提醒 cooling_line，以及 YAF 笔记链接 note_url 与北京时间 updated_at。未生成复盘时 exists=false。',
    inputSchema: objectSchema({
      date: { type: 'string', description: '复盘日期 YYYY-MM-DD（北京时间），省略时默认今天' }
    })
  },
  {
    name: 'get_discipline_overview',
    title: '纪律降温与错误档案',
    group: 'discipline',
    write: false,
    idempotent: true,
    desc: '获取纪律页总览（与网页降温卡、历史错误档案、近期最严重错误、AI 记忆库同源）：行动提醒 action_line、最近一次复盘 latest_review、各错误标签统计 errors（次数、累计亏损、单笔最大亏损、最近出现时间）、近期最严重错误 recent_mistake 与 AI 长期记忆 memories（含置顶纪律承诺）。适合交易前或连续亏损后做降温自检。',
    inputSchema: objectSchema({
      window: {
        type: 'string',
        enum: ['30d', '90d', 'all'],
        description: '统计窗口：近 30 天（30d）/ 近 90 天（90d）/ 全部（all），默认 30d'
      }
    })
  },

  // ---------- 图片 ----------
  {
    name: 'upload_chart_image',
    title: '上传 K 线图',
    group: 'images',
    write: true,
    desc: '按日期上传一张 K 线图（base64），关联到该日期全部交易。默认覆盖当日原有关联（与旧版一致）；传 append=true 时追加为当日多张 K 线之一、不覆盖已有图片。返回当日关联图片列表与总数 count。',
    inputSchema: objectSchema(
      {
        image_base64: { type: 'string', description: '图片内容的 base64，可带 data: 前缀' },
        filename: { type: 'string', description: '默认 mcp-chart-<时间戳>.png' },
        mime_type: { type: 'string', enum: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] },
        display_name: { type: 'string' },
        category: { type: 'string', description: '必须是已存在的图片分类' },
        tags: { type: 'string' },
        resource_url: { type: 'string' },
        caption: { type: 'string' },
        trade_date: { type: 'string', description: '交易日 YYYY-MM-DD' },
        append: {
          type: 'boolean',
          description: '默认 false 覆盖当日原有关联；true 追加为当日多张 K 线之一'
        },
        label: { type: 'string', maxLength: 40, description: '可选图片标签，如 5M / XAUUSD' }
      },
      ['image_base64', 'trade_date']
    )
  },
  {
    name: 'list_images',
    title: '搜索图片',
    group: 'images',
    write: false,
    idempotent: true,
    desc: '搜索图床图片，可按关键词、分类、是否未分类筛选，返回可直接访问的 url。',
    inputSchema: objectSchema({
      q: { type: 'string' },
      category: { type: 'string' },
      uncategorized: { type: 'boolean' },
      page: { type: 'integer', minimum: 1 },
      limit: { type: 'integer', minimum: 1, maximum: 100 }
    })
  },
  {
    name: 'get_image',
    title: '图片地址',
    group: 'images',
    write: false,
    idempotent: true,
    desc: '按 id 或 key 获取图片详情与可直接访问的 url。',
    inputSchema: {
      ...objectSchema({ id: { type: 'integer', minimum: 1 }, key: { type: 'string' } }),
      anyOf: [{ required: ['id'] }, { required: ['key'] }]
    }
  }
]

export const MCP_WRITE_METHODS = new Set(MCP_TOOLS.filter((tool) => tool.write).map((tool) => tool.name))
export const MCP_DESTRUCTIVE_METHODS = new Set(MCP_TOOLS.filter((tool) => tool.destructive).map((tool) => tool.name))
