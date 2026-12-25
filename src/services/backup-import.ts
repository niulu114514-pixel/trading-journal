import type { WorkflowStep } from 'cloudflare:workers'
import type { Bindings } from '../app-types'
import {
  BACKUP_PREFIX,
  BACKUP_TABLES,
  LEGACY_REMOVED_BACKUP_TABLES,
  isChunkedBackup,
  type BackupManifest,
  type BackupObject,
  type BackupObjectChunk,
  type BackupTable,
  type BackupTableChunk,
  type ChunkedBackupManifest
} from '../lib/backup-format'
import { ZIP_MAX_BYTES } from '../lib/zip'
import { ZipFormatError, ZipReader, parseCentralEntry, type ZipEntry, type ZipPart } from '../lib/zip-reader'

// 把「导出到本地」得到的 ZIP 重新导入服务器。导入不直接改动当前数据：
// ZIP 先分块上传到 R2，再由 Workflow 在后台逐个文件校验（CRC-32、大小、与清单是否对得上），
// 还原成一份标准的服务器端备份；需要覆盖当前数据时，仍在备份列表里点「恢复」，
// 这样恢复前的安全备份、分块恢复等已有流程全部照常生效。

export const IMPORT_PREFIX = '__imports/'
// 上传数据和扫描结果是临时文件：默认保留 24 小时（供前端查询结果），之后由清理任务回收。
export const IMPORT_TTL_MS = 24 * 60 * 60 * 1000
// 按 8 MB 分块上传：单次请求远低于平台的请求体上限，手机上断线也只需重传当前一块。
export const IMPORT_PART_BYTES = 8 * 1024 * 1024
// 512 × 8 MB ≈ 4 GB，正好是 ZIP32 格式的上限。
export const IMPORT_MAX_PARTS = 512
// 单个文件上限：图片最大 10 MB，数据块每 250 行一个文件；超出说明不是本系统的导出包。
export const IMPORT_MAX_ENTRY_BYTES = 64 * 1024 * 1024
const SCAN_BYTES = 32 * 1024
const TABLE_FILES_PER_STEP = 10
// 每步 10 个文件：单张图片最大 10 MB，同时把单步子请求数控制在 50 以内。
const OBJECTS_PER_STEP = 10
const OBJECT_PAGE_SIZE = 50
const JSON_TYPE = { contentType: 'application/json; charset=utf-8' }
// 存储类操作偶发失败时重试；压缩包内容问题（ImportError / ZipFormatError）重试也没有意义，直接让导入失败。
const RETRY = { retries: { limit: 3, delay: '3 seconds' }, timeout: '10 minutes' } as const
const decoder = new TextDecoder()
const TABLE_NAMES = new Set<string>(BACKUP_TABLES)
const IGNORED_FILE_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])
const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp'
}

export type ImportUpload = { filename: string; size: number; part_bytes: number; parts: number; created_at: string }
export type ImportStage = 'scan' | 'tables' | 'objects' | 'verify'
export type ImportResult = {
  backup_id: string
  label: string
  row_count: number
  object_count: number
  total_size: number
}
export type ImportStatus =
  | { status: 'uploading' }
  | { status: 'queued' }
  | { status: 'running'; progress: { stage: ImportStage; done: number; total: number } }
  | { status: 'complete'; result: ImportResult }
  | { status: 'failed'; error: string }

type TableFile = { table: BackupTable; page: number; entry: ZipEntry }
// 扫描目录后每一页保留下来、导入时真正用得到的条目。
type ScanPage = { tables: TableFile[]; objects: ZipEntry[]; manifest: ZipEntry | null }
type ExpectedTable = { table: BackupTable; page: number; rows: number; bytes: number | null }
// 备份清单（manifest.json）里记录的「应该有哪些文件」，用来和压缩包里的实际内容逐项核对。
type Expectation = {
  legacy: boolean
  label: string
  created_at: string
  warnings: string[]
  tables: ExpectedTable[]
  objects: number
}
type ImportedObject = BackupObject & { reused?: boolean }
type StepOutcome<T> = { ok: true; value: T } | { ok: false; error: string }

/** 压缩包内容与备份清单对不上。属于确定性错误，不重试。 */
export class ImportError extends Error {}

const importPath = (jobId: string, name: string) => `${IMPORT_PREFIX}${jobId}/${name}`

export function isValidImportJobId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

async function readJson<T>(env: Bindings, key: string): Promise<T | null> {
  const object = await env.BUCKET.get(key)
  return object ? object.json<T>() : null
}

async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 })
    if (page.objects.length) await bucket.delete(page.objects.map((object) => object.key))
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

// ===================== 上传 =====================

/** 校验文件名与大小，得出分块数；不合法时返回 null。 */
export function planImportUpload(
  filename: unknown,
  size: unknown
): { filename: string; size: number; parts: number } | null {
  const name =
    String(filename ?? '')
      .replace(/[\r\n]/g, ' ')
      .trim()
      .slice(0, 120) || 'backup.zip'
  if (typeof size !== 'number' && typeof size !== 'string') return null
  const bytes = Number(size)
  // 22 字节是空 ZIP（只有结束记录）的大小；再小的不可能是 ZIP。
  if (!Number.isSafeInteger(bytes) || bytes < 22 || bytes > ZIP_MAX_BYTES) return null
  const parts = Math.ceil(bytes / IMPORT_PART_BYTES)
  return parts > IMPORT_MAX_PARTS ? null : { filename: name, size: bytes, parts }
}

export async function startImportUpload(
  env: Bindings,
  filename: unknown,
  size: unknown
): Promise<(ImportUpload & { job_id: string }) | null> {
  const plan = planImportUpload(filename, size)
  if (!plan) return null
  const jobId = crypto.randomUUID()
  const upload: ImportUpload = { ...plan, part_bytes: IMPORT_PART_BYTES, created_at: new Date().toISOString() }
  await env.BUCKET.put(importPath(jobId, 'upload.json'), JSON.stringify(upload))
  return { job_id: jobId, ...upload }
}

export async function readImportUpload(env: Bindings, jobId: string): Promise<ImportUpload | null> {
  const upload = await readJson<ImportUpload>(env, importPath(jobId, 'upload.json'))
  return upload &&
    Number.isSafeInteger(upload.parts) &&
    upload.parts > 0 &&
    Number.isSafeInteger(upload.part_bytes) &&
    upload.part_bytes > 0
    ? upload
    : null
}

/** 第 index 块应有的字节数（最后一块可能不满）；序号无效时返回 null。 */
export function importPartLength(upload: ImportUpload, index: number): number | null {
  if (!Number.isInteger(index) || index < 0 || index >= upload.parts) return null
  return index === upload.parts - 1 ? upload.size - upload.part_bytes * (upload.parts - 1) : upload.part_bytes
}

/** 保存一块上传数据。大小不符直接拒绝，避免把不完整的文件带进后续流程。 */
export async function saveImportPart(
  env: Bindings,
  upload: ImportUpload,
  jobId: string,
  index: number,
  bytes: Uint8Array
): Promise<{ received: number } | { error: string; status: 400 }> {
  const expected = importPartLength(upload, index)
  if (expected === null) return { error: '分块序号无效', status: 400 }
  if (bytes.byteLength !== expected)
    return { error: `分块大小不符（收到 ${bytes.byteLength} 字节，应为 ${expected} 字节）`, status: 400 }
  // 第一块先看文件头：不是 ZIP 就立刻告诉用户，不必等整个文件传完。
  if (index === 0 && bytes.length >= 4) {
    const signature = (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]
    const known = signature === 0x504b0304 || signature === 0x504b0506 || signature === 0x504b0708
    if (!known) return { error: '这不是 ZIP 压缩包，请选择由本系统「导出到本地」生成的文件', status: 400 }
  }
  await env.BUCKET.put(importPath(jobId, `parts/${index}`), bytes)
  return { received: expected }
}

/** 用户取消上传或导入：删掉这个任务的全部临时数据。 */
export async function abortImport(env: Bindings, jobId: string): Promise<void> {
  await deletePrefix(env.BUCKET, importPath(jobId, ''))
}

/** 删除超过保留期的上传与导入记录。按任务整体判断：任务里最新的文件都过期了才删。 */
export async function pruneExpiredImports(env: Bindings, ttlMs = IMPORT_TTL_MS): Promise<number> {
  const cutoff = Date.now() - ttlMs
  const jobs = new Map<string, { latest: number; keys: string[] }>()
  let cursor: string | undefined
  do {
    const listed = await env.BUCKET.list({ prefix: IMPORT_PREFIX, cursor, limit: 1000 })
    for (const object of listed.objects) {
      const jobId = object.key.slice(IMPORT_PREFIX.length).split('/')[0]
      if (!jobId) continue
      const job = jobs.get(jobId) ?? { latest: 0, keys: [] }
      job.latest = Math.max(job.latest, object.uploaded.getTime())
      job.keys.push(object.key)
      jobs.set(jobId, job)
    }
    cursor = listed.truncated ? listed.cursor : undefined
  } while (cursor)
  let deleted = 0
  for (const job of jobs.values()) {
    if (job.latest >= cutoff) continue
    for (let offset = 0; offset < job.keys.length; offset += 1000)
      await env.BUCKET.delete(job.keys.slice(offset, offset + 1000))
    deleted += job.keys.length
  }
  return deleted
}

export async function readImportStatus(env: Bindings, jobId: string): Promise<ImportStatus | null> {
  const done = await readJson<ImportResult>(env, importPath(jobId, 'done.json'))
  if (done?.backup_id) {
    const { backup_id, label, row_count, object_count, total_size } = done
    return { status: 'complete', result: { backup_id, label, row_count, object_count, total_size } }
  }
  const failed = await readJson<{ error: string }>(env, importPath(jobId, 'failed.json'))
  if (failed) return { status: 'failed', error: failed.error }
  const progress = await readJson<{ stage: ImportStage; done: number; total: number }>(
    env,
    importPath(jobId, 'progress.json')
  )
  if (progress?.stage)
    return {
      status: 'running',
      progress: { stage: progress.stage, done: Number(progress.done) || 0, total: Number(progress.total) || 0 }
    }
  return null
}

// ===================== 路径识别 =====================

/**
 * 把 ZIP 条目名规范成包内相对路径。目录项、macOS / Windows 的杂项文件返回 null。
 * 兼容「连文件夹一起压缩」以及文件夹套文件夹：逐层去掉前面的目录，直到遇到本系统保留的目录名。
 */
export function normalizeZipEntryName(raw: string): string | null {
  if (raw.endsWith('/')) return null
  const segments: string[] = []
  for (const part of raw.replace(/\\/g, '/').split('/')) {
    const segment = part.trim()
    if (!segment || segment === '.' || segment === '__MACOSX') continue
    if (segment === '..') return null
    segments.push(segment)
  }
  if (!segments.length || IGNORED_FILE_NAMES.has(segments[segments.length - 1].toLowerCase())) return null
  let path = segments.join('/')
  while (true) {
    const slash = path.indexOf('/')
    if (slash < 0 || ['tables', 'objects'].includes(path.slice(0, slash).toLowerCase())) break
    path = path.slice(slash + 1)
  }
  return path
}

type ClassifiedPath =
  | { kind: 'manifest' }
  | { kind: 'ignore' }
  | { kind: 'table'; table: BackupTable; page: number }
  | { kind: 'object'; key: string }

/** 判断包内路径对应什么。导出包里只有清单、数据表和图片三类有用文件，其余一律忽略。 */
export function classifyImportPath(path: string): ClassifiedPath {
  const lower = path.toLowerCase()
  if (lower === 'manifest.json') return { kind: 'manifest' }
  if (lower === 'export-info.json' || lower === 'readme.txt') return { kind: 'ignore' }
  if (lower.startsWith('tables/')) {
    // 当前格式按 250 行分页：tables/<表名>-<页号>.json；旧版导出包不分页：tables/<表名>.json。
    const match = /^tables\/([a-z_]+)(?:-(\d+))?\.json$/.exec(path)
    if (!match) throw new ImportError(`压缩包里有无法识别的数据文件：${path}`)
    if (LEGACY_REMOVED_BACKUP_TABLES.has(match[1])) return { kind: 'ignore' }
    if (!TABLE_NAMES.has(match[1])) throw new ImportError(`压缩包里有未知的数据表：${path}`)
    return { kind: 'table', table: match[1] as BackupTable, page: match[2] ? Number(match[2]) : 0 }
  }
  if (lower.startsWith('objects/')) {
    const key = path.slice('objects/'.length)
    // 备份里只会有 charts/ 下的图片。限制前缀，避免压缩包借恢复流程覆盖备份、导出包等内部文件。
    const valid =
      key.length > 'charts/'.length &&
      key.length <= 512 &&
      key.startsWith('charts/') &&
      !key.endsWith('/') &&
      !key.includes('//') &&
      ![...key].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
      !key.split('/').some((segment) => segment === '.' || segment === '..')
    if (!valid) throw new ImportError(`压缩包里有不允许的文件路径：${path}`)
    return { kind: 'object', key }
  }
  return { kind: 'ignore' }
}

const tableFileName = (legacy: boolean, table: string, page: number) =>
  `tables/${table}${legacy ? '' : `-${page}`}.json`

/** 多重集合比较：找出压缩包里缺了哪些文件、多了哪些文件。 */
function diffNames(expected: string[], actual: string[]) {
  const pool = [...actual]
  const missing = expected.filter((name) => {
    const at = pool.indexOf(name)
    if (at < 0) return true
    pool.splice(at, 1)
    return false
  })
  return { missing, extra: pool }
}

// ===================== 内容校验 =====================

/** 解析一个数据表文件并检查每条记录；返回记录数。问题在导入时就报出来，而不是等到恢复中途才失败。 */
function parseTableRows(table: BackupTable, entry: ZipEntry, bytes: Uint8Array): number {
  let rows: unknown
  try {
    rows = JSON.parse(decoder.decode(bytes))
  } catch {
    throw new ImportError(`数据文件不是有效的 JSON：${entry.name}`)
  }
  if (!Array.isArray(rows)) throw new ImportError(`数据文件内容不是记录数组：${entry.name}`)
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row))
      throw new ImportError(`数据表 ${table} 含有无效记录：${entry.name}`)
    for (const [column, value] of Object.entries(row)) {
      if (!/^[a-z_]+$/.test(column)) throw new ImportError(`数据表 ${table} 含有无效字段名「${column}」：${entry.name}`)
      if (value === null) continue
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new ImportError(`数据表 ${table} 的字段 ${column} 含有无效数值`)
      } else if (typeof value !== 'string' && typeof value !== 'boolean') {
        throw new ImportError(`数据表 ${table} 的字段 ${column} 含有不支持的数据类型`)
      }
    }
  }
  return rows.length
}

/** 从备份清单得出应有的文件列表。当前格式（v4）的清单只记录位置；旧版（v1–v3）把表数据和对象清单内联在清单里。 */
function readExpectation(entry: ZipEntry, bytes: Uint8Array): Expectation {
  let manifest: BackupManifest
  try {
    manifest = JSON.parse(decoder.decode(bytes))
  } catch {
    throw new ImportError('备份清单不是有效的 JSON，压缩包可能已损坏')
  }
  if (manifest?.format !== 'trading-journal-full-backup' || ![1, 2, 3, 4].includes(manifest.version)) {
    throw new ImportError('不是本系统的备份包：清单格式无效')
  }
  const tables: ExpectedTable[] = []
  if (isChunkedBackup(manifest)) {
    // 页号是每张表在清单里的顺序，与导出时的命名规则一致。
    const counters = new Map<string, number>()
    for (const chunk of manifest.table_chunks ?? []) {
      if (LEGACY_REMOVED_BACKUP_TABLES.has(chunk.table)) continue
      if (!TABLE_NAMES.has(chunk.table)) throw new ImportError(`备份清单里有未知的数据表：${chunk.table}`)
      const page = counters.get(chunk.table) ?? 0
      counters.set(chunk.table, page + 1)
      tables.push({ table: chunk.table, page, rows: Number(chunk.row_count), bytes: Number(chunk.byte_size) })
    }
  } else {
    for (const [table, rows] of Object.entries(manifest.tables ?? {})) {
      if (LEGACY_REMOVED_BACKUP_TABLES.has(table)) continue
      if (!TABLE_NAMES.has(table) || !Array.isArray(rows)) throw new ImportError(`备份清单里的数据表 ${table} 无效`)
      tables.push({ table: table as BackupTable, page: 0, rows: rows.length, bytes: null })
    }
  }
  return {
    legacy: !isChunkedBackup(manifest),
    label: typeof manifest.label === 'string' ? manifest.label.trim() : '',
    created_at: typeof manifest.created_at === 'string' ? manifest.created_at : '',
    warnings:
      'warnings' in manifest && Array.isArray(manifest.warnings)
        ? manifest.warnings.filter((item): item is string => typeof item === 'string').slice(0, 5)
        : [],
    tables,
    objects: Number(isChunkedBackup(manifest) ? manifest.object_count : manifest.objects?.length)
  }
}

type ImageMeta = { mime: Record<string, string>; telegram: Record<string, number> }

/**
 * 图片记录决定每个文件恢复后的类型和来源：
 * - R2 图片：清单里没有保存文件类型，用图片记录的 mime_type；
 * - Telegram 图床的图片：导出包里没有对象清单，按备份时的命名规则 charts/telegram/<ID>.<扩展名> 反推是哪条图片记录，
 *   恢复后才能把记录切换成 R2。
 */
function buildImageMeta(rows: Record<string, unknown>[]): ImageMeta {
  const meta: ImageMeta = { mime: {}, telegram: {} }
  for (const row of rows) {
    if (row.storage === 'tg') {
      const extension = String(row.filename || '').match(/\.[a-z0-9]{1,5}$/i)?.[0] || '.jpg'
      const key = `charts/telegram/${row.id}${extension}`
      meta.telegram[key] = Number(row.id)
      if (typeof row.mime_type === 'string' && row.mime_type) meta.mime[key] = row.mime_type
    } else if (typeof row.key === 'string' && row.key && typeof row.mime_type === 'string' && row.mime_type) {
      meta.mime[row.key] = row.mime_type
    }
  }
  return meta
}

function contentTypeFor(key: string, meta: ImageMeta): string {
  const extension = key.split('.').pop() || ''
  return meta.mime[key] || MIME_BY_EXTENSION[extension.toLowerCase()] || 'application/octet-stream'
}

// ===================== Workflow =====================

/** 执行一步：存储类错误按配置重试；压缩包内容问题直接结束，不浪费重试时间。 */
async function contentStep<T extends Rpc.Serializable<T>>(
  step: WorkflowStep,
  name: string,
  run: () => Promise<T>
): Promise<T> {
  const outcome = await step.do(name, RETRY, async (): Promise<StepOutcome<T>> => {
    try {
      return { ok: true, value: await run() }
    } catch (error) {
      if (error instanceof ImportError || error instanceof ZipFormatError) return { ok: false, error: error.message }
      throw error
    }
  })
  if (!outcome.ok) throw new ImportError(outcome.error)
  return outcome.value
}

/** 导入结束后不再需要的大文件：上传分块、目录扫描结果、图片索引。登记信息和结果继续保留到过期。 */
async function deleteImportWorkFiles(env: Bindings, jobId: string): Promise<void> {
  for (const name of ['parts/', 'plan/']) await deletePrefix(env.BUCKET, importPath(jobId, name))
  await env.BUCKET.delete(importPath(jobId, 'image-meta.json'))
}

/**
 * 把上传好的 ZIP 还原成一份服务器端备份。失败时不抛出，而是写入 failed.json 并返回 ok:false，
 * 让前端能拿到可读的失败原因（Workflow 实例本身正常结束）。
 * verify 由调用方注入：用现有的备份校验流程把新备份完整复核一遍。
 */
export async function runBackupImport(
  env: Bindings,
  step: WorkflowStep,
  jobId: string,
  verify: (backupId: string) => Promise<unknown>
) {
  let backupId: string | null = null
  let registered = false
  const writeProgress = (stage: ImportStage, done: number, total: number) =>
    env.BUCKET.put(importPath(jobId, 'progress.json'), JSON.stringify({ stage, done, total }))
  try {
    await step.do('导入-清理过期上传', { retries: { limit: 2, delay: '5 seconds' }, timeout: '10 minutes' }, () =>
      pruneExpiredImports(env)
    )

    const parts = await contentStep(step, '导入-核对上传分块', async () => {
      const meta = await readImportUpload(env, jobId)
      if (!meta) throw new ImportError('上传任务不存在或已过期，请重新选择文件')
      const prefix = importPath(jobId, 'parts/')
      const listed = await env.BUCKET.list({ prefix, limit: 1000 })
      const sizes = new Map(listed.objects.map((object) => [object.key.slice(prefix.length), object.size]))
      const uploaded: ZipPart[] = []
      for (let index = 0; index < meta.parts; index++) {
        const expected = importPartLength(meta, index)!
        if (sizes.get(String(index)) !== expected)
          throw new ImportError(`上传数据不完整（第 ${index + 1} 块），请重新导入`)
        uploaded.push({ key: `${prefix}${index}`, size: expected })
      }
      if (sizes.size !== uploaded.length) throw new ImportError('上传数据与登记不一致，请重新导入')
      return uploaded
    })

    // 1. 定位并扫描中央目录，只留下清单、数据表和图片三类条目。
    const directory = await contentStep(step, '导入-读取压缩包目录', async () =>
      new ZipReader(env.BUCKET, parts).directory()
    )
    const directoryEnd = directory.offset + directory.size
    const scanPages: { tables: { table: BackupTable; page: number }[]; objects: number; manifest: boolean }[] = []
    let cursor = directory.offset
    let entries = 0
    while (cursor < directoryEnd) {
      const start = cursor
      const pageIndex = scanPages.length
      const scanned = await contentStep(step, `导入-扫描文件目录-${pageIndex}`, async () => {
        const zip = new ZipReader(env.BUCKET, parts)
        let bytes = await zip.read(start, Math.min(SCAN_BYTES, directoryEnd - start))
        const page: ScanPage = { tables: [], objects: [], manifest: null }
        let position = 0
        let count = 0
        while (position < bytes.length) {
          let parsed = parseCentralEntry(bytes, position, directory.base)
          if (!parsed && position === 0) {
            // 单个条目比一次读到的目录还长（文件名、附加字段或注释接近 64 KB）：按实际长度再读一次。
            if (bytes.length < 46) throw new ImportError('压缩包目录损坏：条目不完整')
            const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
            const needed = 46 + header.getUint16(28, true) + header.getUint16(30, true) + header.getUint16(32, true)
            if (needed > directoryEnd - start) throw new ImportError('压缩包目录损坏：条目超出目录范围')
            bytes = await zip.read(start, needed)
            parsed = parseCentralEntry(bytes, position, directory.base)
          }
          // 这一条跨到了下一页：留到下一次读取。
          if (!parsed) break
          const entry = parsed.entry
          position += parsed.length
          count++
          const path = normalizeZipEntryName(entry.name)
          if (!path) continue
          const classified = classifyImportPath(path)
          const named = { ...entry, name: path }
          if (classified.kind === 'manifest') {
            if (page.manifest) throw new ImportError('压缩包里有多个 manifest.json')
            page.manifest = named
          } else if (classified.kind === 'object') page.objects.push(named)
          else if (classified.kind === 'table')
            page.tables.push({ table: classified.table, page: classified.page, entry: named })
        }
        await env.BUCKET.put(importPath(jobId, `plan/${pageIndex}.json`), JSON.stringify(page))
        return {
          count,
          next: start + position,
          tables: page.tables.map(({ table, page: index }) => ({ table, page: index })),
          objects: page.objects.length,
          manifest: Boolean(page.manifest)
        }
      })
      if (scanned.next <= start) throw new ImportError('压缩包目录损坏：条目超出目录范围')
      cursor = scanned.next
      entries += scanned.count
      const { count: _count, next: _next, ...summary } = scanned
      scanPages.push(summary)
    }
    if (entries !== directory.entries) throw new ImportError('压缩包目录损坏：文件总数与记录不符')

    // 2. 读清单，得到「应该有哪些数据文件、多少个图片」。
    const manifestPage = scanPages.findIndex((page) => page.manifest)
    if (manifestPage < 0)
      throw new ImportError('压缩包内没有找到 manifest.json，请选择由本系统「导出到本地」生成的 ZIP')
    const expectation = await contentStep(step, '导入-读取备份清单', async () => {
      const page = await readJson<ScanPage>(env, importPath(jobId, `plan/${manifestPage}.json`))
      if (!page?.manifest)
        throw new ImportError('压缩包内没有找到 manifest.json，请选择由本系统「导出到本地」生成的 ZIP')
      if (page.manifest.size > IMPORT_MAX_ENTRY_BYTES) throw new ImportError('备份清单异常：manifest.json 过大')
      return readExpectation(page.manifest, await new ZipReader(env.BUCKET, parts).open(page.manifest))
    })

    // 3. 清单与压缩包实际内容逐项核对：缺文件、多文件或数量对不上都不导入。
    const tableFiles = scanPages.flatMap((page, pageIndex) =>
      page.tables.map((table, index) => ({ pageIndex, index, table: table.table, page: table.page }))
    )
    const { missing, extra } = diffNames(
      expectation.tables.map((item) => tableFileName(expectation.legacy, item.table, item.page)),
      tableFiles.map((file) => tableFileName(expectation.legacy, file.table, file.page))
    )
    if (missing.length) throw new ImportError(`压缩包缺少数据文件：${missing.slice(0, 3).join('、')}`)
    if (extra.length) throw new ImportError(`压缩包里有备份清单未记录的数据文件：${extra.slice(0, 3).join('、')}`)
    const objectTotal = scanPages.reduce((sum, page) => sum + page.objects, 0)
    if (objectTotal !== expectation.objects) {
      throw new ImportError(`压缩包内的文件数（${objectTotal}）与备份清单记录（${expectation.objects}）不一致`)
    }
    const tableOrder = new Map<string, number>(BACKUP_TABLES.map((table, index) => [table, index]))
    tableFiles.sort(
      (left, right) => tableOrder.get(left.table)! - tableOrder.get(right.table)! || left.page - right.page
    )

    // 4. 先登记一条「备份中」的记录：导入过程中能在大名单里看到进度；万一任务中途被终止，
    //    它会像其他超时的备份任务一样被标记为失败，可以手动删除，不会留下无人认领的文件。
    const newBackupId = crypto.randomUUID()
    backupId = newBackupId
    const label = `导入 · ${(expectation.label || '本地备份包').replace(/^导入 · /, '').trim() || '本地备份包'}`.slice(
      0,
      80
    )
    const backupRoot = `${BACKUP_PREFIX}${newBackupId}`
    await step.do('导入-登记备份记录', RETRY, async () => {
      await env.DB.prepare(
        "INSERT INTO backups(id,label,status,manifest_key,workflow_instance_id,backup_mode) VALUES(?,?, 'running',?,?,'incremental')"
      )
        .bind(newBackupId, label, `${backupRoot}/manifest.json`, jobId)
        .run()
      await writeProgress('tables', 0, tableFiles.length)
      return { id: newBackupId }
    })
    registered = true

    // 5. 数据表：逐个文件读出、校验 CRC 与记录内容，原样写入新备份。
    const expectedByKey = new Map(expectation.tables.map((item) => [`${item.table}:${item.page}`, item]))
    const tableChunks: BackupTableChunk[] = []
    for (let offset = 0; offset < tableFiles.length; offset += TABLE_FILES_PER_STEP) {
      const batch = tableFiles.slice(offset, offset + TABLE_FILES_PER_STEP)
      const chunks = await contentStep(step, `导入-数据表-${offset / TABLE_FILES_PER_STEP}`, async () => {
        const zip = new ZipReader(env.BUCKET, parts)
        const pages = new Map<number, ScanPage>()
        const output: BackupTableChunk[] = []
        for (const file of batch) {
          let plan = pages.get(file.pageIndex)
          if (!plan) {
            const loaded = await readJson<ScanPage>(env, importPath(jobId, `plan/${file.pageIndex}.json`))
            if (!loaded) throw new Error('导入扫描结果缺失，请重新导入')
            plan = loaded
          }
          pages.set(file.pageIndex, plan)
          const entry = plan.tables[file.index]?.entry
          if (!entry)
            throw new ImportError(`压缩包缺少数据文件：${tableFileName(expectation.legacy, file.table, file.page)}`)
          if (entry.size > IMPORT_MAX_ENTRY_BYTES) throw new ImportError(`文件过大，不是本系统的备份包：${entry.name}`)
          const expected = expectedByKey.get(`${file.table}:${file.page}`)!
          const bytes = await zip.open(entry)
          const rows = parseTableRows(file.table, entry, bytes)
          if (rows !== expected.rows)
            throw new ImportError(
              `数据表 ${file.table} 第 ${file.page + 1} 段有 ${rows} 条记录，与备份清单记录的 ${expected.rows} 条不符`
            )
          if (expected.bytes !== null && bytes.byteLength !== expected.bytes)
            throw new ImportError(`数据表 ${file.table} 第 ${file.page + 1} 段的大小与备份清单不符`)
          const key = `${backupRoot}/tables/${file.table}-${file.page}.json`
          await env.BUCKET.put(key, bytes, { httpMetadata: JSON_TYPE })
          output.push({ table: file.table, key, row_count: rows, byte_size: bytes.byteLength })
        }
        await writeProgress('tables', Math.min(offset + batch.length, tableFiles.length), tableFiles.length)
        return output
      })
      tableChunks.push(...chunks)
    }

    // 6. 图片记录 → 文件类型与 Telegram 来源的对照表。
    const imageMetaKey = importPath(jobId, 'image-meta.json')
    await contentStep(step, '导入-建立图片索引', async () => {
      const rows: Record<string, unknown>[] = []
      for (const chunk of tableChunks) {
        if (chunk.table !== 'images') continue
        const object = await env.BUCKET.get(chunk.key)
        if (!object) throw new Error('数据表文件写入后读取失败，请重新导入')
        rows.push(...(JSON.parse(await object.text()) as Record<string, unknown>[]))
      }
      const meta = buildImageMeta(rows)
      await env.BUCKET.put(imageMetaKey, JSON.stringify(meta))
      return { mime: Object.keys(meta.mime).length, telegram: Object.keys(meta.telegram).length }
    })

    // 7. 图片文件：读出并校验后按内容指纹写入共享备份对象池，每 50 个写一页对象清单。
    const objectChunks: BackupObjectChunk[] = []
    const pending: ImportedObject[] = []
    let objectPage = 0
    let objectDone = 0
    const flushObjects = async (force: boolean) => {
      if (!pending.length || (!force && pending.length < OBJECT_PAGE_SIZE)) return
      const batch = pending.splice(0, OBJECT_PAGE_SIZE)
      const items = batch.map(({ reused: _reused, ...item }) => item)
      const index = objectPage
      // 步骤的返回值必须能被 Workflow 保存：R2 写入结果不能直接返回。
      await step.do(`导入-写入文件清单-${index}`, RETRY, async () => {
        await env.BUCKET.put(`${backupRoot}/object-pages/${index}.json`, JSON.stringify(items), {
          httpMetadata: JSON_TYPE
        })
      })
      objectChunks.push({
        key: `${backupRoot}/object-pages/${index}.json`,
        object_count: items.length,
        total_size: batch.reduce((sum, item) => sum + item.size, 0),
        reused_object_count: batch.filter((item) => item.reused).length
      })
      objectPage++
    }
    let stepIndex = 0
    for (let pageIndex = 0; pageIndex < scanPages.length; pageIndex++) {
      const total = scanPages[pageIndex].objects
      for (let from = 0; from < total; from += OBJECTS_PER_STEP) {
        const to = Math.min(from + OBJECTS_PER_STEP, total)
        const doneBefore = objectDone
        const items = await contentStep(step, `导入-图片文件-${stepIndex++}`, async () => {
          const plan = await readJson<ScanPage>(env, importPath(jobId, `plan/${pageIndex}.json`))
          if (!plan) throw new Error('导入扫描结果缺失，请重新导入')
          const meta = await readJson<ImageMeta>(env, imageMetaKey)
          if (!meta) throw new Error('图片索引缺失，请重新导入')
          const zip = new ZipReader(env.BUCKET, parts)
          const output: ImportedObject[] = []
          for (const entry of plan.objects.slice(from, to)) {
            if (entry.size > IMPORT_MAX_ENTRY_BYTES)
              throw new ImportError(`文件过大，不是本系统的备份包：${entry.name}`)
            const bytes = await zip.open(entry)
            const key = entry.name.slice('objects/'.length)
            const fingerprint = await sha256Hex(bytes)
            const backupKey = `${BACKUP_PREFIX}objects/${fingerprint}-${bytes.byteLength}`
            let reused = false
            if (await env.BUCKET.head(backupKey)) reused = true
            else await env.BUCKET.put(backupKey, bytes, { httpMetadata: { contentType: contentTypeFor(key, meta) } })
            const imageId = meta.telegram[key]
            output.push({
              key,
              backup_key: backupKey,
              size: bytes.byteLength,
              etag: fingerprint,
              uploaded: new Date().toISOString(),
              ...(imageId ? { image_id: imageId, storage: 'tg' as const } : {}),
              reused
            })
          }
          await writeProgress('objects', doneBefore + output.length, objectTotal)
          return output
        })
        objectDone += items.length
        pending.push(...items)
        await flushObjects(false)
      }
    }
    await flushObjects(true)

    // 8. 写清单，把记录更新为「已完成」——从这一刻起它就是一份普通的服务器端备份。
    const rowCount = tableChunks.reduce((sum, chunk) => sum + chunk.row_count, 0)
    const databaseBytes = tableChunks.reduce((sum, chunk) => sum + chunk.byte_size, 0)
    const objectCount = objectChunks.reduce((sum, chunk) => sum + chunk.object_count, 0)
    const totalSize = databaseBytes + objectChunks.reduce((sum, chunk) => sum + chunk.total_size, 0)
    const reusedCount = objectChunks.reduce((sum, chunk) => sum + chunk.reused_object_count, 0)
    const warningText = expectation.warnings.length
      ? `有 ${expectation.warnings.length} 个文件未能备份：${expectation.warnings.slice(0, 2).join('；')}`.slice(0, 500)
      : null
    const result = await step.do('导入-写入备份清单', RETRY, async () => {
      const manifest: ChunkedBackupManifest = {
        format: 'trading-journal-full-backup',
        version: 4,
        id: newBackupId,
        label,
        created_at: expectation.created_at || new Date().toISOString(),
        table_chunks: tableChunks,
        object_chunks: objectChunks,
        table_count: BACKUP_TABLES.length,
        row_count: rowCount,
        object_count: objectCount,
        reused_object_count: reusedCount,
        total_size: totalSize,
        ...(expectation.warnings.length ? { warnings: expectation.warnings } : {})
      }
      await env.BUCKET.put(`${backupRoot}/manifest.json`, JSON.stringify(manifest), { httpMetadata: JSON_TYPE })
      await env.DB.prepare(
        "UPDATE backups SET status='completed',table_count=?,row_count=?,object_count=?,reused_object_count=?,total_size=?,error=?,completed_at=datetime('now') WHERE id=?"
      )
        .bind(BACKUP_TABLES.length, rowCount, objectCount, reusedCount, totalSize, warningText, newBackupId)
        .run()
      return { backup_id: newBackupId, label, row_count: rowCount, object_count: objectCount, total_size: totalSize }
    })

    // 9. 用现有的备份校验流程完整复核一遍（清单里的每个数据块、每个文件都在）。
    await step.do('导入-登记复核进度', async () => {
      await writeProgress('verify', 0, 1)
    })
    await verify(newBackupId)

    await step.do('导入-完成', async () => {
      await env.BUCKET.put(importPath(jobId, 'done.json'), JSON.stringify(result))
      await deleteImportWorkFiles(env, jobId)
    })
    return { ok: true, ...result }
  } catch (error) {
    const reason = String(error instanceof Error ? error.message : error).slice(0, 500)
    await env.BUCKET.put(
      importPath(jobId, 'failed.json'),
      JSON.stringify({ error: reason, at: new Date().toISOString() })
    ).catch(() => {})
    // 失败的导入不留半份备份：删掉登记和清单文件。已写入共享对象池的文件按内容寻址，由备份对象清理回收。
    if (registered)
      await env.DB.prepare('DELETE FROM backups WHERE id=?')
        .bind(backupId)
        .run()
        .catch(() => {})
    if (backupId) await deletePrefix(env.BUCKET, `${BACKUP_PREFIX}${backupId}/`).catch(() => {})
    await deleteImportWorkFiles(env, jobId).catch(() => {})
    return { ok: false, error: reason }
  }
}
