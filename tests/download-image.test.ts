import { afterEach, describe, expect, it, vi } from 'vitest'
import { exportPixelRatio } from '../frontend/src/lib/download-image'
import {
  ALL_EXPORT_BLOCKS,
  ExportTimeoutError,
  buildMonthList,
  currentMonthKey,
  defaultBlocksForKind,
  isDashboardImageKind,
  isStaleChunkError,
  monthLabel,
  parseDashboardBlocks,
  runWithTimeout
} from '../frontend/src/lib/dashboard-export'

describe('dashboard image export helpers', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('recognizes export kinds', () => {
    for (const kind of ['equity', 'calendar', 'custom', 'all']) expect(isDashboardImageKind(kind)).toBe(true)
    for (const value of ['', 'rules', null, undefined, 1]) expect(isDashboardImageKind(value)).toBe(false)
  })

  it('parses multi-select export blocks in a stable order', () => {
    expect(parseDashboardBlocks('calendar,equity,bad,equity')).toEqual(['equity', 'calendar'])
    expect(parseDashboardBlocks(['symbols', 'overview', 'insights'])).toEqual(['overview', 'symbols', 'insights'])
    expect(parseDashboardBlocks('')).toEqual([])
    expect(defaultBlocksForKind('equity')).toEqual(['equity'])
    expect(defaultBlocksForKind('calendar')).toEqual(['calendar'])
    expect(defaultBlocksForKind('custom')).toEqual(ALL_EXPORT_BLOCKS)
    expect(defaultBlocksForKind('all')).toEqual([])
  })

  it('labels months and derives the current month key', () => {
    expect(currentMonthKey(new Date(2026, 11, 25))).toBe('2026-12')
    expect(currentMonthKey(new Date(2027, 0, 3))).toBe('2027-01')
    expect(monthLabel('2026-08')).toBe('2026年8月')
    expect(monthLabel('2027-01')).toBe('2027年1月')
  })

  it('lists at least the last 12 months newest first and stops at the earliest data month', () => {
    const now = new Date(2026, 11, 25)
    expect(buildMonthList('', now)).toEqual([
      '2026-12',
      '2026-11',
      '2026-10',
      '2026-09',
      '2026-08',
      '2026-07',
      '2026-06',
      '2026-05',
      '2026-04',
      '2026-03',
      '2026-02',
      '2026-01'
    ])
    // 本月有数据但历史很短：仍给出近 12 个月可选。
    expect(buildMonthList('2026-11', now)).toHaveLength(12)
    // 更早的数据（超过 12 个月）一直列到最早月份。
    const long = buildMonthList('2025-10', now)
    expect(long[0]).toBe('2026-12')
    expect(long[long.length - 1]).toBe('2025-10')
    expect(long).toHaveLength(15)
    // 非法或未来月份忽略，退回默认 12 个月。
    expect(buildMonthList('2027-01', now)).toHaveLength(12)
    expect(buildMonthList('bad', now)).toHaveLength(12)
    // 跨年回溯正确。
    expect(buildMonthList('', new Date(2026, 1, 10)).slice(-2)).toEqual(['2025-04', '2025-03'])
  })

  it('rejects an export that exceeds the timeout and signals cancellation', async () => {
    vi.useFakeTimers()
    const onTimeout = vi.fn()
    const task = new Promise<never>(() => {})
    const result = runWithTimeout(task, 20_000, onTimeout)
    const assertion = expect(result).rejects.toBeInstanceOf(ExportTimeoutError)
    await vi.advanceTimersByTimeAsync(19_999)
    expect(onTimeout).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    await assertion
  })

  it('resolves or rejects normally when the export finishes before the timeout', async () => {
    vi.useFakeTimers()
    const onTimeout = vi.fn()
    await expect(runWithTimeout(Promise.resolve('ok'), 5_000, onTimeout)).resolves.toBe('ok')
    await expect(runWithTimeout(Promise.reject(new Error('生成失败')), 5_000, onTimeout)).rejects.toThrow('生成失败')
    await vi.advanceTimersByTimeAsync(5_001)
    expect(onTimeout).not.toHaveBeenCalled()
  })

  it('computes HD export ratio with canvas-safe caps', () => {
    expect(exportPixelRatio(1440, 500)).toBe(3)
    expect(exportPixelRatio(390, 1200)).toBe(3)
    // 超长图按 24MP 上限降档
    expect(exportPixelRatio(1440, 5000)).toBe(1.75)
    // 单边过长同样降档
    expect(exportPixelRatio(600, 8000)).toBe(1.75)
    expect(exportPixelRatio(0, 100)).toBe(3)
  })

  it('detects stale chunk loading failures', () => {
    expect(isStaleChunkError(new Error('Failed to fetch dynamically imported module: https://x/assets/a.js'))).toBe(
      true
    )
    expect(isStaleChunkError(new Error('error loading dynamically imported module: https://x/a.js'))).toBe(true)
    expect(isStaleChunkError(new Error('Importing a module script failed.'))).toBe(true)
    expect(isStaleChunkError(new Error('生成图片超时，请重试'))).toBe(false)
    expect(isStaleChunkError(null)).toBe(false)
  })
})
