import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import type { WorkflowStep } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { restoreChunkedBackupWithSteps } from '../src/index'
import { exportDownloadResponse, readExportMeta, runBackupExport } from '../src/services/backup-export'
import {
  IMPORT_PART_BYTES,
  IMPORT_TTL_MS,
  classifyImportPath,
  importPartLength,
  normalizeZipEntryName,
  planImportUpload,
  pruneExpiredImports,
  readImportStatus,
  runBackupImport,
  startImportUpload
} from '../src/services/backup-import'
import { concatBytes, crc32 } from '../src/lib/zip'
import { BACKUP_TABLES, omitLegacyColumns } from '../src/lib/backup-format'

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    CONFIG_ENCRYPTION_KEY: string
    SETUP_TOKEN: string
    TEST_MIGRATIONS: { name: string; queries: string[] }[]
  }
}

// 不启动真实 Workflow：按顺序直接执行每一步的回调（兼容带配置和不带配置两种调用方式）。
const step = {
  do: (_name: string, configOrRun: unknown, run?: () => unknown) =>
    (typeof configOrRun === 'function' ? configOrRun : run!)()
} as unknown as WorkflowStep
const sourceId = 'import-source'
const exportJob = '0d7f2c4e-2222-4222-8333-444455556666'
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const png = encoder.encode('PNG-BYTES-1')
const jpeg = encoder.encode('JPEG-BYTES-22')
const users = [
  { id: 1, username: 'owner', password_hash: 'pbkdf2$100000$abcdef', salt: 'salt', created_at: '2026-12-01 00:00:00' }
]
const trades = [
  { id: 1, symbol: 'XAUUSD', return_amount: 120.5 },
  { id: 2, symbol: 'EURUSD', return_amount: -35 }
]
// mime_type 故意与文件扩展名不一致：导入后的文件类型必须来自图片记录，而不是靠扩展名猜。
const images = [
  {
    id: 1,
    key: 'charts/2026-12-01/abc.png',
    storage: 'r2',
    filename: 'a.png',
    mime_type: 'image/gif',
    size: png.length
  },
  { id: 7, key: 'TG-FILE-ID', storage: 'tg', filename: 'b.jpg', mime_type: 'image/png', size: jpeg.length }
]
const sourceObjects = [
  {
    key: 'charts/2026-12-01/abc.png',
    backup_key: '__backups/objects/aaaa-11',
    size: png.length,
    etag: 'aaaa',
    uploaded: '2026-12-01T00:00:00.000Z'
  },
  {
    key: 'charts/telegram/7.jpg',
    backup_key: '__backups/objects/bbbb-18',
    size: jpeg.length,
    etag: 'bbbb',
    uploaded: '2026-12-01T00:00:00.000Z',
    image_id: 7,
    storage: 'tg'
  }
]

type RawEntry = {
  name: string
  method: number
  crc: number
  size: number
  packed: number
  data: Uint8Array
  dataOffset: number
}

/** 测试用的最小 ZIP 读取器：独立于被测实现，按规范逐项核对签名、偏移与目录。 */
function parseZip(bytes: Uint8Array): RawEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let end = -1
  for (let position = bytes.length - 22; position >= 0; position--) {
    if (view.getUint32(position, true) !== 0x06054b50) continue
    if (view.getUint16(position + 20, true) === bytes.length - position - 22) {
      end = position
      break
    }
  }
  if (end < 0) throw new Error('EOCD 签名缺失')
  const count = view.getUint16(end + 10, true)
  const entries: RawEntry[] = []
  let cursor = view.getUint32(end + 16, true)
  for (let index = 0; index < count; index++) {
    if (view.getUint32(cursor, true) !== 0x02014b50) throw new Error('中央目录条目签名缺失')
    const nameLength = view.getUint16(cursor + 28, true)
    const name = decoder.decode(bytes.slice(cursor + 46, cursor + 46 + nameLength))
    const local = view.getUint32(cursor + 42, true)
    if (view.getUint32(local, true) !== 0x04034b50) throw new Error(`本地文件头签名缺失：${name}`)
    const dataOffset = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true)
    const packed = view.getUint32(cursor + 20, true)
    entries.push({
      name,
      method: view.getUint16(cursor + 10, true),
      crc: view.getUint32(cursor + 16, true),
      size: view.getUint32(cursor + 24, true),
      packed,
      data: bytes.slice(dataOffset, dataOffset + packed),
      dataOffset
    })
    cursor += 46 + nameLength + view.getUint16(cursor + 30, true) + view.getUint16(cursor + 32, true)
  }
  return entries
}

async function inflate(entry: RawEntry): Promise<Uint8Array> {
  if (entry.method === 0) return entry.data
  const stream = new Blob([entry.data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function extractAll(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>()
  for (const entry of parseZip(bytes)) {
    const content = await inflate(entry)
    if (crc32(content) !== entry.crc) throw new Error(`CRC 校验失败：${entry.name}`)
    files.set(entry.name, content)
  }
  return files
}

type CraftEntry = {
  name: string
  data?: Uint8Array
  deflate?: boolean
  localExtra?: number
  centralExtra?: number
  descriptor?: boolean
}

/**
 * 模拟第三方压缩工具打出来的 ZIP：目录项、本地头附加字段与中央目录不同、超长的目录条目、数据描述符等，
 * 用来确认导入不依赖「本系统导出」这一前提。中央目录在这里手工拼装，不复用被测的写入实现。
 */
async function craftZip(entries: CraftEntry[]): Promise<Uint8Array> {
  const local: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  let centralSize = 0
  for (const entry of entries) {
    const name = encoder.encode(entry.name)
    const body = entry.data ?? new Uint8Array(0)
    const method = entry.deflate ? 8 : 0
    const data =
      method === 8
        ? new Uint8Array(
            await new Response(
              new Blob([body]).stream().pipeThrough(new CompressionStream('deflate-raw'))
            ).arrayBuffer()
          )
        : body
    const checksum = crc32(body)
    const descriptor = Boolean(entry.descriptor)
    const extraLength = entry.localExtra ?? 0
    const header = new Uint8Array(30 + name.length + extraLength)
    const view = new DataView(header.buffer)
    view.setUint32(0, 0x04034b50, true)
    view.setUint16(4, 20, true)
    view.setUint16(6, 0x0800 | (descriptor ? 8 : 0), true)
    view.setUint16(8, method, true)
    view.setUint16(12, 0x0021, true)
    view.setUint32(14, descriptor ? 0 : checksum, true)
    view.setUint32(18, descriptor ? 0 : data.length, true)
    view.setUint32(22, descriptor ? 0 : body.length, true)
    view.setUint16(26, name.length, true)
    view.setUint16(28, extraLength, true)
    header.set(name, 30)
    // 数据描述符：签名 + CRC + 压缩后大小 + 原始大小，紧跟在文件数据之后。
    const trailer = new Uint8Array(descriptor ? 16 : 0)
    if (descriptor) {
      const tail = new DataView(trailer.buffer)
      tail.setUint32(0, 0x08074b50, true)
      tail.setUint32(4, checksum, true)
      tail.setUint32(8, data.length, true)
      tail.setUint32(12, body.length, true)
    }
    local.push(header, data, trailer)
    const record = new Uint8Array(46 + name.length + (entry.centralExtra ?? 0))
    const recordView = new DataView(record.buffer)
    recordView.setUint32(0, 0x02014b50, true)
    recordView.setUint16(4, 20, true)
    recordView.setUint16(6, 20, true)
    recordView.setUint16(8, 0x0800, true)
    recordView.setUint16(10, method, true)
    recordView.setUint16(12, 0, true)
    recordView.setUint16(14, 0x0021, true)
    recordView.setUint32(16, checksum, true)
    recordView.setUint32(20, data.length, true)
    recordView.setUint32(24, body.length, true)
    recordView.setUint16(28, name.length, true)
    recordView.setUint16(30, entry.centralExtra ?? 0, true)
    recordView.setUint32(42, offset, true)
    record.set(name, 46)
    central.push(record)
    centralSize += record.length
    offset += header.length + data.length + trailer.length
  }
  const end = new Uint8Array(22)
  const endView = new DataView(end.buffer)
  endView.setUint32(0, 0x06054b50, true)
  endView.setUint16(8, entries.length, true)
  endView.setUint16(10, entries.length, true)
  endView.setUint32(12, centralSize, true)
  endView.setUint32(16, offset, true)
  return concatBytes([...local, ...central, end])
}

async function clearBucket() {
  const listed = await env.BUCKET.list({ prefix: '__' })
  if (listed.objects.length) await env.BUCKET.delete(listed.objects.map((object) => object.key))
}

async function registerBackupRow(label: string) {
  await env.DB.prepare(
    "INSERT INTO backups(id,label,status,manifest_key,table_count,row_count,object_count,total_size,completed_at) VALUES(?,?, 'completed',?,?,3,2,100,datetime('now'))"
  )
    .bind(sourceId, label, `__backups/${sourceId}/manifest.json`, 3)
    .run()
}

/** 当前格式（v4）的备份：三张表、一张 R2 图片、一张 Telegram 图片，并带一条「未能备份」警告。 */
async function seedChunkedBackup() {
  const root = `__backups/${sourceId}`
  const files = { users, trades, images }
  const table_chunks = Object.entries(files).map(([table, rows]) => {
    const body = JSON.stringify(rows)
    return {
      table,
      key: `${root}/tables/${table}-0.json`,
      row_count: rows.length,
      byte_size: encoder.encode(body).length
    }
  })
  for (const [table, rows] of Object.entries(files)) {
    await env.BUCKET.put(`${root}/tables/${table}-0.json`, JSON.stringify(rows), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' }
    })
  }
  await env.BUCKET.put('__backups/objects/aaaa-11', png)
  await env.BUCKET.put('__backups/objects/bbbb-18', jpeg)
  await env.BUCKET.put(`${root}/object-pages/0.json`, JSON.stringify(sourceObjects))
  const manifest = {
    format: 'trading-journal-full-backup',
    version: 4,
    id: sourceId,
    label: '导出测试备份',
    created_at: '2026-12-01T02:00:00.000Z',
    table_chunks,
    object_chunks: [
      {
        key: `${root}/object-pages/0.json`,
        object_count: 2,
        total_size: png.length + jpeg.length,
        reused_object_count: 0
      }
    ],
    table_count: 10,
    row_count: 5,
    object_count: 2,
    reused_object_count: 0,
    total_size: 100,
    warnings: ['b.jpg：Telegram 下载失败']
  }
  await env.BUCKET.put(`${root}/manifest.json`, JSON.stringify(manifest))
  await registerBackupRow('导出测试备份')
}

/** 旧格式（v3）：全部表数据和对象清单内联在 manifest 里。 */
async function seedLegacyBackup() {
  const manifest = {
    format: 'trading-journal-full-backup',
    version: 3,
    id: sourceId,
    label: '旧版备份',
    created_at: '2026-12-01T00:00:00.000Z',
    tables: { users, trades },
    objects: [
      {
        key: 'charts/old.png',
        backup_key: '__backups/objects/cccc-11',
        size: png.length,
        etag: 'cccc',
        uploaded: '2026-12-01T00:00:00.000Z'
      }
    ]
  }
  await env.BUCKET.put(`__backups/${sourceId}/manifest.json`, JSON.stringify(manifest))
  await env.BUCKET.put('__backups/objects/cccc-11', png)
  await registerBackupRow('旧版备份')
}

/** 导出一份真实的 ZIP：导入测试的输入都来自这里。 */
async function exportZip(): Promise<Uint8Array> {
  const result = await runBackupExport(env, step, sourceId, exportJob)
  expect(result.ok, JSON.stringify(result)).toBe(true)
  const meta = (await readExportMeta(env, sourceId, exportJob))!
  return new Uint8Array(await exportDownloadResponse(env, exportJob, meta).arrayBuffer())
}

/** 直接在 R2 里摆出一次已完成的上传；partSize 故意取一个零碎的值，让文件跨越分块边界。 */
async function stageUpload(bytes: Uint8Array, partSize = 700): Promise<string> {
  const jobId = crypto.randomUUID()
  const parts = Math.ceil(bytes.length / partSize)
  await env.BUCKET.put(
    `__imports/${jobId}/upload.json`,
    JSON.stringify({
      filename: 'backup.zip',
      size: bytes.length,
      part_bytes: partSize,
      parts,
      created_at: new Date().toISOString()
    })
  )
  for (let index = 0; index < parts; index++) {
    await env.BUCKET.put(
      `__imports/${jobId}/parts/${index}`,
      bytes.slice(index * partSize, Math.min((index + 1) * partSize, bytes.length))
    )
  }
  return jobId
}

async function importBytes(bytes: Uint8Array, partSize?: number) {
  const jobId = await stageUpload(bytes, partSize)
  return { jobId, ...(await runBackupImport(env, step, jobId, async () => {})) }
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

async function listKeys(prefix: string): Promise<string[]> {
  return (await env.BUCKET.list({ prefix, limit: 1000 })).objects.map((object) => object.key)
}

const json = async (key: string) => JSON.parse(await (await env.BUCKET.get(key))!.text())
describe('从本地导出包导入备份', () => {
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

  it('导出的 ZIP 分块上传后能原样导入成一份可恢复的服务器备份', async () => {
    await seedChunkedBackup()
    const zip = await exportZip()
    // 分块只有 700 字节：中央目录、本地文件头和数据都会跨块，验证按范围拼接读取。
    const jobId = await stageUpload(zip, 700)
    const verified: string[] = []
    const result = await runBackupImport(env, step, jobId, async (id) => {
      verified.push(id)
    })

    expect(result.ok, JSON.stringify(result)).toBe(true)
    const backupId = (result as { backup_id: string }).backup_id
    expect(verified).toEqual([backupId])
    const row = await env.DB.prepare('SELECT * FROM backups WHERE id=?').bind(backupId).first<Record<string, any>>()
    // 标签带「导入」前缀；原备份的「未能备份」警告带到新备份上。
    expect(row).toMatchObject({
      status: 'completed',
      label: '导入 · 导出测试备份',
      table_count: BACKUP_TABLES.length,
      row_count: 5,
      object_count: 2,
      reused_object_count: 0,
      error: '有 1 个文件未能备份：b.jpg：Telegram 下载失败'
    })
    expect(row.total_size).toBe(
      Object.values({ users, trades, images }).reduce(
        (sum, list) => sum + encoder.encode(JSON.stringify(list)).length,
        0
      ) +
        png.length +
        jpeg.length
    )

    const root = `__backups/${backupId}`
    const manifest = await json(`${root}/manifest.json`)
    expect(manifest).toMatchObject({
      format: 'trading-journal-full-backup',
      version: 4,
      id: backupId,
      label: '导入 · 导出测试备份',
      row_count: 5,
      object_count: 2
    })
    expect(manifest.warnings).toEqual(['b.jpg：Telegram 下载失败'])
    // 数据表原样写入：内容与源备份逐字节一致，顺序与系统表顺序一致。
    expect(manifest.table_chunks.map((chunk: any) => [chunk.table, chunk.row_count, chunk.byte_size])).toEqual([
      ['users', 1, encoder.encode(JSON.stringify(users)).length],
      ['trades', 2, encoder.encode(JSON.stringify(trades)).length],
      ['images', 2, encoder.encode(JSON.stringify(images)).length]
    ])
    for (const chunk of manifest.table_chunks) {
      expect(await (await env.BUCKET.get(chunk.key))!.text()).toBe(
        await (await env.BUCKET.get(`__backups/${sourceId}/tables/${chunk.table}-0.json`))!.text()
      )
    }
    // 对象清单：R2 图片没有 storage 字段；Telegram 图片带 image_id 与 storage，恢复后才能切换存储方式。
    const page = await json(`${root}/object-pages/0.json`)
    expect(page).toHaveLength(2)
    expect(page[0]).toMatchObject({
      key: 'charts/2026-12-01/abc.png',
      size: png.length,
      etag: expect.stringMatching(/^[0-9a-f]{64}$/)
    })
    expect(page[0].storage).toBeUndefined()
    expect(page[1]).toMatchObject({ key: 'charts/telegram/7.jpg', size: jpeg.length, image_id: 7, storage: 'tg' })
    expect(await (await env.BUCKET.get(page[0].backup_key))!.text()).toBe('PNG-BYTES-1')
    expect(await (await env.BUCKET.get(page[1].backup_key))!.text()).toBe('JPEG-BYTES-22')
    // 文件类型取自图片记录的 mime_type，而不是按扩展名猜。
    expect((await env.BUCKET.head(page[0].backup_key))!.httpMetadata.contentType).toBe('image/gif')
    expect((await env.BUCKET.head(page[1].backup_key))!.httpMetadata.contentType).toBe('image/png')
    // 对象按内容指纹进入共享对象池。
    expect(page[0].backup_key).toBe(`__backups/objects/${page[0].etag}-${png.length}`)

    // 上传的分块和扫描结果已清理，只留下登记、进度与结果。
    const remaining = await listKeys(`__imports/${jobId}/`)
    expect(
      remaining.some((key) => key.includes('/parts/') || key.includes('/plan/') || key.endsWith('image-meta.json'))
    ).toBe(false)
    expect(remaining).toContain(`__imports/${jobId}/done.json`)
    expect(await readImportStatus(env, jobId)).toEqual({
      status: 'complete',
      result: {
        backup_id: backupId,
        label: '导入 · 导出测试备份',
        row_count: 5,
        object_count: 2,
        total_size: row.total_size
      }
    })
    const response = await SELF.fetch(`https://example.com/api/backups/import/${jobId}`, {
      headers: { Cookie: cookie }
    })
    expect((await response.json()).status).toBe('complete')
    // 新备份出现在列表最上方。
    const list = await (await SELF.fetch('https://example.com/api/backups', { headers: { Cookie: cookie } })).json()
    expect(list.map((item: any) => item.id)).toEqual(expect.arrayContaining([backupId, sourceId]))

    // 同一个包再导一次：内容相同的文件直接复用对象池，标签不会叠成「导入 · 导入 · …」。
    const again = await importBytes(zip)
    expect(again.ok).toBe(true)
    const second = await env.DB.prepare('SELECT label,reused_object_count,object_count FROM backups WHERE id=?')
      .bind((again as any).backup_id)
      .first<any>()
    expect(second).toEqual({ label: '导入 · 导出测试备份', reused_object_count: 2, object_count: 2 })

    // 模拟数据丢失后，用导入的备份走标准恢复流程。
    await env.DB.prepare('DELETE FROM users').run()
    await env.DB.prepare('DELETE FROM trades').run()
    await env.DB.prepare('DELETE FROM images').run()
    await env.BUCKET.put('charts/stale.png', 'stale')
    const restored = await restoreChunkedBackupWithSteps(env, step, manifest, 'safety-backup')
    expect(restored).toMatchObject({ success: true, restored_rows: 5, restored_objects: 2 })
    expect((await env.DB.prepare('SELECT username FROM users').all()).results).toEqual([{ username: 'owner' }])
    expect((await env.DB.prepare('SELECT symbol,return_amount FROM trades ORDER BY id').all()).results).toEqual([
      { symbol: 'XAUUSD', return_amount: 120.5 },
      { symbol: 'EURUSD', return_amount: -35 }
    ])
    const restoredImages = (await env.DB.prepare('SELECT id,key,storage FROM images ORDER BY id').all()).results
    expect(restoredImages).toEqual([
      { id: 1, key: 'charts/2026-12-01/abc.png', storage: 'r2' },
      { id: 7, key: 'charts/telegram/7.jpg', storage: 'r2' }
    ])
    expect(await (await env.BUCKET.get('charts/telegram/7.jpg'))!.text()).toBe('JPEG-BYTES-22')
    expect(await env.BUCKET.head('charts/stale.png')).toBeNull()
  }, 60000)

  it('旧版（v3）导出包同样能导入，并统一转成当前格式', async () => {
    await seedLegacyBackup()
    const result = await importBytes(await exportZip())
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const manifest = await json(`__backups/${(result as any).backup_id}/manifest.json`)
    expect(manifest.version).toBe(4)
    expect(manifest.label).toBe('导入 · 旧版备份')
    expect(manifest.table_chunks.map((chunk: any) => chunk.key.split('/').pop())).toEqual([
      'users-0.json',
      'trades-0.json'
    ])
    expect(JSON.parse(await (await env.BUCKET.get(manifest.table_chunks[1].key))!.text())).toEqual(trades)
    const page = await json(manifest.object_chunks[0].key)
    expect(page).toMatchObject([{ key: 'charts/old.png', size: png.length }])
    expect(page[0].storage).toBeUndefined()
  })

  it('用其他工具重新压缩过的包（带顶层文件夹、__MACOSX、目录项、数据描述符）也能导入', async () => {
    await seedChunkedBackup()
    const files = await extractAll(await exportZip())
    const entries: CraftEntry[] = [
      { name: 'backup-folder/' },
      { name: 'backup-folder/tables/' },
      { name: 'backup-folder/objects/' },
      { name: '__MACOSX/._manifest.json', data: encoder.encode('junk') },
      { name: 'backup-folder/.DS_Store', data: encoder.encode('junk') },
      { name: 'backup-folder/tables/.DS_Store', data: encoder.encode('junk') },
      { name: 'backup-folder/manifest.json', data: files.get('manifest.json'), localExtra: 28 },
      { name: 'backup-folder/export-info.json', data: files.get('export-info.json') },
      // 中央目录里这一条带 40 KB 附加字段：比一次扫描读取的 32 KB 还长，需要按条目实际长度补读。
      { name: 'backup-folder/README.txt', data: files.get('README.txt'), descriptor: true, centralExtra: 40000 },
      {
        name: 'backup-folder/tables/images-0.json',
        data: files.get('tables/images-0.json'),
        deflate: true,
        localExtra: 9,
        descriptor: true
      },
      { name: 'backup-folder/tables/trades-0.json', data: files.get('tables/trades-0.json') },
      {
        name: 'backup-folder/tables/users-0.json',
        data: files.get('tables/users-0.json'),
        deflate: true,
        localExtra: 64
      },
      {
        name: 'backup-folder/objects/charts/2026-12-01/abc.png',
        data: files.get('objects/charts/2026-12-01/abc.png'),
        descriptor: true
      },
      { name: 'backup-folder/objects/charts/telegram/7.jpg', data: files.get('objects/charts/telegram/7.jpg') }
    ]
    const result = await importBytes(await craftZip(entries), 331)
    expect(result.ok, JSON.stringify(result)).toBe(true)
    const manifest = await json(`__backups/${(result as any).backup_id}/manifest.json`)
    expect(manifest.row_count).toBe(5)
    expect(manifest.object_count).toBe(2)
    const page = await json(manifest.object_chunks[0].key)
    expect(page.map((item: any) => [item.key, item.size])).toEqual([
      ['charts/2026-12-01/abc.png', png.length],
      ['charts/telegram/7.jpg', jpeg.length]
    ])
    expect(await (await env.BUCKET.get(page[0].backup_key))!.text()).toBe('PNG-BYTES-1')
  })

  it('不是 ZIP、文件损坏或与清单对不上时拒绝导入，不留半份备份', async () => {
    await seedChunkedBackup()
    const zip = await exportZip()
    const files = await extractAll(zip)
    const rebuild = (transform: (map: Map<string, Uint8Array>) => Map<string, Uint8Array>) =>
      craftZip([...transform(new Map(files)).entries()].map(([name, data]) => ({ name, data })))
    const remove = (name: string) => (map: Map<string, Uint8Array>) => {
      map.delete(name)
      return map
    }
    const put = (name: string, data: Uint8Array | string) => (map: Map<string, Uint8Array>) => {
      map.set(name, typeof data === 'string' ? encoder.encode(data) : data)
      return map
    }

    // 不是 ZIP。
    const notZip = await importBytes(new Uint8Array(300).fill(7))
    expect(notZip).toMatchObject({ ok: false, error: expect.stringContaining('不是有效的 ZIP') })
    // 图片数据被改动一个字节：CRC 校验失败。
    const corrupted = new Uint8Array(zip)
    const image = parseZip(zip).find((entry) => entry.name === 'objects/charts/telegram/7.jpg')!
    corrupted[image.dataOffset + 3] ^= 0xff
    expect(await importBytes(corrupted)).toMatchObject({ ok: false, error: expect.stringContaining('CRC 校验失败') })
    // 没有清单、缺数据文件、多出数据文件、图片数量对不上。
    expect(await importBytes(await rebuild(remove('manifest.json')))).toMatchObject({
      ok: false,
      error: expect.stringContaining('没有找到 manifest.json')
    })
    expect(await importBytes(await rebuild(remove('tables/trades-0.json')))).toMatchObject({
      ok: false,
      error: expect.stringContaining('缺少数据文件：tables/trades-0.json')
    })
    expect(await importBytes(await rebuild(put('tables/trades-9.json', '[]')))).toMatchObject({
      ok: false,
      error: expect.stringContaining('清单未记录')
    })
    expect(await importBytes(await rebuild(remove('objects/charts/2026-12-01/abc.png')))).toMatchObject({
      ok: false,
      error: expect.stringContaining('不一致')
    })
    // 数据文件内容有问题：在导入时就报出来，而不是等到恢复中途。
    expect(await importBytes(await rebuild(put('tables/users-0.json', '[{"id":1,"Bad-Name":"x"}]')))).toMatchObject({
      ok: false,
      error: expect.stringContaining('无效字段名')
    })
    expect(await importBytes(await rebuild(put('tables/trades-0.json', '[{"id":"only-one"}]')))).toMatchObject({
      ok: false,
      error: expect.stringContaining('有 1 条记录')
    })
    expect(await importBytes(await rebuild(put('tables/trades-0.json', '{"not":"an array"}')))).toMatchObject({
      ok: false,
      error: expect.stringContaining('不是记录数组')
    })
    // 试图借恢复流程写入内部路径。
    expect(await importBytes(await rebuild(put('objects/__backups/x/manifest.json', '{}')))).toMatchObject({
      ok: false,
      error: expect.stringContaining('不允许的文件路径')
    })
    expect(await importBytes(await rebuild(put('tables/unknown_table-0.json', '[]')))).toMatchObject({
      ok: false,
      error: expect.stringContaining('未知的数据表')
    })
    // 清单不是本系统的格式。
    expect(await importBytes(await rebuild(put('manifest.json', '{"hello":"world"}')))).toMatchObject({
      ok: false,
      error: expect.stringContaining('不是本系统的备份包')
    })

    // 源备份原封不动；失败的导入没有留下备份记录，也没有留下清单文件。
    const rows = await env.DB.prepare('SELECT id,label,status FROM backups').all()
    expect(rows.results).toEqual([{ id: sourceId, label: '导出测试备份', status: 'completed' }])
    const keys = await listKeys('__backups/')
    // 已写入共享对象池的文件按内容寻址，留给备份对象清理回收；这里只确认没有残留的清单目录。
    expect(
      keys.filter((key) => !key.startsWith(`__backups/${sourceId}/`) && !key.startsWith('__backups/objects/'))
    ).toEqual([])
    // 每次失败都能通过状态接口读到原因；上传的分块已经清理。
    const failed = await importBytes(new Uint8Array(300).fill(7))
    expect(await readImportStatus(env, failed.jobId)).toEqual({
      status: 'failed',
      error: '不是有效的 ZIP 压缩包（缺少结束目录记录）'
    })
    expect(await listKeys(`__imports/${failed.jobId}/`)).toEqual([
      `__imports/${failed.jobId}/failed.json`,
      `__imports/${failed.jobId}/upload.json`
    ])
    const response = await SELF.fetch(`https://example.com/api/backups/import/${failed.jobId}`, {
      headers: { Cookie: cookie }
    })
    expect(await response.json()).toEqual({ status: 'failed', error: '不是有效的 ZIP 压缩包（缺少结束目录记录）' })
  }, 60000)

  it('分块上传接口校验大小、序号与文件头，未登录不能访问', async () => {
    const start = (body: unknown, withCookie = true) =>
      SELF.fetch('https://example.com/api/backups/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(withCookie ? { Cookie: cookie } : {}) },
        body: JSON.stringify(body)
      })
    expect((await start(undefined, false)).status).toBe(401)
    expect((await start({ filename: 'a.zip', size: 10 })).status).toBe(400)
    expect((await start({ filename: 'a.zip', size: IMPORT_PART_BYTES * 513 })).status).toBe(400)
    expect((await start({ filename: 'a.zip' })).status).toBe(400)
    expect(planImportUpload('a.zip', 22)).toEqual({ filename: 'a.zip', size: 22, parts: 1 })
    expect(planImportUpload('', 0xffffffff)).toEqual({ filename: 'backup.zip', size: 0xffffffff, parts: 512 })
    expect(planImportUpload('a.zip', 0x100000000)).toBeNull()

    const created = await start({ filename: 'my-backup.zip', size: 1000 })
    expect(created.status).toBe(201)
    const { job_id, part_bytes, parts } = await created.json()
    expect(part_bytes).toBe(IMPORT_PART_BYTES)
    expect(parts).toBe(1)
    const upload = (await startImportUpload(env, 'x.zip', 1000))!
    expect(importPartLength({ ...upload, size: IMPORT_PART_BYTES * 2 + 5, parts: 3 }, 2)).toBe(5)
    expect(importPartLength({ ...upload, size: IMPORT_PART_BYTES * 2 + 5, parts: 3 }, 1)).toBe(IMPORT_PART_BYTES)
    expect(importPartLength(upload, 1)).toBeNull()

    const send = (index: number, body: Uint8Array, withCookie = true) =>
      SELF.fetch(`https://example.com/api/backups/import/${job_id}/parts/${index}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream', ...(withCookie ? { Cookie: cookie } : {}) },
        body
      })
    expect((await send(0, new Uint8Array(999))).status).toBe(400)
    expect((await send(0, new Uint8Array(1000), false)).status).toBe(401)
    // 单块任务传第 2 块、或第一块不是 ZIP 文件头，都直接拒绝。
    expect((await send(3, new Uint8Array(1000))).status).toBe(400)
    const notZip = await send(0, encoder.encode('THIS-IS-NOT-A-ZIP-BY-ANY-MEANS'.padEnd(1000, '.')))
    expect(notZip.status).toBe(400)
    expect((await notZip.json()).error).toContain('不是 ZIP')
    const ok = await send(0, concatBytes([encoder.encode('PK\u0003\u0004'), new Uint8Array(996)]))
    expect(await ok.json()).toEqual({ received: 1000 })
    // 已提交之前查询状态：仍在上传。
    expect(
      await (
        await SELF.fetch(`https://example.com/api/backups/import/${job_id}`, { headers: { Cookie: cookie } })
      ).json()
    ).toEqual({ status: 'uploading' })
    expect(
      (await SELF.fetch('https://example.com/api/backups/import/not-a-job', { headers: { Cookie: cookie } })).status
    ).toBe(404)
    // 取消后任务消失。
    expect(
      (
        await SELF.fetch(`https://example.com/api/backups/import/${job_id}`, {
          method: 'DELETE',
          headers: { Cookie: cookie }
        })
      ).status
    ).toBe(200)
    expect(
      (await SELF.fetch(`https://example.com/api/backups/import/${job_id}`, { headers: { Cookie: cookie } })).status
    ).toBe(404)
    await env.BUCKET.delete(`__imports/${upload.job_id}/upload.json`)
    expect(await listKeys('__imports/')).toEqual([])
  })

  it('过期的上传与导入记录会被清理，未到期的不动', async () => {
    const jobId = crypto.randomUUID()
    await env.BUCKET.put(`__imports/${jobId}/upload.json`, '{}')
    await env.BUCKET.put(`__imports/${jobId}/parts/0`, new Uint8Array(10))
    expect(await pruneExpiredImports(env)).toBe(0)
    expect(await pruneExpiredImports(env, IMPORT_TTL_MS)).toBe(0)
    expect(await pruneExpiredImports(env, -1000)).toBe(2)
    expect(await listKeys('__imports/')).toEqual([])
  })

  it('条目名规范与路径识别', () => {
    expect(normalizeZipEntryName('tables/users-0.json')).toBe('tables/users-0.json')
    expect(normalizeZipEntryName('backup/tables/users-0.json')).toBe('tables/users-0.json')
    expect(normalizeZipEntryName('a/b/c/manifest.json')).toBe('manifest.json')
    expect(normalizeZipEntryName('backup\\tables\\users-0.json')).toBe('tables/users-0.json')
    expect(normalizeZipEntryName('backup/objects/')).toBeNull()
    expect(normalizeZipEntryName('backup/.DS_Store')).toBeNull()
    expect(normalizeZipEntryName('__MACOSX/._manifest.json')).toBe('._manifest.json')
    expect(normalizeZipEntryName('../../etc/passwd')).toBeNull()
    expect(classifyImportPath('tables/trades-12.json')).toEqual({ kind: 'table', table: 'trades', page: 12 })
    expect(classifyImportPath('tables/trades.json')).toEqual({ kind: 'table', table: 'trades', page: 0 })
    // 旧版备份里的脑图 / 规则表已移除：扫描与导入时跳过，不当作未知表拒绝。
    expect(classifyImportPath('tables/trading_rules-0.json')).toEqual({ kind: 'ignore' })
    expect(classifyImportPath('tables/trading_system_nodes-12.json')).toEqual({ kind: 'ignore' })
    expect(classifyImportPath('tables/mindmap_versions.json')).toEqual({ kind: 'ignore' })
    expect(classifyImportPath('objects/charts/telegram/7.jpg')).toEqual({
      kind: 'object',
      key: 'charts/telegram/7.jpg'
    })
    expect(classifyImportPath('README.txt')).toEqual({ kind: 'ignore' })
    expect(classifyImportPath('notes/todo.txt')).toEqual({ kind: 'ignore' })
    expect(() => classifyImportPath('tables/notes.txt')).toThrow('无法识别')
    expect(() => classifyImportPath('tables/../x.json')).toThrow('无法识别')
    expect(() => classifyImportPath('objects/charts/../../__backups/x')).toThrow('不允许')
    expect(() => classifyImportPath('objects/__backups/objects/a-1')).toThrow('不允许')
    // 旧版 trade 行里的 trading_system_id 已随列删除，恢复时忽略，其余字段原样保留。
    expect(omitLegacyColumns('trades', { id: 1, symbol: 'XAUUSD', trading_system_id: 3, return_amount: 1.5 })).toEqual({
      id: 1,
      symbol: 'XAUUSD',
      return_amount: 1.5
    })
    expect(omitLegacyColumns('settings', { id: 1, category: 'symbol', trading_system_id: 3 })).toEqual({
      id: 1,
      category: 'symbol',
      trading_system_id: 3
    })
  })
})
