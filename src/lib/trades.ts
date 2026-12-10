import { isValidDateKey, journalDateTimeKey } from './stats';

export function normalizeTradeTimeframes(value: unknown, fallback = ''): string {
  const items = (Array.isArray(value) ? value : String(value ?? '').split(/[,，]/))
    .map(item => String(item).trim())
    .filter(Boolean);
  return [...new Set(items)].join(',') || fallback;
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 把 entry_time 统一成北京时间、不带时区后缀的文本：`YYYY-MM-DD HH:mm`（或纯日期 `YYYY-MM-DD`）。
 * 数据库里一直存的就是这种格式，日历、周线分组、月统计都直接截取前 7/10 位，所以 MCP 传进来的
 * ISO 字符串（带 Z / +08:00）、时间戳、中文写法都要先归一化，否则会落进错误的日期/月份。
 * 无法识别的输入返回 null，由调用方决定报错还是忽略。
 */
export function normalizeEntryTime(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    const ms = value > 1e12 ? value : value * 1000;
    return Number.isFinite(ms) ? journalDateTimeKey(new Date(ms)) : null;
  }
  const text = String(value).trim();
  if (!text) return null;
  if (DATE_KEY.test(text)) {
    // 必须是真实存在的日历日期（JS Date 会把 02-30 滚成 03-02，所以不能靠它判断）。
    return isValidDateKey(text) ? text : null;
  }
  const localDateTime = text.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (localDateTime) {
    // 数据库一直存的是不带时区的北京时间文本，所以原样识别、只统一分隔符，不做时区换算。
    const [, day, hour, minute, second] = localDateTime;
    const validClock = Number(hour) < 24 && Number(minute) < 60 && (second === undefined || Number(second) < 60);
    return isValidDateKey(day) && validClock ? `${day} ${hour}:${minute}` : null;
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : journalDateTimeKey(parsed);
}

/**
 * result 字段由 return_amount 推导：>0 胜、<0 败、=0 平；return_amount 为空时保留用户填写的值。
 * 用户显式传入的 result 若与金额矛盾（例如金额为负却标“胜”），以金额为准并在响应里提示。
 */
export function deriveTradeResult(returnAmount: unknown, explicit: unknown): { result: '胜' | '败' | '平' | null; overridden: boolean } {
  if (typeof returnAmount === 'number' && Number.isFinite(returnAmount)) {
    const derived: '胜' | '败' | '平' = returnAmount > 0 ? '胜' : returnAmount < 0 ? '败' : '平';
    return { result: derived, overridden: explicit !== undefined && explicit !== null && explicit !== derived };
  }
  if (explicit === '胜' || explicit === '败' || explicit === '平') return { result: explicit, overridden: false };
  return { result: null, overridden: false };
}
