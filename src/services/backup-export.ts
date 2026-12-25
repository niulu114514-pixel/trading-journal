import type { WorkflowStep } from 'cloudflare:workers'
import type { Bindings } from '../app-types'
import {
  isBackupTable,
  isChunkedBackup,
  LEGACY_REMOVED_BACKUP_TABLES,
  type BackupManifest,
  type BackupObject
} from '../lib/backup-format'
import { journalDateKey, journalDateTimeKey } from '../lib/stats'
import { concatBytes, safeZipPath, ZIP_MAX_ENTRIES, zipCentralDirectory, zipEntry, type ZipRecord } from '../lib/zip'

// 把一份已完成的服务器端备份打包成 ZIP，供用户下载到本地保存。
// 由 Workflow 分步执行：每一步只处理少量文件，所以不受单次请求的 CPU / 子请求配额限制；
// 数据量大时也不会把整包读进内存。分块先写入 R2，下载接口再按顺序流式输出。

export const EXPORT_PREFIX = '__exports/'
// 导出包是临时文件：默认保留 24 小时，之后由清理任务回收。
export const EXPORT_TTL_MS = 24 * 60 * 60 * 1000
const EXPORT_PART_TARGET_BYTES = 6 * 1024 * 1024
const EXPORT_BATCH_ENTRIES = 25
const EXPORT_PAGES_PER_STEP = 10

type ExportEntry = { name: string; key: string; size: number; deflate: boolean }

export type ExportMeta = {
  status: 'complete'
  backup_id: string
  backup_label: string
  filename: string
  size: number
  parts: number
  entries: number
  manifest_version: number
  created_at: string
  expires_at: string
}

export type ExportStatus =
  | { status: 'queued' }
  | { status: 'running'; progress: { done: number; total: number } }
  | { status: 'failed'; error: string }
  | { status: 'expired' }
  | {
      status: 'complete'
      result: { download_url: string; filename: string; size: number; entries: number; expires_at: string }
    }

export function isValidExportJobId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

const exportPath = (jobId: string, name: string) => `${EXPORT_PREFIX}${jobId}/${name}`

/** 删除超过保留期的导出包。导出过程中不会命中：打包本身远短于保留期。 */
export async function pruneExpiredExports(env: Bindings, ttlMs = EXPORT_TTL_MS): Promise<number> {
  const cutoff = Date.now() - ttlMs
  let cursor: string | undefined
  let deleted = 0
  do {
    const listed = await env.BUCKET.list({ prefix: EXPORT_PREFIX, cursor, limit: 500 })
    const stale = listed.objects.filter((object) => object.uploaded.getTime() < cutoff).map((object) => object.key)
    if (stale.length) await env.BUCKET.delete(stale)
    deleted += stale.length
    cursor = listed.truncated ? listed.cursor : undefined
  } while (cursor)
  return deleted
}

async function readJson<T>(env: Bindings, key: string): Promise<T | null> {
  const object = await env.BUCKET.get(key)
  return object ? object.json<T>() : null
}

/** 文件名里的「备份日期」（北京时间）。定时备份的 ID 都以 scheduled- 开头，截取 ID 无法区分，所以用创建日期。 */
function backupDateKey(createdAt: string, fallbackId: string): string {
  const date = new Date(`${String(createdAt).replace(' ', 'T')}Z`)
  if (Number.isNaN(date.getTime())) return fallbackId.slice(0, 8).replace(/[^0-9a-z]/gi, '')
  return journalDateKey(date).replace(/-/g, '')
}

/** 导出包里附带的说明，告诉未来的自己这个包是什么、怎么用。 */
function buildReadme(label: string, backupId: string, exportedAt: string): string {
  return [
    '交易日志系统 · 本地导出包',
    '========================',
    '',
    `导出时间：${exportedAt}（北京时间）`,
    `来源备份：${label}`,
    `备份 ID：${backupId}`,
    '',
    '目录结构',
    '  README.txt          本说明',
    '  manifest.json       备份清单（系统原生格式，记录各数据块与文件的对应关系）',
    '  export-info.json    本次导出的元信息和完整文件列表（含每个文件的 CRC-32）',
    '  tables/             数据库各表的数据，JSON 格式，每个文件最多 250 行',
    '  objects/            全部图片文件，路径与系统内一致',
    '',
    '如何查看',
    '  解压后 tables/ 下的 JSON 可用任意文本编辑器打开，objects/ 下是原始图片。',
    '',
    '如何恢复',
    '  打开系统「设置 → 数据备份 → 导入本地备份」，直接选择这个 ZIP 文件（不用解压）。',
    '  导入时会逐个文件校验 CRC-32，并把它还原成备份列表里的一份备份；',
    '  要用其中的数据覆盖当前数据，再对这份备份点「恢复」。',
    '  请把本包作为账号丢失或服务不可用时的最后一份底稿妥善保管。',
    '',
    '注意',
    '  包内包含你的全部交易记录、图片与配置。',
    '  敏感配置已用 AES-GCM 加密，解密密钥不在包内；交易数据本身是明文，请勿公开分享。'
  ].join('\n')
}

/**
 * 执行导出。失败时不抛出，而是写入 failed.json 并返回 ok:false，
 * 让前端能拿到可读的失败原因（Workflow 实例本身正常结束）。
 */
export async function runBackupExport(env: Bindings, step: WorkflowStep, backupId: string, jobId: string) {
  const base = exportPath(jobId, '')
  const encoder = new TextEncoder()
  const modified = new Date()
  const exportedAt = journalDateTimeKey(modified)
  try {
    await step.do('导出-清理过期导出包', { retries: { limit: 2, delay: '5 seconds' }, timeout: '10 minutes' }, () =>
      pruneExpiredExports(env)
    )

    const backup = await step.do(
      '导出-查找备份',
      { retries: { limit: 3, delay: '2 seconds' }, timeout: '1 minute' },
      async () => {
        const row = await env.DB.prepare(
          "SELECT label,manifest_key,created_at FROM backups WHERE id=? AND status='completed'"
        )
          .bind(backupId)
          .first<{ label: string; manifest_key: string; created_at: string }>()
        if (!row?.manifest_key) throw new Error('备份不存在或尚未完成')
        return row
      }
    )

    const planned = await step.do(
      '导出-读取清单',
      { retries: { limit: 3, delay: '2 seconds' }, timeout: '5 minutes' },
      async () => {
        const object = await env.BUCKET.get(backup.manifest_key)
        if (!object) throw new Error('备份清单不存在，请先校验该备份')
        const text = await object.text()
        const manifest = JSON.parse(text) as BackupManifest
        if (
          manifest.format !== 'trading-journal-full-backup' ||
          ![1, 2, 3, 4].includes(manifest.version) ||
          manifest.id !== backupId
        ) {
          throw new Error('备份清单格式无效')
        }
        const entries: ExportEntry[] = []
        const readme = encoder.encode(buildReadme(backup.label, backupId, exportedAt))
        const readmeKey = exportPath(jobId, 'inline/README.txt')
        await env.BUCKET.put(readmeKey, readme)
        entries.push({ name: 'README.txt', key: readmeKey, size: readme.length, deflate: true })
        entries.push({ name: 'manifest.json', key: backup.manifest_key, size: text.length, deflate: true })

        // 对象清单分页文件：每一页稍后由单独的步骤展开成文件条目。
        const pages: string[] = []
        if (isChunkedBackup(manifest)) {
          const pagesByTable = new Map<string, number>()
          for (const chunk of manifest.table_chunks) {
            if (!isBackupTable(chunk.table as string)) continue
            const page = pagesByTable.get(chunk.table) ?? 0
            pagesByTable.set(chunk.table, page + 1)
            entries.push({
              name: `tables/${chunk.table}-${page}.json`,
              key: chunk.key,
              size: chunk.byte_size,
              deflate: true
            })
          }
          pages.push(...manifest.object_chunks.map((chunk) => chunk.key))
        } else {
          // 旧版备份（v1–v3）把表数据和对象清单内联在 manifest 里：先落成独立文件，再按同样的方式打包。
          for (const [table, rows] of Object.entries(manifest.tables)) {
            if (LEGACY_REMOVED_BACKUP_TABLES.has(table)) continue
            const body = encoder.encode(JSON.stringify(rows))
            const key = exportPath(jobId, `inline/tables/${table}.json`)
            await env.BUCKET.put(key, body)
            entries.push({ name: `tables/${table}.json`, key, size: body.length, deflate: true })
          }
          for (let offset = 0; offset < manifest.objects.length; offset += 50) {
            const key = exportPath(jobId, `inline/objects-${offset / 50}.json`)
            await env.BUCKET.put(key, JSON.stringify(manifest.objects.slice(offset, offset + 50)))
            pages.push(key)
          }
        }
        return { entries, pages, manifest_version: manifest.version }
      }
    )

    let entries = planned.entries
    let pageIndex = 0
    let round = 0
    while (pageIndex < planned.pages.length) {
      const batch = await step.do(
        `导出-展开文件清单-${round++}`,
        { retries: { limit: 3, delay: '2 seconds' }, timeout: '10 minutes' },
        async () => {
          const list: ExportEntry[] = []
          const end = Math.min(pageIndex + EXPORT_PAGES_PER_STEP, planned.pages.length)
          for (let index = pageIndex; index < end; index++) {
            const items = await readJson<BackupObject[]>(env, planned.pages[index])
            if (!items) throw new Error('备份对象清单缺失，请先校验该备份')
            for (const item of items)
              list.push({
                name: `objects/${safeZipPath(item.key)}`,
                key: item.backup_key,
                size: item.size,
                deflate: false
              })
          }
          return { entries: list, next_page: end }
        }
      )
      entries = [...entries, ...batch.entries]
      pageIndex = batch.next_page
    }
    // 收尾步骤还会追加 export-info.json。
    const total = entries.length + 1
    if (total > ZIP_MAX_ENTRIES) throw new Error(`文件数超过 ${ZIP_MAX_ENTRIES} 个，当前导出格式不支持`)

    let cursor = 0
    let offset = 0
    let part = 0
    while (cursor < entries.length) {
      const packed = await step.do(
        `导出-打包文件-${part}`,
        { retries: { limit: 3, delay: '3 seconds' }, timeout: '10 minutes' },
        async () => {
          const chunks: Uint8Array[] = []
          const records: ZipRecord[] = []
          let bytes = 0
          let count = 0
          let end = cursor
          while (
            end < entries.length &&
            count < EXPORT_BATCH_ENTRIES &&
            (count === 0 || bytes + entries[end].size <= EXPORT_PART_TARGET_BYTES)
          ) {
            const entry = entries[end]
            const object = await env.BUCKET.get(entry.key)
            if (!object) throw new Error(`备份文件缺失：${entry.name}，请先校验该备份`)
            const zipped = await zipEntry(
              { name: entry.name, body: new Uint8Array(await object.arrayBuffer()), deflate: entry.deflate, modified },
              offset + bytes
            )
            chunks.push(zipped.chunk)
            records.push(zipped.record)
            bytes += zipped.chunk.length
            count++
            end++
          }
          await env.BUCKET.put(exportPath(jobId, `parts/${part}`), concatBytes(chunks))
          await env.BUCKET.put(exportPath(jobId, `cd/${part}.json`), JSON.stringify(records))
          await env.BUCKET.put(exportPath(jobId, 'progress.json'), JSON.stringify({ done: end, total }))
          return { cursor: end, offset: offset + bytes }
        }
      )
      cursor = packed.cursor
      offset = packed.offset
      part++
    }

    const meta = await step.do(
      '导出-写入压缩包目录',
      { retries: { limit: 3, delay: '3 seconds' }, timeout: '10 minutes' },
      async () => {
        const records: ZipRecord[] = []
        for (let index = 0; index < part; index++) {
          const chunk = await readJson<ZipRecord[]>(env, exportPath(jobId, `cd/${index}.json`))
          if (!chunk) throw new Error('导出目录数据缺失，请重新导出')
          records.push(...chunk)
        }
        const info = {
          format: 'trading-journal-zip-export',
          version: 1,
          exported_at: exportedAt,
          backup_id: backupId,
          backup_label: backup.label,
          manifest_version: planned.manifest_version,
          files: records.map((record) => ({
            path: record.name,
            size: record.size,
            compressed_size: record.compressed,
            crc32: record.crc.toString(16).padStart(8, '0'),
            method: record.method
          }))
        }
        const infoEntry = await zipEntry(
          { name: 'export-info.json', body: encoder.encode(JSON.stringify(info)), deflate: true, modified },
          offset
        )
        const tail = concatBytes([
          infoEntry.chunk,
          zipCentralDirectory([...records, infoEntry.record], offset + infoEntry.chunk.length)
        ])
        await env.BUCKET.put(exportPath(jobId, `parts/${part}`), tail)
        const createdAt = new Date()
        const meta: ExportMeta = {
          status: 'complete',
          backup_id: backupId,
          backup_label: backup.label,
          filename: `trading-journal-${exportedAt.replace(/[-: ]/g, '')}-backup-${backupDateKey(backup.created_at, backupId)}.zip`,
          size: offset + tail.length,
          parts: part + 1,
          entries: records.length + 1,
          manifest_version: planned.manifest_version,
          created_at: createdAt.toISOString(),
          expires_at: new Date(createdAt.getTime() + EXPORT_TTL_MS).toISOString()
        }
        await env.BUCKET.put(exportPath(jobId, 'meta.json'), JSON.stringify(meta))
        await env.BUCKET.put(exportPath(jobId, 'progress.json'), JSON.stringify({ done: total, total }))
        // 中间文件不再需要：删掉以节省存储（重试时列表为空，同样安全）。
        for (const prefix of [`${base}inline/`, `${base}cd/`]) {
          const listed = await env.BUCKET.list({ prefix, limit: 1000 })
          if (listed.objects.length) await env.BUCKET.delete(listed.objects.map((object) => object.key))
        }
        return meta
      }
    )
    return { ok: true, ...meta }
  } catch (error) {
    const reason = String(error instanceof Error ? error.message : error).slice(0, 500)
    await env.BUCKET.put(
      exportPath(jobId, 'failed.json'),
      JSON.stringify({ error: reason, at: new Date().toISOString() })
    ).catch(() => {})
    return { ok: false, error: reason }
  }
}

export async function readExportMeta(env: Bindings, backupId: string, jobId: string): Promise<ExportMeta | null> {
  const meta = await readJson<ExportMeta>(env, exportPath(jobId, 'meta.json'))
  return meta?.status === 'complete' && meta.backup_id === backupId ? meta : null
}

/**
 * 读取导出任务状态。返回 null 表示该任务还没有产生任何文件：
 * 可能仍在排队，也可能根本不存在，由调用方查询 Workflow 实例状态来区分。
 */
export async function readExportStatus(env: Bindings, backupId: string, jobId: string): Promise<ExportStatus | null> {
  const meta = await readExportMeta(env, backupId, jobId)
  if (meta) {
    if (Date.now() > Date.parse(meta.expires_at)) return { status: 'expired' }
    return {
      status: 'complete',
      result: {
        download_url: `/api/backups/${backupId}/export/download?job=${jobId}`,
        filename: meta.filename,
        size: meta.size,
        entries: meta.entries,
        expires_at: meta.expires_at
      }
    }
  }
  const failed = await readJson<{ error: string }>(env, exportPath(jobId, 'failed.json'))
  if (failed) return { status: 'failed', error: failed.error }
  const progress = await readJson<{ done: number; total: number }>(env, exportPath(jobId, 'progress.json'))
  if (progress) return { status: 'running', progress }
  return null
}

/** 按顺序流式输出全部分块，拼成完整的 ZIP。任何一块缺失都会中断下载并给出原因。 */
export function exportDownloadResponse(env: Bindings, jobId: string, meta: ExportMeta): Response {
  let index = 0
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index >= meta.parts) {
        controller.close()
        return
      }
      const object = await env.BUCKET.get(exportPath(jobId, `parts/${index}`))
      if (!object) {
        controller.error(new Error(`导出包数据缺失（第 ${index + 1} 块），请重新导出`))
        return
      }
      index++
      controller.enqueue(new Uint8Array(await object.arrayBuffer()))
    }
  })
  // 用固定长度流声明总字节数：运行时才会保留 Content-Length，浏览器才能显示下载进度；
  // 实际字节数与清单不一致时流会报错，而不是给出一个错误的长度。
  return new Response(stream.pipeThrough(new FixedLengthStream(meta.size)), {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${meta.filename}"`,
      'Content-Length': String(meta.size),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  })
}
