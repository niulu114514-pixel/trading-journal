/**
 * MCP 工具目录：单一数据源。
 * - tools/list、/api/mcp/tools、McpView 前端都从这里读取；
 * - MCP_WRITE_METHODS 由 write/destructive 标记派生，不再手工维护第二份名单。
 */
export interface McpToolDef {
  name: string;
  /** 一句话标题（前端与 /api/mcp/tools 使用） */
  title: string;
  /** 完整描述（tools/list 返回给 MCP 客户端，决定模型何时调用、怎么传参） */
  desc: string;
  inputSchema?: Record<string, unknown>;
  /** 分组：交易 / 统计 / 规则 / 脑图 / 图片 */
  group: 'trades' | 'stats' | 'rules' | 'mindmaps' | 'images';
  /** 写操作需要 write 或 admin 密钥 */
  write: boolean;
  /** 破坏性操作（删除、覆盖），前端用红色标识 */
  destructive?: boolean;
  /** 幂等：同一输入重复调用结果一致 */
  idempotent?: boolean;
}

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, required, additionalProperties: false
});

const mindmapNodeSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ref: { type: 'string', minLength: 1, maxLength: 50, description: '本次请求内唯一的节点引用，用于建立层级' },
    parent_ref: { anyOf: [{ type: 'string' }, { type: 'null' }], description: '父节点 ref；省略或 null 时挂在根节点下' },
    title: { type: 'string', minLength: 1, maxLength: 120 },
    content: { type: 'string', minLength: 8, maxLength: 2000, description: '具体条件、阈值、动作、例外或复盘说明' },
    node_type: { type: 'string', minLength: 1, maxLength: 40, description: '如 entry / exit / risk / filter / review' },
    rule_id: { type: 'integer', description: '关联的 trading_rules.id' },
    sort_order: { type: 'integer', minimum: 0 }
  },
  required: ['ref', 'title', 'content']
};

const ENTRY_TIME_DESC = '开仓时间。推荐 YYYY-MM-DD HH:mm（按北京时间理解）；也接受 ISO 8601（如 2025-01-05T14:30:00+08:00 或 …Z）和 Unix 时间戳，服务端统一归一化为北京时间';

const tradeProperties = {
  symbol: { type: 'string', minLength: 1, maxLength: 50, description: '交易品种，如 XAUUSD' },
  code: { type: 'string', maxLength: 20, description: '交易编号（可选）' },
  lots: { type: 'number', minimum: 0.0001, maximum: 1e6, description: '手数，默认 1' },
  entry_price: { type: 'number', minimum: 0, description: '开仓价格' },
  exit_price: { type: 'number', minimum: 0, description: '平仓价格；填写后会与开仓价一起自动算出风险回报比' },
  direction: { type: 'string', enum: ['多', '空'], description: '方向，默认「多」' },
  timeframe: { type: 'string', description: '时间级别，多个用逗号分隔，如 5M,15M；默认 5M' },
  entry_time: { type: 'string', description: ENTRY_TIME_DESC },
  trading_system_id: { type: 'integer', minimum: 1, description: '关联的脑图 id；填写后会锁定当时的脑图快照' },
  trade_type: { type: 'string', maxLength: 20, description: '交易类型，如 趋势 / 震荡' },
  market_cycle: { type: 'string', maxLength: 30, description: '市场周期' },
  patterns: { type: 'string', maxLength: 255, description: '形态，多个用逗号分隔' },
  trade_logic: { type: 'string', maxLength: 2000, description: '入场逻辑' },
  exit_type: { type: 'string', maxLength: 20, description: '离场方式' },
  return_amount: { type: 'number', description: '盈亏金额（账户货币）。>0 胜、<0 败、=0 平，result 会据此自动推导' },
  risk_reward_ratio: { type: 'number', minimum: 0, description: '手动填写的风险回报比；留空则按开/平仓价自动计算' },
  result: { type: 'string', enum: ['胜', '败', '平'], description: '结果；填写 return_amount 时可省略（以金额为准）' },
  notes: { type: 'string', maxLength: 2000, description: '交易复盘' }
};

export const MCP_TOOLS: McpToolDef[] = [
  // ---------- 交易 ----------
  {
    name: 'list_trades', title: '查询交易', group: 'trades', write: false, idempotent: true,
    desc: '分页查询交易记录，支持按品种、结果、方向、脑图、月份或任意日期区间筛选。按开仓时间倒序。',
    inputSchema: objectSchema({
      symbol: { type: 'string', description: '按品种精确筛选，如 XAUUSD' },
      result: { type: 'string', enum: ['胜', '败', '平'] },
      direction: { type: 'string', enum: ['多', '空'] },
      trading_system_id: { type: 'integer', description: '按关联脑图筛选' },
      month: { type: 'string', description: '按月筛选，YYYY-MM' },
      from: { type: 'string', description: '开仓时间 ≥ 该日期，YYYY-MM-DD（北京时间）' },
      to: { type: 'string', description: '开仓时间 < 该日期，YYYY-MM-DD（北京时间）；可与 from 搭配使用' },
      page: { type: 'integer', minimum: 1, description: '页码，默认 1' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: '每页条数，默认 50，最大 200' }
    })
  },
  {
    name: 'get_trade', title: '交易详情', group: 'trades', write: false, idempotent: true,
    desc: '获取单笔交易的完整字段，含有效风险回报比（手动值优先，否则按开/平仓价计算）、当日全天 K 线图地址、是否已锁定脑图快照。',
    inputSchema: objectSchema({ id: { type: 'integer', minimum: 1 } }, ['id'])
  },
  {
    name: 'add_trade', title: '添加交易', group: 'trades', write: true,
    desc: '添加一笔交易。填写 return_amount 时 result 自动推导；填写开/平仓价时风险回报比自动计算；关联 trading_system_id 时锁定当时的脑图快照。全天 K 线请用 upload_chart_image 按日期单独上传。',
    inputSchema: objectSchema(tradeProperties, ['symbol', 'entry_time'])
  },
  {
    name: 'update_trade', title: '更新交易', group: 'trades', write: true,
    desc: '更新交易的部分字段（只传需要改的）。传 return_amount 会同步推导 result；传 entry_time 会按北京时间归一化；传 trading_system_id 会重新锁定脑图快照。',
    inputSchema: objectSchema({ id: { type: 'integer', minimum: 1 }, ...tradeProperties }, ['id'])
  },
  {
    name: 'delete_trade', title: '删除交易', group: 'trades', write: true, destructive: true,
    desc: '删除一笔交易（不可恢复，月度统计会自动重算）。',
    inputSchema: objectSchema({ id: { type: 'integer', minimum: 1 } }, ['id'])
  },

  // ---------- 统计 ----------
  {
    name: 'get_stats', title: '交易统计', group: 'stats', write: false, idempotent: true,
    desc: '获取与网页看板同口径的汇总统计：胜率、盈亏比（盈利单平均幅度 ÷ 亏损单平均幅度）、利润因子、期望值等。默认统计全部；period 按北京时间自然日/周（周一起）/月/年取包含 anchor 的那一期。统计全部时建议改用 get_trend 看分布。',
    inputSchema: objectSchema({
      period: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: '统计周期；省略则统计全部' },
      anchor: { type: 'string', description: '锚点日期 YYYY-MM-DD（北京时间），默认今天；period=week 时取包含该日期的那一周' }
    })
  },
  {
    name: 'get_trend', title: '盈亏趋势', group: 'stats', write: false, idempotent: true,
    desc: '按日/周（周一起）/月/年分组的盈亏时间序列，字段口径与 get_stats 一致（含 avg_rr 盈亏比、profit_factor）。默认按月、最近 30 期，按时间倒序。',
    inputSchema: objectSchema({
      granularity: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: '分组粒度，默认 month' },
      from: { type: 'string', description: '开仓时间 ≥ 该日期，YYYY-MM-DD（北京时间）' },
      to: { type: 'string', description: '开仓时间 < 该日期，YYYY-MM-DD（北京时间）' },
      limit: { type: 'integer', minimum: 1, maximum: 120, description: '最多返回期数，默认 30，最大 120' }
    })
  },

  // ---------- 规则 ----------
  {
    name: 'list_rules', title: '查询规则', group: 'rules', write: false, idempotent: true,
    desc: '获取交易规则列表，可按分类、启用状态筛选。按优先级倒序。返回对象 { rules, total }。',
    inputSchema: objectSchema({
      category: { type: 'string' }, active: { type: 'boolean' }
    })
  },
  {
    name: 'add_rule', title: '添加规则', group: 'rules', write: true,
    desc: '添加一条交易规则。规则可以独立存在，也可以在脑图节点里通过 rule_id 引用。category 默认「入场规则」，is_active 默认 true。',
    inputSchema: objectSchema({
      title: { type: 'string', minLength: 1, maxLength: 200, description: '规则标题' },
      category: { type: 'string', description: '分类，如 入场规则 / 离场规则 / 风控规则；默认「入场规则」' },
      content: { type: 'string', minLength: 1, description: '具体规则内容、阈值与例外' },
      tags: { type: 'string', description: '多个标签用逗号分隔' }, priority: { type: 'integer', description: '优先级，大的靠前' }, is_active: { type: 'boolean', description: '默认 true' }
    }, ['title', 'content'])
  },
  {
    name: 'update_rule', title: '更新规则', group: 'rules', write: true,
    desc: '更新交易规则的部分字段（只传需要改的），可用于停用规则（is_active=false）或调整优先级。',
    inputSchema: objectSchema({
      id: { type: 'integer', minimum: 1 }, title: { type: 'string' }, category: { type: 'string' }, content: { type: 'string' },
      tags: { type: 'string' }, priority: { type: 'integer' }, is_active: { type: 'boolean' }
    }, ['id'])
  },

  // ---------- 脑图 ----------
  {
    name: 'list_systems', title: '脑图列表', group: 'mindmaps', write: false, idempotent: true,
    desc: '获取脑图（交易系统）列表，含节点数与关联交易数，不含模板。按 active → draft → archived 排序。返回对象 { systems, total }。',
    inputSchema: objectSchema({
      status: { type: 'string', enum: ['draft', 'active', 'archived'] }, category: { type: 'string' }
    })
  },
  {
    name: 'get_system', title: '脑图详情', group: 'mindmaps', write: false, idempotent: true,
    desc: '获取脑图元数据与完整节点树（含关联规则标题），附质量评分。',
    inputSchema: objectSchema({ id: { type: 'integer', minimum: 1 } }, ['id'])
  },
  {
    name: 'create_detailed_mindmap', title: '创建脑图', group: 'mindmaps', write: true,
    desc: '一次性创建完整的多层脑图（根节点 + 任意层级子节点，用 ref / parent_ref 建立父子关系）。创建后请调用 get_system 检查结构。',
    inputSchema: objectSchema({
      name: { type: 'string', minLength: 1, maxLength: 100 },
      category: { type: 'string', description: '脑图分类，必须是已存在且启用的分类' },
      description: { type: 'string', maxLength: 2000 },
      resource_url: { type: 'string', description: 'http(s) 外部链接' },
      markets: { type: 'string' }, timeframes: { type: 'string' },
      status: { type: 'string', enum: ['draft', 'active', 'archived'], description: '默认 draft' },
      color: { type: 'string', description: '#rrggbb，默认 #3ec9c5' },
      nodes: { type: 'array', items: mindmapNodeSchema, description: '子节点列表（根节点自动创建，不要传）' }
    }, ['name', 'nodes'])
  },
  {
    name: 'update_system', title: '更新脑图', group: 'mindmaps', write: true,
    desc: '更新脑图元数据（名称、分类、描述、状态等）。改名会同步根节点标题。',
    inputSchema: objectSchema({
      id: { type: 'integer', minimum: 1 }, name: { type: 'string' }, category: { type: 'string' }, description: { type: 'string' },
      resource_url: { type: 'string' }, markets: { type: 'string' },
      timeframes: { type: 'string' }, status: { type: 'string', enum: ['draft', 'active', 'archived'] }, color: { type: 'string' }
    }, ['id'])
  },

  // ---------- 图片 ----------
  {
    name: 'upload_chart_image', title: '上传 K 线图', group: 'images', write: true,
    desc: '按日期上传一张全天 K 线图（base64），该日期的全部交易共用此图；同一日期重复上传会覆盖。',
    inputSchema: objectSchema({
      image_base64: { type: 'string', description: '图片内容的 base64，可带 data: 前缀' },
      filename: { type: 'string', description: '默认 mcp-chart-<时间戳>.png' },
      mime_type: { type: 'string', enum: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] },
      display_name: { type: 'string' }, category: { type: 'string', description: '必须是已存在的图片分类' }, tags: { type: 'string' },
      resource_url: { type: 'string' }, caption: { type: 'string' },
      trade_date: { type: 'string', description: '交易日 YYYY-MM-DD' }
    }, ['image_base64', 'trade_date'])
  },
  {
    name: 'list_images', title: '搜索图片', group: 'images', write: false, idempotent: true,
    desc: '搜索图床图片，可按关键词、分类、是否未分类筛选，返回可直接访问的 url。',
    inputSchema: objectSchema({
      q: { type: 'string' }, category: { type: 'string' }, uncategorized: { type: 'boolean' },
      page: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1, maximum: 100 }
    })
  },
  {
    name: 'get_image', title: '图片地址', group: 'images', write: false, idempotent: true,
    desc: '按 id 或 key 获取图片详情与可直接访问的 url。',
    inputSchema: { ...objectSchema({ id: { type: 'integer', minimum: 1 }, key: { type: 'string' } }), anyOf: [{ required: ['id'] }, { required: ['key'] }] }
  }
];

export const MCP_WRITE_METHODS = new Set(MCP_TOOLS.filter(tool => tool.write).map(tool => tool.name));
export const MCP_DESTRUCTIVE_METHODS = new Set(MCP_TOOLS.filter(tool => tool.destructive).map(tool => tool.name));
