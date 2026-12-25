import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import type { WorkflowStep } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  EXPORT_TTL_MS,
  exportDownloadResponse,
  pruneExpiredExports,
  readExportMeta,
  readExportStatus,
  runBackupExport
} from '../src/services/backup-export'
import { crc32 } from '../src/lib/zip'

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    CONFIG_ENCRYPTION_KEY: string
    SETUP_TOKEN: string
    TEST_MIGRATIONS: { name: string; queries: string[] }[]
  }
}

// 不启动真实 Workflow：按顺序直接执行每一步的回调。
const step = { do: (_name: string, _options: unknown, run: () => unknown) => run() } as unknown as WorkflowStep
const backupId = 'export-test'
const jobId = '0d7f2c4e-1111-4222-8333-444455556666'
const encoder = new TextEncoder()
const png = encoder.encode('PNG-BYTES-1')
const jpeg = encoder.encode('JPEG-BYTES-22')
const users = [{ id: 1, username: 'owner', password_hash: 'secret-hash' }]
const trades = [
  { id: 1, symbol: 'XAUUSD', return_amount: 120.5 },
  { id: 2, symbol: 'EURUSD', return_amount: -35 }
]

type ParsedEntry = {
  name: string
  method: number
  crc: number
  size: number
  data: Uint8Array
  time: number
  date: number
}

/** 测试用的最小 ZIP 读取器：独立于写入实现，按规范逐项核对签名、偏移与目录。 */
function parseZip(bytes: Uint8Array): ParsedEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const eocd = bytes.length - 22
  if (view.getUint32(eocd, true) !== 0x06054b50) throw new Error('EOCD 签名缺失')
  const count = view.getUint16(eocd + 10, true)
  const directorySize = view.getUint32(eocd + 12, true)
  const directoryOffset = view.getUint32(eocd + 16, true)
  if (view.getUint16(eocd + 4, true) !== 0 || view.getUint16(eocd + 6, true) !== 0) throw new Error('不应出现分卷')
  if (directoryOffset + directorySize !== eocd) throw new Error('中央目录必须紧邻结束记录')
  const entries: ParsedEntry[] = []
  let cursor = directoryOffset
  for (let index = 0; index < count; index++) {
    if (view.getUint32(cursor, true) !== 0x02014b50) throw new Error('中央目录条目签名缺失')
    const method = view.getUint16(cursor + 10, true)
    const crc = view.getUint32(cursor + 16, true)
    const compressed = view.getUint32(cursor + 20, true)
    const size = view.getUint32(cursor + 24, true)
    const nameLength = view.getUint16(cursor + 28, true)
    const extraLength = view.getUint16(cursor + 30, true)
    const commentLength = view.getUint16(cursor + 32, true)
    const localOffset = view.getUint32(cursor + 42, true)
    const time = view.getUint16(cursor + 12, true),
      date = view.getUint16(cursor + 14, true)
    if (view.getUint16(localOffset + 10, true) !== time || view.getUint16(localOffset + 12, true) !== date) {
      throw new Error(
        `中央目录与本地头的修改时间不一致：${new TextDecoder().decode(bytes.slice(cursor + 46, cursor + 46 + nameLength))}`
      )
    }
    const name = new TextDecoder().decode(bytes.slice(cursor + 46, cursor + 46 + nameLength))
    if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error(`本地文件头签名缺失：${name}`)
    if (view.getUint32(localOffset + 14, true) !== crc) throw new Error(`本地头与中央目录的 CRC 不一致：${name}`)
    const start = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true)
    entries.push({ name, method, crc, size, data: bytes.slice(start, start + compressed), time, date })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  if (cursor !== eocd) throw new Error('中央目录大小与条目总数不一致')
  return entries
}

async function inflate(entry: ParsedEntry): Promise<Uint8Array> {
  if (entry.method === 0) return entry.data
  if (entry.method !== 8) throw new Error(`未知的压缩方法：${entry.method}`)
  const stream = new Blob([entry.data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function extractAll(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>()
  for (const entry of parseZip(bytes)) {
    const content = await inflate(entry)
    if (crc32(content) !== entry.crc) throw new Error(`CRC 校验失败：${entry.name}`)
    if (content.length !== entry.size) throw new Error(`解压后大小不一致：${entry.name}`)
    files.set(entry.name, content)
  }
  return files
}

async function clearBucket() {
  const listed = await env.BUCKET.list({ prefix: '__' })
  if (listed.objects.length) await env.BUCKET.delete(listed.objects.map((object) => object.key))
}

async function registerBackupRow() {
  await env.DB.prepare(
    "INSERT INTO backups(id,label,status,manifest_key,table_count,row_count,object_count,total_size,completed_at) VALUES(?,?, 'completed',?,?,1,2,100,datetime('now'))"
  )
    .bind(backupId, '导出测试备份', `__backups/${backupId}/manifest.json`, 2)
    .run()
}

/** 当前格式（v4）：表数据与对象池分块存放，manifest 只记录位置。 */
async function seedChunkedBackup() {
  const root = `__backups/${backupId}`
  const objects = [
    {
      key: 'charts/2026/截图 01.png',
      backup_key: '__backups/objects/aaaa-11',
      size: png.length,
      etag: 'aaaa',
      uploaded: '2026-12-01T00:00:00.000Z'
    },
    {
      key: '/charts/telegram/1.jpg',
      backup_key: '__backups/objects/bbbb-18',
      size: jpeg.length,
      etag: 'bbbb',
      uploaded: '2026-12-01T00:00:00.000Z',
      image_id: 7,
      storage: 'tg'
    }
  ]
  await env.BUCKET.put(`${root}/tables/users-0.json`, JSON.stringify(users))
  await env.BUCKET.put(`${root}/tables/trades-0.json`, JSON.stringify(trades))
  await env.BUCKET.put('__backups/objects/aaaa-11', png)
  await env.BUCKET.put('__backups/objects/bbbb-18', jpeg)
  await env.BUCKET.put(`${root}/object-pages/0.json`, JSON.stringify(objects))
  const manifest = {
    format: 'trading-journal-full-backup',
    version: 4,
    id: backupId,
    label: '导出测试备份',
    created_at: '2026-12-01T00:00:00.000Z',
    table_chunks: [
      { table: 'users', key: `${root}/tables/users-0.json`, row_count: 1, byte_size: JSON.stringify(users).length },
      { table: 'trades', key: `${root}/tables/trades-0.json`, row_count: 2, byte_size: JSON.stringify(trades).length }
    ],
    object_chunks: [{ key: `${root}/object-pages/0.json`, object_count: 2, total_size: 29, reused_object_count: 0 }],
    table_count: 16,
    row_count: 3,
    object_count: 2,
    reused_object_count: 0,
    total_size: 100
  }
  await env.BUCKET.put(`${root}/manifest.json`, JSON.stringify(manifest))
  await registerBackupRow()
}

/** 旧格式（v3）：全部表数据和对象清单内联在 manifest 里。 */
async function seedLegacyBackup() {
  const manifest = {
    format: 'trading-journal-full-backup',
    version: 3,
    id: backupId,
    label: '导出测试备份',
    created_at: '2026-12-01T00:00:00.000Z',
    tables: { users, trades },
    objects: [
      {
        key: 'charts/old.png',
        backup_key: '__backups/objects/aaaa-11',
        size: png.length,
        etag: 'aaaa',
        uploaded: '2026-12-01T00:00:00.000Z'
      }
    ]
  }
  await env.BUCKET.put(`__backups/${backupId}/manifest.json`, JSON.stringify(manifest))
  await env.BUCKET.put('__backups/objects/aaaa-11', png)
  await registerBackupRow()
}

async function setupOwner(): Promise<string> {
  const response = await SELF.fetch('https://example.com/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'strong-passphrase', setup_token: 'test-setup-token' })
  })
  expect(response.status).toBe(201)
  return response.headers.get('set-cookie')?.split(';')[0] || ''
}

async function download(cookie: string) {
  const response = await SELF.fetch(`https://example.com/api/backups/${backupId}/export/download?job=${jobId}`, {
    headers: { Cookie: cookie }
  })
  return { response, bytes: new Uint8Array(await response.arrayBuffer()) }
}

describe('备份导出到本地', () => {
  let cookie = ''
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
    // 同一文件内的测试共享存储：清掉上一次创建的账号，才能重新初始化。
    await env.DB.batch([
      env.DB.prepare('DELETE FROM backups'),
      env.DB.prepare('DELETE FROM sessions'),
      env.DB.prepare('DELETE FROM login_attempts'),
      env.DB.prepare('DELETE FROM users')
    ])
    await clearBucket()
    cookie = await setupOwner()
  })

  it('CRC-32 实现符合标准测试向量', () => {
    expect(crc32(encoder.encode('123456789')).toString(16)).toBe('cbf43926')
  })

  it('把 v4 备份打包成结构正确、可完整解压的 ZIP', async () => {
    await seedChunkedBackup()
    const before = new Date()
    const result = await runBackupExport(env, step, backupId, jobId)
    const after = new Date()
    expect(result.ok).toBe(true)
    expect(result.entries).toBe(7)
    // 文件名 = 导出时间 + 备份日期（北京时间）。备份日期独立地用 Intl 从数据库记录算出，不依赖被测代码。
    const row = (await env.DB.prepare('SELECT created_at FROM backups WHERE id=?')
      .bind(backupId)
      .first<{ created_at: string }>())!
    const [backupMonth, backupDay, backupYear] = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    })
      .format(new Date(`${row.created_at.replace(' ', 'T')}Z`))
      .split('/')
    const backupDate = `${backupYear}${backupMonth}${backupDay}`
    expect(result.filename).toMatch(/^trading-journal-\d{12}-backup-\d{8}\.zip$/)
    expect(result.filename.endsWith(`-backup-${backupDate}.zip`)).toBe(true)

    const { response, bytes } = await download(cookie)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/zip')
    expect(response.headers.get('content-disposition')).toBe(`attachment; filename="${result.filename}"`)
    expect(response.headers.get('content-length')).toBe(String(bytes.length))
    expect(bytes.length).toBe(result.size)

    const files = await extractAll(bytes)
    expect([...files.keys()]).toEqual([
      'README.txt',
      'manifest.json',
      'tables/users-0.json',
      'tables/trades-0.json',
      'objects/charts/2026/截图 01.png',
      'objects/charts/telegram/1.jpg',
      'export-info.json'
    ])
    // 文件内容逐字节一致；文本条目经过压缩，图片保持原样。
    expect(files.get('objects/charts/2026/截图 01.png')).toEqual(png)
    expect(files.get('objects/charts/telegram/1.jpg')).toEqual(jpeg)
    expect(JSON.parse(new TextDecoder().decode(files.get('tables/trades-0.json')))).toEqual(trades)
    expect(files.get('manifest.json')).toEqual(
      new TextEncoder().encode(await (await env.BUCKET.get(`__backups/${backupId}/manifest.json`))!.text())
    )
    expect(new TextDecoder().decode(files.get('README.txt'))).toContain(backupId)
    const info = JSON.parse(new TextDecoder().decode(files.get('export-info.json')))
    expect(info.format).toBe('trading-journal-zip-export')
    expect(info.manifest_version).toBe(4)
    expect(info.files).toHaveLength(6)
    expect(info.files.find((file: any) => file.path === 'objects/charts/2026/截图 01.png').crc32).toBe(
      crc32(png).toString(16).padStart(8, '0')
    )

    // 修改时间写进了中央目录（列表工具读这里），且是导出当天的日期（DOS 格式：年-1980 / 月 / 日）。
    for (const entry of parseZip(bytes)) {
      const day = entry.date & 31,
        month = (entry.date >> 5) & 15,
        year = 1980 + (entry.date >> 9)
      const stamp = (at: Date) => `${at.getUTCFullYear()}-${at.getUTCMonth() + 1}-${at.getUTCDate()}`
      expect([stamp(before), stamp(after)]).toContain(`${year}-${month}-${day}`)
    }
    // 中间文件在收尾时清理，只保留分块、清单与进度。
    const remaining = (await env.BUCKET.list({ prefix: '__exports/' })).objects.map((object) => object.key)
    expect(remaining.some((key) => key.includes('/cd/') || key.includes('/inline/'))).toBe(false)
    expect(remaining).toContain(`__exports/${jobId}/parts/0`)
  })

  it('旧版（v3）内联清单同样能导出', async () => {
    await seedLegacyBackup()
    const result = await runBackupExport(env, step, backupId, jobId)
    expect(result.ok).toBe(true)
    const files = await extractAll((await download(cookie)).bytes)
    expect(JSON.parse(new TextDecoder().decode(files.get('tables/trades.json')))).toEqual(trades)
    expect(JSON.parse(new TextDecoder().decode(files.get('tables/users.json')))).toEqual(users)
    expect(files.get('objects/charts/old.png')).toEqual(png)
  })

  it('状态接口：进行中有进度、完成后给出下载地址、过期后拒绝', async () => {
    await seedChunkedBackup()
    const statusUrl = `https://example.com/api/backups/${backupId}/export?job=${jobId}`
    // 任务不存在：测试环境没有 Workflow 绑定，同样按不存在处理。
    const missing = await SELF.fetch(statusUrl, { headers: { Cookie: cookie } })
    expect(missing.status).toBe(404)
    expect((await SELF.fetch(`${statusUrl}000`, { headers: { Cookie: cookie } })).status).toBe(404)

    await env.BUCKET.put(`__exports/${jobId}/progress.json`, JSON.stringify({ done: 1, total: 7 }))
    const running = await (await SELF.fetch(statusUrl, { headers: { Cookie: cookie } })).json()
    expect(running).toEqual({ status: 'running', progress: { done: 1, total: 7 } })

    await runBackupExport(env, step, backupId, jobId)
    const complete = await (await SELF.fetch(statusUrl, { headers: { Cookie: cookie } })).json()
    expect(complete.status).toBe('complete')
    expect(complete.result.download_url).toBe(`/api/backups/${backupId}/export/download?job=${jobId}`)
    expect(complete.result.size).toBeGreaterThan(0)
    // 下载接口与会话保护：未登录不能拿文件。
    const anonymous = await SELF.fetch(`https://example.com${complete.result.download_url}`)
    expect(anonymous.status).toBe(401)

    const meta = (await readExportMeta(env, backupId, jobId))!
    await env.BUCKET.put(
      `__exports/${jobId}/meta.json`,
      JSON.stringify({ ...meta, expires_at: '2000-01-01T00:00:00.000Z' })
    )
    expect(await readExportStatus(env, backupId, jobId)).toEqual({ status: 'expired' })
    expect((await download(cookie)).response.status).toBe(410)
  })

  it('备份缺文件或未完成时失败并给出原因，不产出半个包', async () => {
    await seedChunkedBackup()
    await env.BUCKET.delete('__backups/objects/bbbb-18')
    const broken = await runBackupExport(env, step, backupId, jobId)
    expect(broken.ok).toBe(false)
    expect(broken.error).toContain('备份文件缺失')
    expect(await readExportStatus(env, backupId, jobId)).toEqual({ status: 'failed', error: broken.error })
    expect(await readExportMeta(env, backupId, jobId)).toBeNull()

    const absent = await runBackupExport(env, step, 'not-exist', jobId)
    expect(absent).toEqual({ ok: false, error: '备份不存在或尚未完成' })

    const missing = await SELF.fetch('https://example.com/api/backups/no-such-backup/export', {
      method: 'POST',
      headers: { Cookie: cookie }
    })
    expect(missing.status).toBe(404)
    // 未登录不能触发导出。
    const anonymous = await SELF.fetch(`https://example.com/api/backups/${backupId}/export`, { method: 'POST' })
    expect(anonymous.status).toBe(401)
  })

  it('导出包到期后被清理；未到期的不动', async () => {
    await seedChunkedBackup()
    await runBackupExport(env, step, backupId, jobId)
    expect(await pruneExpiredExports(env)).toBe(0)
    expect(await pruneExpiredExports(env, EXPORT_TTL_MS)).toBe(0)
    // 负的保留期 → 截止时间在未来 → 全部视为过期。
    expect(await pruneExpiredExports(env, -1000)).toBeGreaterThan(0)
    expect((await env.BUCKET.list({ prefix: '__exports/' })).objects).toHaveLength(0)
    expect(await readExportMeta(env, backupId, jobId)).toBeNull()
  })

  it('未命名备份的默认标签使用北京时间的日期', async () => {
    const stamp = (at: Date) => {
      const [month, day, year] = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      })
        .format(at)
        .split('/')
      return `${year}/${month}/${day}`
    }
    const before = new Date()
    // 测试环境没有 Workflow 绑定：后台任务启动失败并返回 500，但备份记录已写入，足以核对默认标签。
    const response = await SELF.fetch('https://example.com/api/backups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: '{}'
    })
    const after = new Date()
    expect(response.status).toBe(500)
    const row = await env.DB.prepare(
      "SELECT label FROM backups WHERE status='failed' ORDER BY rowid DESC LIMIT 1"
    ).first<{ label: string }>()
    expect([`完整备份 ${stamp(before)}`, `完整备份 ${stamp(after)}`]).toContain(row?.label)
  })

  it('下载时任何一块缺失都会中断流，而不是给出截断的文件', async () => {
    await seedChunkedBackup()
    await runBackupExport(env, step, backupId, jobId)
    const meta = (await readExportMeta(env, backupId, jobId))!
    await env.BUCKET.delete(`__exports/${jobId}/parts/0`)
    const response = exportDownloadResponse(env, jobId, meta)
    await expect(new Response(response.body).text()).rejects.toThrow('导出包数据缺失')
  })
})
