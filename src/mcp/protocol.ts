export interface JsonRpcRequest {
  jsonrpc: string;
  method: string;
  params?: any;
  id: string | number | null;
}

export interface JsonRpcResponse {
  jsonrpc: string;
  result?: any;
  error?: { code: number; message: string; data?: any };
  id: string | number | null;
}

export type McpPermission = 'read' | 'write' | 'admin';

export const MCP_MODERN_VERSION = '2026-07-28';
export const MCP_LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const MCP_SUPPORTED_VERSIONS = [MCP_MODERN_VERSION, ...MCP_LEGACY_VERSIONS];
export const MCP_SERVER_INFO = { name: 'trading-journal-mcp', version: '2.4.1' };
export const MCP_INSTRUCTIONS = [
  '用于管理交易日志、统计、交易规则、脑图和每日 K 线截图。',
  '时间口径：所有日期按北京时间（Asia/Shanghai）理解；entry_time 推荐 YYYY-MM-DD HH:mm，也接受 ISO 8601 / 时间戳，服务端会自动归一化。',
  '统计口径：get_stats / get_trend 与网页看板完全一致——avg_rr 为盈亏比（盈利单平均幅度 ÷ 亏损单平均幅度，无盈利或亏损单时为 null），profit_factor 为总盈利 ÷ 总亏损。',
  '常用流程：add_trade 记录交易（传 return_amount 时 result 自动推导；传开/平仓价时风险回报比自动计算；传 trading_system_id 时锁定脑图快照）→ upload_chart_image 为交易日期上传一张全天走势图（同一天全部交易共用）→ get_stats / get_trend 复盘。',
  '创建完整脑图使用 create_detailed_mindmap（ref / parent_ref 建层级），改元数据用 update_system。',
  '权限：读操作需要 read / write / admin 密钥；写操作需要 write 或 admin 密钥，只读密钥调用写工具会返回 isError。'
].join('\n');

export function jsonRpcError(
  code: number,
  message: string,
  id: string | number | null,
  data?: any
): JsonRpcResponse {
  return { jsonrpc: '2.0', error: { code, message, ...(data === undefined ? {} : { data }) }, id };
}

export function jsonRpcResult(result: any, id: string | number | null): JsonRpcResponse {
  return { jsonrpc: '2.0', result, id };
}
