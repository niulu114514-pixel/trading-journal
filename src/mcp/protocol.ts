export interface JsonRpcRequest {
  jsonrpc: string
  method: string
  params?: any
  id: string | number | null
}

export interface JsonRpcResponse {
  jsonrpc: string
  result?: any
  error?: { code: number; message: string; data?: any }
  id: string | number | null
}

export type McpPermission = 'read' | 'write' | 'admin'

export const MCP_MODERN_VERSION = '2026-07-28'
export const MCP_LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
export const MCP_SUPPORTED_VERSIONS = [MCP_MODERN_VERSION, ...MCP_LEGACY_VERSIONS]
export const MCP_SERVER_INFO = { name: 'trading-journal-mcp', version: '2.9.0' }
export const MCP_INSTRUCTIONS = [
  '用于管理交易日志、统计、纪律复盘和每日 K 线截图。',
  '时间口径：所有日期按北京时间（Asia/Shanghai）理解；entry_time / exit_time 推荐 YYYY-MM-DD HH:mm:ss（精确到秒），也接受 YYYY-MM-DD HH:mm、纯日期、ISO 8601 / 时间戳，服务端会自动归一化并保留秒。',
  '统计口径：get_stats / get_trend / get_insights 与网页看板完全一致——avg_rr 为盈亏比（盈利单平均幅度 ÷ 亏损单平均幅度，无盈利或亏损单时为 null），profit_factor 为总盈利 ÷ 总亏损；get_insights 提供方向、星期、时段、连续战绩与标签表现等复盘洞察。',
  '常用流程：add_trade 记录交易（可填 entry_time / exit_time 精确到秒与 mistake_tags 错误标签；传 return_amount 时 result 自动推导；传开/平仓价时风险回报比自动计算）→ upload_chart_image 为交易日期上传 K 线图（默认覆盖当日关联；传 append:true 可追加多张不同周期/品种的图）→ get_stats / get_trend / get_insights 复盘。',
  '纪律复盘：get_discipline_review 查看某天已生成的 AI 纪律复盘与逐笔指正，get_discipline_overview 查看近期最严重错误、历史错误档案与 AI 记忆库（适合交易前或连亏后做降温自检）。',
  '权限：读操作需要 read / write / admin 密钥；写操作需要 write 或 admin 密钥，只读密钥调用写工具会返回 isError。'
].join('\n')

export function jsonRpcError(code: number, message: string, id: string | number | null, data?: any): JsonRpcResponse {
  return { jsonrpc: '2.0', error: { code, message, ...(data === undefined ? {} : { data }) }, id }
}

export function jsonRpcResult(result: any, id: string | number | null): JsonRpcResponse {
  return { jsonrpc: '2.0', result, id }
}
