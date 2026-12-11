import { applyD1Migrations, env, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { MCP_TOOLS, MCP_WRITE_METHODS } from '../src/mcp/catalog';
import { MCP_SERVER_INFO } from '../src/mcp/protocol';
import { journalDateKey, statsPeriodBounds, tradeSummarySql } from '../src/lib/stats';
import { deriveTradeResult, normalizeEntryTime } from '../src/lib/trades';

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    CONFIG_ENCRYPTION_KEY: string;
    SETUP_TOKEN: string;
    TEST_MIGRATIONS: { name: string; queries: string[] }[];
  }
}

type Json = Record<string, any>;

async function mcp(token: string, body: Json): Promise<{ status: number; body: Json }> {
  const response = await SELF.fetch('https://example.com/api/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body })
  });
  return { status: response.status, body: await response.json<Json>() };
}

/** tools/call → structuredContent；isError 时返回错误文本 */
async function call(token: string, name: string, args: Json = {}): Promise<{ isError: boolean; data: Json; text: string }> {
  const { body } = await mcp(token, { method: 'tools/call', params: { name, arguments: args } });
  const result = body.result as Json;
  return { isError: Boolean(result?.isError), data: (result?.structuredContent ?? {}) as Json, text: String(result?.content?.[0]?.text ?? '') };
}

describe('MCP catalog', () => {
  it('derives the write set from the catalog and annotates every tool', () => {
    expect(MCP_TOOLS).toHaveLength(17);
    for (const tool of MCP_TOOLS) {
      expect(tool.title).toBeTruthy();
      expect(tool.desc.length).toBeGreaterThan(10);
      expect(['trades', 'stats', 'rules', 'mindmaps', 'images']).toContain(tool.group);
      expect(MCP_WRITE_METHODS.has(tool.name)).toBe(tool.write);
      if (tool.destructive) expect(tool.write).toBe(true);
      if (tool.inputSchema?.required) {
        for (const key of tool.inputSchema.required as string[]) {
          expect((tool.inputSchema.properties as Record<string, unknown>)[key]).toBeTruthy();
        }
      }
    }
    expect([...MCP_WRITE_METHODS].sort()).toEqual(['add_rule', 'add_trade', 'create_detailed_mindmap', 'delete_trade', 'update_rule', 'update_system', 'update_trade', 'upload_chart_image']);
  });
});

describe('time and period helpers', () => {
  it('normalizes every accepted entry_time shape to Beijing time', () => {
    expect(normalizeEntryTime('2026-10-14')).toBe('2026-10-14');
    expect(normalizeEntryTime('2026-10-14 21:05')).toBe('2026-10-14 21:05');
    expect(normalizeEntryTime('2026-10-14T21:05:30')).toBe('2026-10-14 21:05');
    expect(normalizeEntryTime('2026-10-14T01:30:00Z')).toBe('2026-10-14 09:30');
    expect(normalizeEntryTime('2026-10-14T01:30:00+08:00')).toBe('2026-10-14 01:30');
    expect(normalizeEntryTime(new Date('2026-10-14T16:30:00Z').getTime())).toBe('2026-10-15 00:30');
    expect(normalizeEntryTime('2026-10-14T16:30:00-05:00')).toBe('2026-10-15 05:30');
    expect(normalizeEntryTime('')).toBeNull();
    expect(normalizeEntryTime('not a date')).toBeNull();
    expect(normalizeEntryTime('2026-02-30')).toBeNull();
  });

  it('derives the result from the signed return amount', () => {
    expect(deriveTradeResult(120, undefined)).toEqual({ result: '胜', overridden: false });
    expect(deriveTradeResult(-35.5, '胜')).toEqual({ result: '败', overridden: true });
    expect(deriveTradeResult(0, null)).toEqual({ result: '平', overridden: false });
    expect(deriveTradeResult(null, '败')).toEqual({ result: '败', overridden: false });
    expect(deriveTradeResult(undefined, undefined)).toEqual({ result: null, overridden: false });
  });

  it('computes Beijing-time day/week/month/year windows around an anchor', () => {
    expect(statsPeriodBounds('day', '2026-10-14')).toEqual({ start: '2026-10-14', end: '2026-10-15' });
    // 2026-10-14 是周三 → 周一 10-12 到下周一 10-19
    expect(statsPeriodBounds('week', '2026-10-14')).toEqual({ start: '2026-10-12', end: '2026-10-19' });
    expect(statsPeriodBounds('month', '2026-10-14')).toEqual({ start: '2026-10-01', end: '2026-11-01' });
    expect(statsPeriodBounds('year', '2026-12-31')).toEqual({ start: '2026-01-01', end: '2027-01-01' });
    expect(statsPeriodBounds('quarter', '2026-10-14')).toBeNull();
    expect(statsPeriodBounds('day', '2026-02-30')).toBeNull();
    expect(journalDateKey(new Date('2026-10-14T17:00:00Z'))).toBe('2026-10-15');
    expect(journalDateKey(new Date('2026-10-14T15:59:59Z'))).toBe('2026-10-14');
    expect(tradeSummarySql()).toContain('risk_reward_ratio');
  });
});

describe('MCP tools over JSON-RPC', () => {
  let cookie: string;
  let reader: string;
  let writer: string;

  async function createToken(name: string, permissions: 'read' | 'write'): Promise<string> {
    const created = await SELF.fetch('https://example.com/api/mcp/tokens', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name, permissions })
    });
    expect(created.status).toBe(201);
    return (await created.json<{ token: string }>()).token;
  }

  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM trade_strategy_snapshots'),
      env.DB.prepare('DELETE FROM trades'),
      env.DB.prepare('DELETE FROM trading_systems'),
      env.DB.prepare('DELETE FROM trading_rules'),
      env.DB.prepare('DELETE FROM sessions'),
      env.DB.prepare('DELETE FROM login_attempts'),
      env.DB.prepare('DELETE FROM mcp_tokens'),
      env.DB.prepare('DELETE FROM users')
    ]);
    const setup = await SELF.fetch('https://example.com/api/auth/setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'strong-passphrase', setup_token: 'test-setup-token' })
    });
    cookie = setup.headers.get('set-cookie')?.split(';')[0] || '';
    reader = await createToken('reader', 'read');
    writer = await createToken('writer', 'write');
  });

  it('serves the catalog from one source for tools/list, the session API and the server info', async () => {
    const listed = await mcp(reader, { method: 'tools/list' });
    const tools = listed.body.result.tools as Json[];
    expect(tools.map(tool => tool.name)).toEqual(MCP_TOOLS.map(tool => tool.name));
    expect(tools.find(tool => tool.name === 'delete_trade')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.find(tool => tool.name === 'get_stats')?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    expect(listed.body.result.permissions).toBe('read');

    const init = await mcp(reader, { method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    expect(init.body.result.serverInfo).toEqual(MCP_SERVER_INFO);
    expect(init.body.result.instructions).toContain('北京时间');

    const unauthenticated = await SELF.fetch('https://example.com/api/mcp/tools');
    expect(unauthenticated.status).toBe(401);
    const catalog = await SELF.fetch('https://example.com/api/mcp/tools', { headers: { Cookie: cookie } });
    expect(catalog.status).toBe(200);
    const payload = await catalog.json<{ server: { version: string }; tools: Json[] }>();
    expect(payload.server.version).toBe(MCP_SERVER_INFO.version);
    expect(payload.tools.map(tool => tool.name)).toEqual(MCP_TOOLS.map(tool => tool.name));
    expect(payload.tools.find(tool => tool.name === 'add_trade')?.required).toEqual(['symbol', 'entry_time']);
  });

  it('adds trades with normalized time, derived result and shared validation', async () => {
    const added = await call(writer, 'add_trade', {
      symbol: 'XAUUSD', entry_time: '2026-10-14T01:30:00Z', direction: '多', lots: 0.5,
      entry_price: 2400, exit_price: 2424, return_amount: 120, timeframe: ['5M', '15M', '5M'], notes: '回踩确认后入场'
    });
    expect(added.isError).toBe(false);
    expect(added.data).toMatchObject({ success: true, result: '胜' });
    const id = added.data.id;

    const stored = await env.DB.prepare('SELECT entry_time,result,review,timeframe,risk_reward_ratio FROM trades WHERE id=?').bind(id).first<Json>();
    expect(stored).toMatchObject({ entry_time: '2026-10-14 09:30', result: '胜', review: '回踩确认后入场', timeframe: '5M,15M' });

    const conflicting = await call(writer, 'add_trade', { symbol: 'XAUUSD', entry_time: '2026-10-14 10:00', direction: '空', return_amount: -80, result: '胜' });
    expect(conflicting.data).toMatchObject({ result: '败' });
    expect(conflicting.data.warning).toContain('按金额记为「败」');

    const invalid = await call(writer, 'add_trade', { symbol: 'XAUUSD', entry_time: '昨天下午' });
    expect(invalid.isError).toBe(true);
    expect(invalid.text).toContain('entry_time');
    expect((await call(writer, 'add_trade', { symbol: 'XAUUSD', entry_time: '2026-02-30 10:00' })).isError).toBe(true);

    const tooLong = await call(writer, 'add_trade', { symbol: 'XAUUSD', entry_time: '2026-10-14 10:00', direction: '抄底' });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.text).toContain('direction');

    const detail = await call(reader, 'get_trade', { id });
    expect(detail.data).toMatchObject({ id, effective_rr: 1, strategy_snapshot_locked: 0 });

    const stats = await call(reader, 'get_stats', { period: 'day', anchor: '2026-10-14' });
    expect(stats.data).toMatchObject({ period: 'day', from: '2026-10-14', to: '2026-10-15', total: 2, wins: 1, losses: 1, total_return: 40, win_rate: 50 });
    // 盈亏比 = 盈利单平均幅度 ÷ 亏损单平均幅度；这笔亏损单没有价格 → 没有亏损幅度 → null（与网页看板显示「—」一致）
    expect(stats.data.avg_rr).toBeNull();
    expect(stats.data.rr_count).toBe(1);
    expect(stats.data.profit_factor).toBe(1.5); // 120 / 80
    expect(stats.data.avg_win).toBe(120);
    expect(stats.data.avg_loss).toBe(80);

    const trend = await call(reader, 'get_trend', { granularity: 'day', from: '2026-10-14', to: '2026-10-15', limit: 5 });
    expect(trend.data.series).toHaveLength(1);
    expect(trend.data.series[0]).toMatchObject({ period: '2026-10-14', total: 2, total_return: 40 });

    const listed = await call(reader, 'list_trades', { direction: '多', from: '2026-10-14', to: '2026-10-15' });
    expect(listed.data.total).toBe(1);
    expect(listed.data.trades[0]).toMatchObject({ id, effective_rr: 1, strategy_snapshot_locked: 0 });

    const badRange = await call(reader, 'list_trades', { from: '2026-13-01' });
    expect(badRange.isError).toBe(true);
  });

  it('updates trades partially and keeps result consistent with the amount', async () => {
    const added = await call(writer, 'add_trade', { symbol: 'XAUUSD', entry_time: '2026-10-14 10:00', return_amount: 100 });
    const id = added.data.id;

    const amountOnly = await call(writer, 'update_trade', { id, return_amount: -20 });
    expect(amountOnly.data).toMatchObject({ success: true });
    const row = await env.DB.prepare('SELECT result,return_amount,review FROM trades WHERE id=?').bind(id).first<Json>();
    expect(row).toMatchObject({ result: '败', return_amount: -20, review: null });

    const notes = await call(writer, 'update_trade', { id, notes: '止损过晚', exit_price: 2380 });
    expect(notes.isError).toBe(false);
    const updated = await env.DB.prepare('SELECT review,exit_price FROM trades WHERE id=?').bind(id).first<Json>();
    expect(updated).toMatchObject({ review: '止损过晚', exit_price: 2380 });

    const empty = await call(writer, 'update_trade', { id });
    expect(empty.isError).toBe(true);

    const missing = await call(writer, 'update_trade', { id: 999999, lots: 1 });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('not found');

    const badEntry = await call(writer, 'update_trade', { id, entry_time: 'nope' });
    expect(badEntry.isError).toBe(true);
  });

  it('reports write attempts from a read-only key as isError results through tools/call', async () => {
    const result = await call(reader, 'add_trade', { symbol: 'XAUUSD', entry_time: '2026-10-14 10:00' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('read-only');
    const count = await env.DB.prepare('SELECT COUNT(*) as total FROM trades').first<{ total: number }>();
    expect(count?.total).toBe(0);

    const unknown = await mcp(writer, { method: 'tools/call', params: { name: 'not_a_tool', arguments: {} } });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.code).toBe(-32602);

    // 旧式直调保持 HTTP 403 + -32002 的语义（已有测试覆盖），tools/call 走 isError 结果
    const direct = await mcp(reader, { method: 'add_trade', params: { symbol: 'XAUUSD', entry_time: '2026-10-14 10:00' } });
    expect(direct.status).toBe(403);
  });

  it('returns rules and systems as objects like every other tool', async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO trading_rules (title, category, content, tags, priority) VALUES ('突破入场', '入场规则', '站上日内开盘价后回踩不破', '趋势', 10)"),
      env.DB.prepare("INSERT INTO trading_rules (title, category, content, is_active, priority) VALUES ('单笔止损', '风控规则', '单笔亏损不超过账户的 1%', 0, 5)"),
      env.DB.prepare("INSERT INTO trading_systems (name, category, status) VALUES ('趋势跟踪', '交易系统', 'active')"),
      env.DB.prepare("INSERT INTO trading_systems (name, category, status) VALUES ('区间震荡', '交易系统', 'draft')"),
      env.DB.prepare("INSERT INTO trading_systems (name, category, status, is_template) VALUES ('空白模板', '交易系统', 'active', 1)")
    ]);
    const system = await env.DB.prepare("SELECT id FROM trading_systems WHERE name = '趋势跟踪'").first<{ id: number }>();
    if (!system) throw new Error('seed system missing');
    await env.DB.prepare("INSERT INTO trading_system_nodes (system_id, title, content, node_type) VALUES (?, '趋势跟踪', '根节点说明', 'root')").bind(system.id).run();
    await call(writer, 'add_trade', { symbol: 'XAUUSD', entry_time: '2026-10-14 10:00', trading_system_id: system.id });

    // 客户端统一把结果解析成 Map：任何工具的顶层都不能是数组，否则会抛
    // “List<dynamic> is not a subtype of Map<String, dynamic>”。
    for (const [name, key] of [['list_rules', 'rules'], ['list_systems', 'systems'], ['list_trades', 'trades'], ['list_images', 'images']] as const) {
      const listed = await call(reader, name);
      expect(listed.isError).toBe(false);
      expect(Array.isArray(listed.data)).toBe(false);
      expect(Array.isArray(listed.data[key])).toBe(true);
      expect(listed.data.total).toBe(listed.data[key].length);
      // content 文本与 structuredContent 是同一份数据。
      expect(JSON.parse(listed.text)).toEqual(listed.data);
    }

    const rules = await call(reader, 'list_rules');
    expect(rules.data.rules.map((item: Json) => item.title)).toEqual(['突破入场', '单笔止损']);
    const inactive = await call(reader, 'list_rules', { category: '风控规则', active: false });
    expect(inactive.data).toMatchObject({ total: 1 });
    expect(inactive.data.rules[0].title).toBe('单笔止损');

    // active → draft，不含模板；带节点数与关联交易数。
    const systems = await call(reader, 'list_systems');
    expect(systems.data.systems.map((item: Json) => item.name)).toEqual(['趋势跟踪', '区间震荡']);
    expect(systems.data.systems[0]).toMatchObject({ node_count: 1, trade_count: 1 });
    const drafts = await call(reader, 'list_systems', { status: 'draft' });
    expect(drafts.data).toMatchObject({ total: 1 });
    expect(drafts.data.systems[0].name).toBe('区间震荡');
  });
});
