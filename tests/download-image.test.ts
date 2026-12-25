import { describe, expect, it } from 'vitest';
import { buildMonthList, currentMonthKey, isDashboardImageKind, monthLabel } from '../frontend/src/lib/download-image';

describe('dashboard image export helpers', () => {
  it('recognizes export kinds', () => {
    for (const kind of ['equity', 'calendar', 'all']) expect(isDashboardImageKind(kind)).toBe(true);
    for (const value of ['', 'rules', null, undefined, 1]) expect(isDashboardImageKind(value)).toBe(false);
  });

  it('labels months and derives the current month key', () => {
    expect(currentMonthKey(new Date(2026, 11, 25))).toBe('2026-12');
    expect(currentMonthKey(new Date(2027, 0, 3))).toBe('2027-01');
    expect(monthLabel('2026-08')).toBe('2026年8月');
    expect(monthLabel('2027-01')).toBe('2027年1月');
  });

  it('lists at least the last 12 months newest first and stops at the earliest data month', () => {
    const now = new Date(2026, 11, 25);
    expect(buildMonthList('', now)).toEqual([
      '2026-12', '2026-11', '2026-10', '2026-09', '2026-08', '2026-07',
      '2026-06', '2026-05', '2026-04', '2026-03', '2026-02', '2026-01'
    ]);
    // 本月有数据但历史很短：仍给出近 12 个月可选。
    expect(buildMonthList('2026-11', now)).toHaveLength(12);
    // 更早的数据（超过 12 个月）一直列到最早月份。
    const long = buildMonthList('2025-10', now);
    expect(long[0]).toBe('2026-12');
    expect(long[long.length - 1]).toBe('2025-10');
    expect(long).toHaveLength(15);
    // 非法或未来月份忽略，退回默认 12 个月。
    expect(buildMonthList('2027-01', now)).toHaveLength(12);
    expect(buildMonthList('bad', now)).toHaveLength(12);
    // 跨年回溯正确。
    expect(buildMonthList('', new Date(2026, 1, 10)).slice(-2)).toEqual(['2025-04', '2025-03']);
  });
});
