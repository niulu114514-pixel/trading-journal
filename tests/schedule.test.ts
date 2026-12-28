import { describe, expect, it } from 'vitest'
import {
  describeSchedule,
  formatEpochInTz,
  nextCronRun,
  nextIntervalRun,
  nextScheduleRun,
  parseCron,
  validateCron,
  validateInterval,
  validateTimezone,
  zonedTimeToEpoch
} from '../src/lib/schedule'

describe('时区感知 Cron / 间隔 / 单次时间引擎', () => {
  it('validates cron expressions and rejects malformed or out-of-range fields', () => {
    expect(validateCron('* * * * *')).toBeNull()
    expect(validateCron('30 2 * * *')).toBeNull()
    expect(validateCron('*/15 * * * *')).toBeNull()
    expect(validateCron('0 9 * * 1-5')).toBeNull()
    expect(validateCron('0 9 * * MON-FRI')).toBeNull()
    expect(validateCron('0 9 1,15 * *')).toBeNull()

    expect(validateCron('30 2 * *')).toContain('5 段')
    expect(validateCron('99 * * * *')).toContain('超出范围')
    expect(validateCron('*/0 * * * *')).toContain('步长无效')
    expect(validateCron('0 25 * * *')).toContain('超出范围')
    expect(validateCron('0 9 32 * *')).toContain('超出范围')
  })

  it('computes exact next cron runs in timezone (Beijing 02:00 equals old UTC 18:00 cron)', () => {
    const t0 = Math.floor(Date.parse('2026-12-29T01:10:00+08:00') / 1000)
    const next = nextCronRun('30 2 * * *', 'Asia/Shanghai', t0)!
    expect(formatEpochInTz(next, 'Asia/Shanghai')).toBe('2026-12-29 02:30:00')
    // 严格晚于 after：恰好 02:30:00 时再取下一次应是明天
    expect(formatEpochInTz(nextCronRun('30 2 * * *', 'Asia/Shanghai', next)!, 'Asia/Shanghai')).toBe(
      '2026-12-30 02:30:00'
    )

    // 旧定时器 0 18 * * * UTC 与新 0 2 * * * Asia/Shanghai 必须指向同一秒
    const shanghai02 = nextCronRun('0 2 * * *', 'Asia/Shanghai', t0)!
    const utc18 = nextCronRun('0 18 * * *', 'UTC', t0)!
    expect(shanghai02).toBe(utc18)
  })

  it('handles weekday, DOM/DOW Vixie OR semantics and impossible dates fast', () => {
    // 2026-12-28 是周一
    const monday08 = Math.floor(Date.parse('2026-12-28T08:00:00Z') / 1000)
    const nextMon9 = nextCronRun('0 9 * * 1', 'UTC', monday08)!
    expect(formatEpochInTz(nextMon9, 'UTC')).toBe('2026-12-28 09:00:00')

    // DOM=15 且 DOW=1 同时受限时按 Vixie OR：从 12-14 12:00 起下一次是周一 12-14 次日? 12-14 是周一 → 下一个是 12-15（周二 15 号）或下周一？最近的是 12-15
    const fromDec14 = Math.floor(Date.parse('2026-12-14T00:00:00Z') / 1000)
    const nextOr = nextCronRun('0 0 15 * 1', 'UTC', fromDec14)!
    expect(formatEpochInTz(nextOr, 'UTC')).toBe('2026-12-15 00:00:00') // 15 号（DOM 命中）

    // 2 月 31 日永不发生：370 天内找不到返回 null 且快速返回
    const start = Date.now()
    expect(nextCronRun('0 0 31 2 *', 'UTC', monday08)).toBeNull()
    expect(Date.now() - start).toBeLessThan(200)

    // 英文缩写与大小写
    const mon9ByName = nextCronRun('0 9 * * mon', 'UTC', monday08)!
    expect(mon9ByName).toBe(nextMon9)
  })

  it('handles interval (fixed minute/hour and calendar day/week) and once schedules in O(1)', () => {
    const anchor = Math.floor(Date.parse('2026-12-29T10:07:30+08:00') / 1000)
    expect(nextIntervalRun(anchor, 'minute', 30, 'Asia/Shanghai', anchor)).toBe(anchor + 1800)
    expect(nextIntervalRun(anchor, 'minute', 30, 'Asia/Shanghai', anchor + 1799)).toBe(anchor + 1800)
    expect(nextIntervalRun(anchor, 'minute', 30, 'Asia/Shanghai', anchor + 1800)).toBe(anchor + 3600)
    expect(nextIntervalRun(anchor, 'hour', 2, 'Asia/Shanghai', anchor)).toBe(anchor + 7200)

    // 每 1 天按锚点本地墙钟时刻对齐
    const dayNext = nextIntervalRun(anchor, 'day', 1, 'Asia/Shanghai', anchor + 10)!
    expect(formatEpochInTz(dayNext, 'Asia/Shanghai')).toBe('2026-12-30 10:07:30')

    expect(validateInterval('minute', 0)).not.toBeNull()
    expect(validateInterval('month', 1)).not.toBeNull()
    expect(validateTimezone('Not/AZone')).not.toBeNull()
    expect(validateTimezone('Asia/Shanghai')).toBeNull()

    const onceAt = anchor + 3600
    expect(nextScheduleRun({ schedule_type: 'once', run_at: onceAt }, anchor)).toBe(onceAt)
    expect(nextScheduleRun({ schedule_type: 'once', run_at: onceAt }, onceAt)).toBeNull()
  })

  it('produces readable Chinese schedule descriptions', () => {
    expect(describeSchedule({ schedule_type: 'cron', cron_expr: '0 2 * * *', timezone: 'Asia/Shanghai' })).toBe(
      '每天 02:00（北京时间）'
    )
    expect(describeSchedule({ schedule_type: 'cron', cron_expr: '30 9 * * 1-5', timezone: 'Asia/Shanghai' })).toBe(
      '工作日（周一至周五） 09:30（北京时间）'
    )
    expect(describeSchedule({ schedule_type: 'cron', cron_expr: '15 8 * * 1,3,5', timezone: 'Asia/Shanghai' })).toBe(
      '每周一、三、五 08:15（北京时间）'
    )
    expect(describeSchedule({ schedule_type: 'cron', cron_expr: '0 8 15 * *', timezone: 'Asia/Shanghai' })).toBe(
      '每月 15 号 08:00（北京时间）'
    )
    expect(describeSchedule({ schedule_type: 'interval', interval_unit: 'minute', interval_value: 30 })).toBe(
      '每 30 分钟'
    )
    expect(describeSchedule({ schedule_type: 'cron', cron_expr: '*/10 * * * *' })).toBe('每 10 分钟')
    expect(zonedTimeToEpoch(2026, 12, 29, 2, 0, 'Asia/Shanghai')).toBe(
      Math.floor(Date.parse('2026-12-28T18:00:00Z') / 1000)
    )
    const p = parseCron('0 2 * * *')
    expect(p.hours.has(2)).toBe(true)
  })
})

describe('多时间点 Cron 文案补充', () => {
  it('describes every-N-hour and hourly-minute schedules clearly', () => {
    expect(describeSchedule({ schedule_type: 'cron', cron_expr: '0 */2 * * *' })).toBe('每 2 小时（北京时间）')
    expect(describeSchedule({ schedule_type: 'cron', cron_expr: '15 * * * *' })).toBe('每小时第 15 分（北京时间）')
    expect(describeSchedule({ schedule_type: 'cron', cron_expr: '0 8,20 * * *' })).toBe('每天 08:00、20:00（北京时间）')
  })
})
