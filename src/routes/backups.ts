import type { Context, Hono } from 'hono'
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers'
import type { AppEnv, Bindings } from '../app-types'
import { sha256Bytes, sha256Text } from '../lib/crypto'
import { journalDateKey } from '../lib/stats'
import { ensureSensitiveConfigEncrypted, getAllConfig } from '../services/config'
import { createMaintenanceJob, updateMaintenanceJob } from '../services/maintenance-jobs'
import { runDisciplineWorkflowAction } from '../services/discipline-jobs'
import { executeScheduledTaskRun, type SchedulerBackupRunner } from '../services/scheduler-runner'
import {
  exportDownloadResponse,
  isValidExportJobId,
  pruneExpiredExports,
  readExportMeta,
  readExportStatus,
  runBackupExport
} from '../services/backup-export'
import {
  abortImport,
  importPartLength,
  isValidImportJobId,
  pruneExpiredImports,
  readImportStatus,
  readImportUpload,
  runBackupImport,
  saveImportPart,
  startImportUpload
} from '../services/backup-import'
import {
  BACKUP_DELETE_ORDER,
  BACKUP_PREFIX,
  BACKUP_TABLES,
  isBackupTable,
  isChunkedBackup,
  omitLegacyColumns,
  type BackupManifest,
  type BackupObject,
  type BackupObjectChunk,
  type BackupTable,
  type BackupTableChunk,
  type ChunkedBackupManifest
} from '../lib/backup-format'
import type { BackupWorkflowParams } from '../workflows/types'
import { deleteStoredImage, serveTelegramImage } from './images'

// 备份默认标签里的日期：按北京时间取（cron 在北京时间 02:00 运行，按 UTC 取会标成前一天），格式与历史标签一致。
function backupLabelDate(date: Date = new Date()): string {
  return journalDateKey(date).replace(/-/g, '/')
}

export async function runChunkedBackup(
  env: Bindings,
  step: WorkflowStep,
  id: string,
  labelValue: string,
  stepPrefix: string
) {
  const label = labelValue.trim().slice(0, 80) || `完整备份 ${backupLabelDate()}`
  const tableChunks: BackupTableChunk[] = [],
    objectChunks: BackupObjectChunk[] = []
  let rowCount = 0,
    databaseBytes = 0
  await step.do(`${stepPrefix}-加密敏感配置`, { retries: { limit: 3, delay: '2 seconds' }, timeout: '2 minutes' }, () =>
    ensureSensitiveConfigEncrypted(env)
  )
  for (const table of BACKUP_TABLES) {
    let offset = 0,
      page = 0
    while (true) {
      const chunk = await step.do(
        `${stepPrefix}-数据表-${table}-${page}`,
        { retries: { limit: 3, delay: '2 seconds' }, timeout: '2 minutes' },
        async () => {
          const rows = await env.DB.prepare(`SELECT * FROM ${table} ORDER BY rowid LIMIT 250 OFFSET ?`)
            .bind(offset)
            .all<Record<string, unknown>>()
          if (!rows.results.length) return { key: '', row_count: 0, byte_size: 0 }
          const body = JSON.stringify(rows.results),
            key = `${BACKUP_PREFIX}${id}/tables/${table}-${page}.json`
          await env.BUCKET.put(key, body, { httpMetadata: { contentType: 'application/json; charset=utf-8' } })
          return { key, row_count: rows.results.length, byte_size: new TextEncoder().encode(body).byteLength }
        }
      )
      if (!chunk.row_count) break
      tableChunks.push({ table, ...chunk })
      rowCount += chunk.row_count
      databaseBytes += chunk.byte_size
      if (databaseBytes > 24 * 1024 * 1024) throw new Error('数据库快照超过 24 MB，请改用 D1 离线导出')
      offset += chunk.row_count
      page++
    }
  }

  let cursor: string | null = null,
    page = 0,
    objectCount = 0,
    reusedObjectCount = 0,
    totalSize = 0
  do {
    const chunk = await step.do(
      `${stepPrefix}-R2-${page}`,
      { retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '10 minutes' },
      async () => {
        const listed = await env.BUCKET.list({ prefix: 'charts/', cursor: cursor || undefined, limit: 50 })
        const metadata: BackupObject[] = []
        let reused = 0,
          size = 0
        for (const object of listed.objects) {
          const fingerprint =
            String(object.etag || '')
              .replace(/[^a-z0-9]/gi, '')
              .toLowerCase() || (await sha256Text(`${object.key}:${object.size}:${object.uploaded.toISOString()}`))
          const backupKey = `${BACKUP_PREFIX}objects/${fingerprint}-${object.size}`
          if (await env.BUCKET.head(backupKey)) reused++
          else {
            const source = await env.BUCKET.get(object.key)
            if (!source || !('body' in source)) throw new Error(`备份对象读取失败：${object.key}`)
            await env.BUCKET.put(backupKey, source.body, {
              httpMetadata: source.httpMetadata,
              customMetadata: source.customMetadata
            })
          }
          metadata.push({
            key: object.key,
            backup_key: backupKey,
            size: object.size,
            etag: object.etag,
            uploaded: object.uploaded.toISOString()
          })
          size += object.size
        }
        const key = `${BACKUP_PREFIX}${id}/object-pages/${page}.json`
        if (metadata.length)
          await env.BUCKET.put(key, JSON.stringify(metadata), {
            httpMetadata: { contentType: 'application/json; charset=utf-8' }
          })
        return {
          key: metadata.length ? key : '',
          object_count: metadata.length,
          total_size: size,
          reused_object_count: reused,
          cursor: listed.truncated ? listed.cursor : null
        }
      }
    )
    if (chunk.object_count) {
      objectChunks.push({
        key: chunk.key,
        object_count: chunk.object_count,
        total_size: chunk.total_size,
        reused_object_count: chunk.reused_object_count
      })
      objectCount += chunk.object_count
      totalSize += chunk.total_size
      reusedObjectCount += chunk.reused_object_count
    }
    cursor = chunk.cursor
    page++
  } while (cursor)

  // Telegram 图床的图片不在 R2 里：逐张下载后写入共享对象池。
  // 否则「完整备份」只有数据库记录，没有图片本体。单张失败只记警告，不让整份备份失败。
  const telegram = await backupTelegramImages(env, step, id, stepPrefix)
  objectChunks.push(...telegram.chunks)
  objectCount += telegram.object_count
  totalSize += telegram.total_size
  reusedObjectCount += telegram.reused_object_count
  const warnings = telegram.warnings

  // 总大小 = 数据库快照 + 全部文件；只统计文件时，图片全在 Telegram 的账号会显示 0 B。
  const totalSizeWithDatabase = totalSize + databaseBytes
  const warningText = warnings.length
    ? `有 ${warnings.length} 个文件未能备份：${warnings.slice(0, 2).join('；')}`.slice(0, 500)
    : null
  const manifest: ChunkedBackupManifest = {
    format: 'trading-journal-full-backup',
    version: 4,
    id,
    label,
    created_at: new Date().toISOString(),
    table_chunks: tableChunks,
    object_chunks: objectChunks,
    table_count: BACKUP_TABLES.length,
    row_count: rowCount,
    object_count: objectCount,
    reused_object_count: reusedObjectCount,
    total_size: totalSizeWithDatabase,
    warnings
  }
  await step.do(
    `${stepPrefix}-写入清单`,
    { retries: { limit: 3, delay: '2 seconds' }, timeout: '2 minutes' },
    async () => {
      await env.BUCKET.put(`${BACKUP_PREFIX}${id}/manifest.json`, JSON.stringify(manifest), {
        httpMetadata: { contentType: 'application/json; charset=utf-8' }
      })
      await env.DB.prepare(
        `UPDATE backups SET status='completed',table_count=?,row_count=?,object_count=?,reused_object_count=?,total_size=?,error=?,completed_at=datetime('now') WHERE id=?`
      )
        .bind(BACKUP_TABLES.length, rowCount, objectCount, reusedObjectCount, totalSizeWithDatabase, warningText, id)
        .run()
    }
  )
  return {
    id,
    label,
    table_count: BACKUP_TABLES.length,
    row_count: rowCount,
    object_count: objectCount,
    reused_object_count: reusedObjectCount,
    total_size: totalSizeWithDatabase,
    warnings
  }
}

type TelegramBackupResult = {
  chunks: BackupObjectChunk[]
  object_count: number
  total_size: number
  reused_object_count: number
  warnings: string[]
}
// 每步只处理 10 张图，避免单步内存占用过高（单张最大 10MB）。
const TELEGRAM_BACKUP_PAGE_SIZE = 10
// download 仅用于测试替换 Telegram 下载实现，线上保持 serveTelegramImage。
export async function backupTelegramImages(
  env: Bindings,
  step: WorkflowStep,
  id: string,
  stepPrefix: string,
  download: typeof serveTelegramImage = serveTelegramImage
): Promise<TelegramBackupResult> {
  const chunks: BackupObjectChunk[] = [],
    warnings: string[] = []
  let lastId = 0,
    page = 0,
    objectCount = 0,
    totalSize = 0,
    reusedObjectCount = 0
  while (true) {
    const chunk = await step.do(
      `${stepPrefix}-Telegram图片-${page}`,
      { retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '10 minutes' },
      async () => {
        const rows = await env.DB.prepare(
          "SELECT id,key,mime_type,filename FROM images WHERE storage='tg' AND key IS NOT NULL AND key<>'' AND id>? ORDER BY id LIMIT ?"
        )
          .bind(lastId, TELEGRAM_BACKUP_PAGE_SIZE)
          .all<{ id: number; key: string; mime_type: string | null; filename: string | null }>()
        if (!rows.results.length)
          return {
            last_id: lastId,
            page_key: '',
            object_count: 0,
            total_size: 0,
            reused_object_count: 0,
            failed: 0,
            warnings: [] as string[]
          }
        const metadata: BackupObject[] = [],
          issues: string[] = []
        let reused = 0,
          size = 0,
          failed = 0
        for (const image of rows.results) {
          try {
            const response = await download(env, image.key, 'no-store')
            if (!response.ok) throw new Error((await response.text()).slice(0, 120) || `下载失败 (${response.status})`)
            const bytes = await response.arrayBuffer()
            const fingerprint = await sha256Bytes(bytes),
              backupKey = `${BACKUP_PREFIX}objects/${fingerprint}-${bytes.byteLength}`
            if (await env.BUCKET.head(backupKey)) reused++
            else
              await env.BUCKET.put(backupKey, bytes, { httpMetadata: { contentType: image.mime_type || 'image/jpeg' } })
            const extension = String(image.filename || '').match(/\.[a-z0-9]{1,5}$/i)?.[0] || '.jpg'
            metadata.push({
              key: `charts/telegram/${image.id}${extension}`,
              backup_key: backupKey,
              size: bytes.byteLength,
              etag: fingerprint,
              uploaded: new Date().toISOString(),
              image_id: image.id,
              storage: 'tg'
            })
            size += bytes.byteLength
          } catch (error) {
            failed++
            issues.push(
              `${image.filename || `图片 ${image.id}`}：${error instanceof Error ? error.message : String(error)}`
            )
          }
        }
        const key = `${BACKUP_PREFIX}${id}/object-pages/tg-${page}.json`
        if (metadata.length)
          await env.BUCKET.put(key, JSON.stringify(metadata), {
            httpMetadata: { contentType: 'application/json; charset=utf-8' }
          })
        return {
          last_id: rows.results[rows.results.length - 1].id,
          page_key: metadata.length ? key : '',
          object_count: metadata.length,
          total_size: size,
          reused_object_count: reused,
          failed,
          warnings: issues
        }
      }
    )
    if (chunk.object_count) {
      chunks.push({
        key: chunk.page_key,
        object_count: chunk.object_count,
        total_size: chunk.total_size,
        reused_object_count: chunk.reused_object_count
      })
      objectCount += chunk.object_count
      totalSize += chunk.total_size
      reusedObjectCount += chunk.reused_object_count
    }
    warnings.push(...chunk.warnings)
    lastId = chunk.last_id
    if (!chunk.object_count && !chunk.failed) break
    page++
  }
  return { chunks, object_count: objectCount, total_size: totalSize, reused_object_count: reusedObjectCount, warnings }
}

async function verifyFullBackup(env: Bindings, backupId: string) {
  const record = await env.DB.prepare("SELECT manifest_key FROM backups WHERE id=? AND status='completed'")
    .bind(backupId)
    .first<{ manifest_key: string }>()
  if (!record?.manifest_key) throw new Error('备份不存在或尚未完成')
  const object = await env.BUCKET.get(record.manifest_key)
  if (!object) throw new Error('备份清单不存在')
  const manifest = await object.json<BackupManifest>()
  if (
    manifest.format !== 'trading-journal-full-backup' ||
    ![1, 2, 3, 4].includes(manifest.version) ||
    manifest.id !== backupId
  )
    throw new Error('备份清单格式无效')
  const missing: string[] = []
  if (isChunkedBackup(manifest)) {
    for (const chunk of manifest.table_chunks) if (!(await env.BUCKET.head(chunk.key))) missing.push(chunk.key)
    for (const chunk of manifest.object_chunks) {
      const page = await env.BUCKET.get(chunk.key)
      if (!page) {
        missing.push(chunk.key)
        continue
      }
      const items = await page.json<BackupObject[]>()
      for (const item of items) if (!(await env.BUCKET.head(item.backup_key))) missing.push(item.key)
    }
  } else for (const item of manifest.objects) if (!(await env.BUCKET.head(item.backup_key))) missing.push(item.key)
  if (missing.length) throw new Error(`备份缺少 ${missing.length} 个对象：${missing.slice(0, 3).join('、')}`)
  await env.DB.prepare("UPDATE backups SET verified_at=datetime('now') WHERE id=?").bind(backupId).run()
  return isChunkedBackup(manifest)
    ? {
        valid: true,
        table_count: manifest.table_count,
        row_count: manifest.row_count,
        object_count: manifest.object_count
      }
    : {
        valid: true,
        table_count: Object.keys(manifest.tables).length,
        row_count: Object.values(manifest.tables).reduce((sum, rows) => sum + rows.length, 0),
        object_count: manifest.objects.length
      }
}

async function verifyBackupWithSteps(env: Bindings, step: WorkflowStep, backupId: string, stepPrefix: string) {
  const manifestText = await step.do(`${stepPrefix}-读取校验清单`, async () => {
    const record = await env.DB.prepare("SELECT manifest_key FROM backups WHERE id=? AND status='completed'")
      .bind(backupId)
      .first<{ manifest_key: string }>()
    if (!record?.manifest_key) throw new Error('备份不存在或尚未完成')
    const object = await env.BUCKET.get(record.manifest_key)
    if (!object) throw new Error('备份清单不存在')
    const value = await object.json<BackupManifest>()
    if (
      value.format !== 'trading-journal-full-backup' ||
      ![1, 2, 3, 4].includes(value.version) ||
      value.id !== backupId
    )
      throw new Error('备份清单格式无效')
    return JSON.stringify(value)
  })
  const manifest = JSON.parse(manifestText) as BackupManifest
  if (!isChunkedBackup(manifest))
    return step.do(
      `${stepPrefix}-校验旧版备份`,
      { retries: { limit: 2, delay: '5 seconds' }, timeout: '15 minutes' },
      () => verifyFullBackup(env, backupId)
    )
  for (let index = 0; index < manifest.table_chunks.length; index++)
    await step.do(`${stepPrefix}-校验数据块-${index}`, async () => {
      if (!(await env.BUCKET.head(manifest.table_chunks[index].key)))
        throw new Error(`备份数据块缺失：${manifest.table_chunks[index].key}`)
    })
  for (let index = 0; index < manifest.object_chunks.length; index++)
    await step.do(
      `${stepPrefix}-校验对象块-${index}`,
      { retries: { limit: 3, delay: '3 seconds' }, timeout: '5 minutes' },
      async () => {
        const chunk = manifest.object_chunks[index],
          page = await env.BUCKET.get(chunk.key)
        if (!page) throw new Error(`备份对象清单缺失：${chunk.key}`)
        const objects = await page.json<BackupObject[]>(),
          missing: string[] = []
        for (const item of objects) if (!(await env.BUCKET.head(item.backup_key))) missing.push(item.key)
        if (missing.length) throw new Error(`备份缺少 ${missing.length} 个对象：${missing.slice(0, 3).join('、')}`)
      }
    )
  await step.do(`${stepPrefix}-登记校验结果`, async () => {
    await env.DB.prepare("UPDATE backups SET verified_at=datetime('now') WHERE id=?").bind(backupId).run()
    return { verified: true }
  })
  return {
    valid: true,
    table_count: manifest.table_count,
    row_count: manifest.row_count,
    object_count: manifest.object_count
  }
}

const BACKUP_OBJECT_PREFIX = `${BACKUP_PREFIX}objects/`
// 备份任务可能正在写入共享对象池；只回收至少 2 小时未更新的对象，避免误删进行中的备份。
const BACKUP_OBJECT_GC_MIN_AGE_MS = 2 * 60 * 60 * 1000

async function collectReferencedBackupObjectKeys(env: Bindings): Promise<Set<string>> {
  const referenced = new Set<string>()
  const backups = await env.DB.prepare("SELECT manifest_key FROM backups WHERE status='completed'").all<{
    manifest_key: string
  }>()
  for (const row of backups.results) {
    const object = await env.BUCKET.get(row.manifest_key)
    if (!object) continue
    const manifest = await object.json<BackupManifest>()
    if (isChunkedBackup(manifest)) {
      for (const chunk of manifest.object_chunks) {
        const page = await env.BUCKET.get(chunk.key)
        if (!page) continue
        const items = await page.json<BackupObject[]>()
        for (const item of items) referenced.add(item.backup_key)
      }
    } else for (const item of manifest.objects) referenced.add(item.backup_key)
  }
  return referenced
}

export async function runBackupObjectGc(
  env: Bindings,
  minAgeMs = BACKUP_OBJECT_GC_MIN_AGE_MS
): Promise<{
  scanned: number
  deleted: number
  referenced: number
  skipped_recent: number
  expired_exports: number
  expired_imports: number
}> {
  const referenced = await collectReferencedBackupObjectKeys(env)
  const cutoff = Date.now() - minAgeMs
  let cursor: string | undefined,
    scanned = 0,
    deleted = 0,
    skippedRecent = 0
  do {
    const listed = await env.BUCKET.list({ prefix: BACKUP_OBJECT_PREFIX, cursor, limit: 200 })
    for (const object of listed.objects) {
      scanned++
      if (object.uploaded.getTime() > cutoff) {
        skippedRecent++
        continue
      }
      if (referenced.has(object.key)) continue
      await env.BUCKET.delete(object.key)
      deleted++
    }
    cursor = listed.truncated ? listed.cursor : undefined
  } while (cursor)
  // 导出到本地的 ZIP 是临时文件，到期后一并回收；失败不影响对象清理的结果。
  const expiredExports = await pruneExpiredExports(env).catch(() => 0)
  // 导入用的上传分块同样是临时文件，一并回收；失败不影响对象清理的结果。
  const expiredImports = await pruneExpiredImports(env).catch(() => 0)
  return {
    scanned,
    deleted,
    referenced: referenced.size,
    skipped_recent: skippedRecent,
    expired_exports: expiredExports,
    expired_imports: expiredImports
  }
}

async function pruneBackups(env: Bindings, keep: number) {
  const rows = await env.DB.prepare("SELECT id FROM backups WHERE status='completed' ORDER BY created_at DESC").all<{
    id: string
  }>()
  const stale = rows.results.slice(Math.max(1, Math.min(30, keep)))
  for (const item of stale) {
    await deleteR2Prefix(env.BUCKET, `${BACKUP_PREFIX}${item.id}/`)
    await env.DB.prepare('DELETE FROM backups WHERE id=?').bind(item.id).run()
  }
  // 内容寻址对象可能被多个分块备份复用。这里不再把所有引用加载进一个 Set，
  // 避免数据量大时触发 Worker 128 MB 限制；共享对象由独立、可分页的 GC 任务处理。
  return { deleted: stale.length, reclaimed_objects: 0 }
}

async function runDeleteFolderWorkflow(env: Bindings, step: WorkflowStep, jobId: string, folderId: number) {
  const total = await step.do('统计待删除图片', async () => {
    const row = await env.DB.prepare('SELECT COUNT(*) AS count FROM images WHERE folder_id=?')
      .bind(folderId)
      .first<{ count: number }>()
    await updateMaintenanceJob(env, jobId, 'running', { progress: 0, total: Number(row?.count || 0) })
    return Number(row?.count || 0)
  })
  let lastId = 0,
    deleted = 0,
    page = 0
  while (true) {
    const images = await step.do(`读取文件夹图片-${page}`, async () => {
      const rows = await env.DB.prepare('SELECT id FROM images WHERE folder_id=? AND id>? ORDER BY id LIMIT 50')
        .bind(folderId, lastId)
        .all<{ id: number }>()
      return rows.results
    })
    if (!images.length) break
    for (const item of images) {
      await step.do(
        `删除文件夹图片-${item.id}`,
        { retries: { limit: 4, delay: '3 seconds', backoff: 'exponential' }, timeout: '2 minutes' },
        async () => {
          const record = await env.DB.prepare('SELECT * FROM images WHERE id=? AND folder_id=?')
            .bind(item.id, folderId)
            .first<any>()
          if (record) await deleteStoredImage(env, record)
          return { id: item.id, deleted: Boolean(record) }
        }
      )
      deleted++
      lastId = item.id
    }
    await step.do(`更新文件夹删除进度-${page}`, () =>
      updateMaintenanceJob(env, jobId, 'running', { progress: Math.min(deleted, total), total })
    )
    page++
  }
  await step.do('完成文件夹删除', async () => {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE share_links SET revoked_at=datetime('now') WHERE target_type='folder' AND target_id=? AND revoked_at IS NULL"
      ).bind(folderId),
      env.DB.prepare('DELETE FROM image_folders WHERE id=?').bind(folderId)
    ])
    await updateMaintenanceJob(env, jobId, 'completed', { progress: total, total, result: { deleted } })
  })
  return { deleted }
}

async function runReconcileImagesWorkflow(env: Bindings, step: WorkflowStep, jobId: string) {
  const total = await step.do('统计待对账图片', async () => {
    const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM images WHERE storage='r2'").first<{
      count: number
    }>()
    await updateMaintenanceJob(env, jobId, 'running', { progress: 0, total: Number(row?.count || 0) })
    return Number(row?.count || 0)
  })
  let lastId = 0,
    checked = 0,
    removed = 0,
    page = 0
  while (true) {
    const rows = await step.do(`读取对账图片-${page}`, async () => {
      const result = await env.DB.prepare("SELECT id,key FROM images WHERE storage='r2' AND id>? ORDER BY id LIMIT 50")
        .bind(lastId)
        .all<{ id: number; key: string }>()
      return result.results
    })
    if (!rows.length) break
    for (const row of rows) {
      const result = await step.do(
        `对账图片-${row.id}`,
        { retries: { limit: 3, delay: '2 seconds' }, timeout: '1 minute' },
        async () => {
          if (await env.BUCKET.head(row.key)) return { removed: false }
          const record = await env.DB.prepare('SELECT * FROM images WHERE id=?').bind(row.id).first<any>()
          if (record) await deleteStoredImage(env, record)
          return { removed: Boolean(record) }
        }
      )
      if (result.removed) removed++
      checked++
      lastId = row.id
    }
    await step.do(`更新图片对账进度-${page}`, () =>
      updateMaintenanceJob(env, jobId, 'running', { progress: checked, total })
    )
    page++
  }

  let cursor: string | null = null,
    orphanCount = 0,
    r2Page = 0
  do {
    const result = await step.do(`检查孤立对象-${r2Page}`, async () => {
      const listed = await env.BUCKET.list({ prefix: 'charts/', cursor: cursor || undefined, limit: 100 })
      const checks = listed.objects.length
        ? await env.DB.batch(
            listed.objects.map((object) => env.DB.prepare('SELECT id FROM images WHERE key=? LIMIT 1').bind(object.key))
          )
        : []
      const orphans = listed.objects.reduce(
        (count, _object, index) => count + (checks[index]?.results?.length ? 0 : 1),
        0
      )
      return { orphans, cursor: listed.truncated ? listed.cursor : null }
    })
    orphanCount += result.orphans
    cursor = result.cursor
    r2Page++
  } while (cursor)

  const final = { removed_stale_records: removed, orphan_r2_objects: orphanCount }
  await step.do('完成图片对账', () =>
    updateMaintenanceJob(env, jobId, 'completed', { progress: total, total, result: final })
  )
  return final
}

export class BackupWorkflow extends WorkflowEntrypoint<Bindings, BackupWorkflowParams> {
  async run(event: Readonly<WorkflowEvent<BackupWorkflowParams>>, step: WorkflowStep) {
    const params = event.payload || {},
      id = params.backupId || event.instanceId
    const action = params.action || 'backup'
    if (action === 'delete_folder') {
      if (!params.jobId || !Number.isInteger(params.folderId) || Number(params.folderId) <= 0)
        throw new Error('文件夹删除任务参数无效')
      try {
        return await runDeleteFolderWorkflow(this.env, step, params.jobId, Number(params.folderId))
      } catch (error) {
        await updateMaintenanceJob(this.env, params.jobId, 'failed', {
          error: String(error instanceof Error ? error.message : error).slice(0, 500)
        })
        throw error
      }
    }
    if (action === 'reconcile_images') {
      if (!params.jobId) throw new Error('图片对账任务参数无效')
      try {
        return await runReconcileImagesWorkflow(this.env, step, params.jobId)
      } catch (error) {
        await updateMaintenanceJob(this.env, params.jobId, 'failed', {
          error: String(error instanceof Error ? error.message : error).slice(0, 500)
        })
        throw error
      }
    }
    if (action === 'gc_backup_objects') {
      // 定时触发没有 jobId；手动触发才有，用于前端轮询任务状态。
      const jobId = params.jobId
      if (jobId)
        await step.do('登记备份对象清理任务', () =>
          updateMaintenanceJob(this.env, jobId!, 'running', { progress: 0, total: 1 })
        )
      try {
        const result = await step.do(
          '清理未引用备份对象',
          { retries: { limit: 2, delay: '10 seconds', backoff: 'exponential' }, timeout: '20 minutes' },
          () => runBackupObjectGc(this.env)
        )
        if (jobId)
          await step.do('完成备份对象清理', () =>
            updateMaintenanceJob(this.env, jobId!, 'completed', { progress: 1, total: 1, result })
          )
        return result
      } catch (error) {
        if (jobId)
          await updateMaintenanceJob(this.env, jobId, 'failed', {
            error: String(error instanceof Error ? error.message : error).slice(0, 500)
          })
        throw error
      }
    }
    if (action === 'export_backup') {
      if (!params.jobId || !params.backupId) throw new Error('导出任务参数无效')
      // 导出失败不抛出：runBackupExport 会写 failed.json 并返回 ok:false，供前端读取原因。
      return runBackupExport(this.env, step, params.backupId, params.jobId)
    }
    if (action === 'import_backup') {
      if (!params.jobId) throw new Error('导入任务参数无效')
      // 导入失败不抛出：runBackupImport 会写 failed.json 并返回 ok:false，供前端读取原因。
      // 新备份用现有的校验流程完整复核一遍，通过后才算导入完成。
      return runBackupImport(this.env, step, params.jobId, (backupId) =>
        verifyBackupWithSteps(this.env, step, backupId, '导入复核')
      )
    }
    if (
      action === 'discipline_review' ||
      action === 'discipline_single_analysis' ||
      action === 'discipline_upload_note'
    ) {
      return runDisciplineWorkflowAction(this.env, step, params)
    }
    if (action === 'scheduled_task') {
      if (!params.scheduledRunId) throw new Error('定时任务运行参数无效')
      // 内部自行捕获并写 failed 状态，不向 Workflow 抛异常，避免整体重跑导致重复备份或重复提醒。
      return executeScheduledTaskRun(this.env, params.scheduledRunId, step, getSchedulerBackupRunner())
    }
    if (action === 'verify_backup') {
      if (!params.jobId || !params.backupId) throw new Error('备份校验任务参数无效')
      try {
        await step.do('登记备份校验任务', () =>
          updateMaintenanceJob(this.env, params.jobId!, 'running', { progress: 0, total: 1 })
        )
        const result = await verifyBackupWithSteps(this.env, step, params.backupId, '手动校验')
        await step.do('完成备份校验', () =>
          updateMaintenanceJob(this.env, params.jobId!, 'completed', { progress: 1, total: 1, result })
        )
        return result
      } catch (error) {
        await updateMaintenanceJob(this.env, params.jobId, 'failed', {
          error: String(error instanceof Error ? error.message : error).slice(0, 500)
        })
        throw error
      }
    }
    if (action === 'restore_backup') {
      if (!params.jobId || !params.backupId) throw new Error('备份恢复任务参数无效')
      try {
        await step.do('登记恢复任务', () =>
          updateMaintenanceJob(this.env, params.jobId!, 'running', { progress: 0, total: 3 })
        )
        await verifyBackupWithSteps(this.env, step, params.backupId, '恢复目标')
        await step.do('更新恢复校验进度', () =>
          updateMaintenanceJob(this.env, params.jobId!, 'running', { progress: 1, total: 3 })
        )
        const safetyMeta = await step.do('登记恢复前安全备份', async () => {
          const target = await this.env.DB.prepare('SELECT label FROM backups WHERE id=?')
            .bind(params.backupId)
            .first<{ label: string }>()
          const safetyId = crypto.randomUUID(),
            safetyLabel = `恢复前自动备份 · ${target?.label || params.backupId}`.slice(0, 80)
          await this.env.DB.prepare(
            'INSERT OR IGNORE INTO backups(id,label,status,manifest_key,backup_mode) VALUES(?,?,?,?,?)'
          )
            .bind(safetyId, safetyLabel, 'running', `${BACKUP_PREFIX}${safetyId}/manifest.json`, 'incremental')
            .run()
          return { id: safetyId, label: safetyLabel }
        })
        const safety = await runChunkedBackup(this.env, step, safetyMeta.id, safetyMeta.label, '恢复前备份')
        await step.do('更新安全备份进度', () =>
          updateMaintenanceJob(this.env, params.jobId!, 'running', { progress: 2, total: 3 })
        )
        const targetManifestText = await step.do('读取恢复清单', async () => {
          const object = await this.env.BUCKET.get(`${BACKUP_PREFIX}${params.backupId}/manifest.json`)
          if (!object) throw new Error('备份清单不存在')
          return object.text()
        })
        const targetManifest = JSON.parse(targetManifestText) as BackupManifest
        const result = isChunkedBackup(targetManifest)
          ? await restoreChunkedBackupWithSteps(this.env, step, targetManifest, safety.id)
          : await step.do(
              '应用旧版完整备份',
              { retries: { limit: 2, delay: '10 seconds', backoff: 'exponential' }, timeout: '30 minutes' },
              () => restoreFullBackup(this.env, params.backupId!, safety)
            )
        await step.do('完成备份恢复', () =>
          updateMaintenanceJob(this.env, params.jobId!, 'completed', { progress: 3, total: 3, result })
        )
        return result
      } catch (error) {
        await updateMaintenanceJob(this.env, params.jobId, 'failed', {
          error: String(error instanceof Error ? error.message : error).slice(0, 500)
        })
        throw error
      }
    }
    // cron 处理器是手动创建实例的，event.schedule 恒为空；是否定时任务要看 params.scheduled。
    const label = (
      params.label || `${params.scheduled ? '自动定时备份' : '完整备份'} ${backupLabelDate(new Date(event.timestamp))}`
    ).slice(0, 80)
    try {
      await step.do('登记备份任务', { retries: { limit: 3, delay: '2 seconds' }, timeout: '1 minute' }, async () => {
        await this.env.DB.prepare(
          'INSERT OR IGNORE INTO backups(id,label,status,manifest_key,workflow_instance_id,backup_mode) VALUES(?,?,?,?,?,?)'
        )
          .bind(id, label, 'running', `${BACKUP_PREFIX}${id}/manifest.json`, event.instanceId, 'incremental')
          .run()
        return { id }
      })
      const result = await runChunkedBackup(this.env, step, id, label, '主备份')
      const verification = await verifyBackupWithSteps(this.env, step, id, '主备份')
      const retention = await step.do(
        '执行保留策略',
        { retries: { limit: 2, delay: '5 seconds' }, timeout: '10 minutes' },
        async () => {
          const config = await getAllConfig(this.env.DB, this.env.CONFIG_ENCRYPTION_KEY)
          const keep = Math.max(1, Math.min(30, Number(params.retention) || Number(config.backup_retention) || 7))
          return pruneBackups(this.env, keep)
        }
      )
      return { result, verification, retention }
    } catch (error) {
      await this.env.DB.prepare("UPDATE backups SET status='failed',error=?,completed_at=datetime('now') WHERE id=?")
        .bind(String(error instanceof Error ? error.message : error).slice(0, 500), id)
        .run()
      throw error
    }
  }
}

async function deleteR2Prefix(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 })
    if (page.objects.length) await bucket.delete(page.objects.map((object) => object.key))
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
}

export async function restoreBackupTables(
  db: D1Database,
  tables: Record<BackupTable, Record<string, unknown>[]>
): Promise<void> {
  const addedLater = new Set<BackupTable>([
    'image_folders',
    'daily_chart_images',
    'share_links',
    'discipline_reviews',
    'discipline_memories',
    'scheduled_tasks'
  ])
  for (const table of BACKUP_TABLES)
    if (!Array.isArray(tables[table])) {
      if (addedLater.has(table)) tables[table] = []
      else throw new Error(`备份缺少数据表：${table}`)
    }
  await db.batch([
    db.prepare('DELETE FROM sessions'),
    db.prepare('DELETE FROM login_attempts'),
    ...BACKUP_DELETE_ORDER.map((table) => db.prepare(`DELETE FROM ${table}`))
  ])
  for (const table of BACKUP_TABLES) {
    const rows = tables[table]
    for (let offset = 0; offset < rows.length; offset += 50) {
      const statements = rows.slice(offset, offset + 50).map((row) => {
        const cleaned = omitLegacyColumns(table, row)
        const columns = Object.keys(cleaned).filter((column) => /^[a-z_]+$/.test(column))
        if (!columns.length) throw new Error(`数据表 ${table} 包含无效记录`)
        return db
          .prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`)
          .bind(...columns.map((column) => cleaned[column] ?? null))
      })
      if (statements.length) await db.batch(statements)
    }
  }
}

export async function restoreChunkedBackupWithSteps(
  env: Bindings,
  step: WorkflowStep,
  manifest: ChunkedBackupManifest,
  safetyId: string
) {
  await step.do(
    '恢复-清空当前数据库',
    { retries: { limit: 3, delay: '3 seconds' }, timeout: '5 minutes' },
    async () => {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM sessions'),
        env.DB.prepare('DELETE FROM login_attempts'),
        ...BACKUP_DELETE_ORDER.map((table) => env.DB.prepare(`DELETE FROM ${table}`))
      ])
      return { cleared: true }
    }
  )
  let restoredRows = 0
  for (let index = 0; index < manifest.table_chunks.length; index++) {
    const chunk = manifest.table_chunks[index]
    // 旧备份里的脑图 / 规则表已移除：整块跳过，只恢复当前版本仍存在的表。
    if (!isBackupTable(chunk.table as string)) continue
    const result = await step.do(
      `恢复-数据块-${index}`,
      { retries: { limit: 4, delay: '3 seconds', backoff: 'exponential' }, timeout: '5 minutes' },
      async () => {
        const object = await env.BUCKET.get(chunk.key)
        if (!object) throw new Error(`备份数据块缺失：${chunk.key}`)
        const rows = await object.json<Record<string, unknown>[]>()
        for (let offset = 0; offset < rows.length; offset += 50) {
          const statements = rows.slice(offset, offset + 50).map((row) => {
            const cleaned = omitLegacyColumns(chunk.table, row)
            const columns = Object.keys(cleaned).filter((column) => /^[a-z_]+$/.test(column))
            if (!columns.length) throw new Error(`数据表 ${chunk.table} 包含无效记录`)
            return env.DB.prepare(
              `INSERT OR REPLACE INTO ${chunk.table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`
            ).bind(...columns.map((column) => cleaned[column] ?? null))
          })
          if (statements.length) await env.DB.batch(statements)
        }
        return { rows: rows.length }
      }
    )
    restoredRows += result.rows
  }

  let deletePage = 0
  while (true) {
    const removed = await step.do(
      `恢复-清理当前图片-${deletePage}`,
      { retries: { limit: 4, delay: '3 seconds' }, timeout: '5 minutes' },
      async () => {
        const page = await env.BUCKET.list({ prefix: 'charts/', limit: 500 })
        if (page.objects.length) await env.BUCKET.delete(page.objects.map((object) => object.key))
        return page.objects.length
      }
    )
    if (!removed) break
    deletePage++
  }

  let restoredObjects = 0
  for (let index = 0; index < manifest.object_chunks.length; index++) {
    const chunk = manifest.object_chunks[index]
    const result = await step.do(
      `恢复-对象块-${index}`,
      { retries: { limit: 4, delay: '5 seconds', backoff: 'exponential' }, timeout: '10 minutes' },
      async () => {
        const page = await env.BUCKET.get(chunk.key)
        if (!page) throw new Error(`备份对象清单缺失：${chunk.key}`)
        const objects = await page.json<BackupObject[]>()
        for (const item of objects) {
          const source = await env.BUCKET.get(item.backup_key)
          if (!source || !('body' in source)) throw new Error(`备份文件缺失：${item.key}`)
          await env.BUCKET.put(item.key, source.body, {
            httpMetadata: source.httpMetadata,
            customMetadata: source.customMetadata
          })
        }
        // Telegram 图床的图片恢复后统一存放在 R2，同步切换记录的存储方式，避免恢复后图片仍然只存在于 Telegram。
        const switched = objects.filter((item) => item.storage === 'tg' && item.image_id)
        if (switched.length)
          await env.DB.batch(
            switched.map((item) =>
              env.DB.prepare("UPDATE images SET storage='r2',key=? WHERE id=?").bind(item.key, item.image_id!)
            )
          )
        return { objects: objects.length }
      }
    )
    restoredObjects += result.objects
  }
  return { success: true, safety_backup_id: safetyId, restored_rows: restoredRows, restored_objects: restoredObjects }
}

async function restoreFullBackup(env: Bindings, backupId: string, safety: { id: string }) {
  const record = await env.DB.prepare("SELECT * FROM backups WHERE id=? AND status='completed'")
    .bind(backupId)
    .first<any>()
  if (!record?.manifest_key) throw new Error('备份不存在或尚未完成')
  const manifestObject = await env.BUCKET.get(String(record.manifest_key))
  if (!manifestObject || !('body' in manifestObject)) throw new Error('备份清单不存在')
  const manifest = await manifestObject.json<BackupManifest>()
  if (
    manifest.format !== 'trading-journal-full-backup' ||
    ![1, 2, 3].includes(manifest.version) ||
    manifest.id !== backupId ||
    isChunkedBackup(manifest)
  )
    throw new Error('备份格式或校验信息无效')

  await verifyFullBackup(env, backupId)

  try {
    await restoreBackupTables(env.DB, manifest.tables)
    while (true) {
      const current = await env.BUCKET.list({ prefix: 'charts/', limit: 1000 })
      if (!current.objects.length) break
      await env.BUCKET.delete(current.objects.map((object) => object.key))
    }
    for (const item of manifest.objects) {
      const source = await env.BUCKET.get(item.backup_key)
      if (!source || !('body' in source)) throw new Error(`备份文件缺失：${item.key}`)
      await env.BUCKET.put(item.key, source.body, {
        httpMetadata: source.httpMetadata,
        customMetadata: source.customMetadata
      })
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`${reason}。恢复可能只完成了一部分，请使用恢复前安全备份 ${safety.id} 重试`)
  }
  return {
    success: true,
    safety_backup_id: safety.id,
    restored_rows: Object.values(manifest.tables).reduce((sum, rows) => sum + rows.length, 0),
    restored_objects: manifest.objects.length
  }
}

async function readWorkflowInstanceStatus(env: Bindings, jobId: string) {
  try {
    return await (await env.BACKUP_WORKFLOW.get(jobId)).status()
  } catch {
    return null
  }
}

export function registerBackupRoutes(app: Hono<AppEnv>): void {
  app.get('/api/backups', async (c) => {
    const rows = await c.env.DB.prepare(
      `SELECT id,label,status,table_count,row_count,object_count,reused_object_count,total_size,error,workflow_instance_id,verified_at,created_at,completed_at FROM backups ORDER BY created_at DESC LIMIT 100`
    ).all()
    return c.json(rows.results)
  })

  app.post('/api/backups', async (c) => {
    await c.env.DB.prepare(
      "UPDATE backups SET status='failed',error='任务超时，请删除后重试',completed_at=datetime('now') WHERE status='running' AND created_at < datetime('now','-30 minutes')"
    ).run()
    const running = await c.env.DB.prepare("SELECT id FROM backups WHERE status='running' LIMIT 1").first()
    if (running) return c.json({ error: '已有备份任务正在运行' }, 409)
    const body = await c.req.json<any>().catch(() => ({}))
    const id = crypto.randomUUID(),
      label =
        String(body?.label || '')
          .trim()
          .slice(0, 80) || `完整备份 ${backupLabelDate()}`,
      manifestKey = `${BACKUP_PREFIX}${id}/manifest.json`
    try {
      await c.env.DB.prepare(
        'INSERT INTO backups(id,label,status,manifest_key,workflow_instance_id,backup_mode) VALUES(?,?,?,?,?,?)'
      )
        .bind(id, label, 'running', manifestKey, id, 'incremental')
        .run()
      await c.env.BACKUP_WORKFLOW.create({
        id,
        params: { backupId: id, label, retention: Math.max(1, Math.min(30, Number(body?.retention) || 7)) },
        retention: { successRetention: '14 days', errorRetention: '30 days' },
        locationHint: 'apac'
      })
      return c.json({ id, label, status: 'running', workflow_instance_id: id }, 202)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      await c.env.DB.prepare("UPDATE backups SET status='failed',error=?,completed_at=datetime('now') WHERE id=?")
        .bind(reason.slice(0, 500), id)
        .run()
      return c.json({ error: `完整备份失败：${reason}` }, 500)
    }
  })

  app.post('/api/backups/:id/verify', async (c) => {
    const backupId = c.req.param('id')
    const backup = await c.env.DB.prepare("SELECT id FROM backups WHERE id=? AND status='completed'")
      .bind(backupId)
      .first()
    if (!backup) return c.json({ error: '备份不存在或尚未完成' }, 404)
    const jobId = await createMaintenanceJob(c.env, 'verify_backup', backupId)
    try {
      await c.env.BACKUP_WORKFLOW.create({
        id: jobId,
        params: { action: 'verify_backup', jobId, backupId },
        retention: { successRetention: '7 days', errorRetention: '30 days' },
        locationHint: 'apac'
      })
      return c.json({ success: true, status: 'queued', job_id: jobId }, 202)
    } catch (error) {
      await updateMaintenanceJob(c.env, jobId, 'failed', {
        error: error instanceof Error ? error.message : String(error)
      })
      return c.json({ error: '无法启动备份校验任务' }, 500)
    }
  })

  app.post('/api/backups/:id/restore', async (c) => {
    const body = await c.req.json<any>().catch(() => null)
    if (body?.confirm !== 'RESTORE') return c.json({ error: '恢复确认无效' }, 400)
    const backupId = c.req.param('id')
    const backup = await c.env.DB.prepare("SELECT id FROM backups WHERE id=? AND status='completed'")
      .bind(backupId)
      .first()
    if (!backup) return c.json({ error: '备份不存在或尚未完成' }, 404)
    const jobId = await createMaintenanceJob(c.env, 'restore_backup', backupId)
    try {
      await c.env.BACKUP_WORKFLOW.create({
        id: jobId,
        params: { action: 'restore_backup', jobId, backupId },
        retention: { successRetention: '14 days', errorRetention: '30 days' },
        locationHint: 'apac'
      })
      return c.json({ success: true, status: 'queued', job_id: jobId, requires_relogin: true }, 202)
    } catch (error) {
      await updateMaintenanceJob(c.env, jobId, 'failed', {
        error: error instanceof Error ? error.message : String(error)
      })
      return c.json({ error: '无法启动备份恢复任务' }, 500)
    }
  })

  app.post('/api/backups/gc', async (c) => {
    const jobId = await createMaintenanceJob(c.env, 'gc_backup_objects', '备份对象清理')
    try {
      await c.env.BACKUP_WORKFLOW.create({
        id: jobId,
        params: { action: 'gc_backup_objects', jobId },
        retention: { successRetention: '7 days', errorRetention: '30 days' },
        locationHint: 'apac'
      })
      return c.json({ success: true, status: 'queued', job_id: jobId }, 202)
    } catch (error) {
      await updateMaintenanceJob(c.env, jobId, 'failed', {
        error: error instanceof Error ? error.message : String(error)
      })
      return c.json({ error: '无法启动备份对象清理任务' }, 500)
    }
  })

  app.delete('/api/backups/:id', async (c) => {
    const id = c.req.param('id')
    const record = await c.env.DB.prepare('SELECT id FROM backups WHERE id=?').bind(id).first()
    if (!record) return c.json({ error: '备份不存在' }, 404)
    await deleteR2Prefix(c.env.BUCKET, `${BACKUP_PREFIX}${id}/`)
    await c.env.DB.prepare('DELETE FROM backups WHERE id=?').bind(id).run()
    return c.json({ success: true })
  })

  // 导出备份到本地：Workflow 在后台把备份打包成 ZIP 写入 R2，前端轮询进度，完成后从 download 接口流式下载。
  app.post('/api/backups/:id/export', async (c) => {
    const backupId = c.req.param('id')
    const backup = await c.env.DB.prepare("SELECT id FROM backups WHERE id=? AND status='completed'")
      .bind(backupId)
      .first()
    if (!backup) return c.json({ error: '备份不存在或尚未完成' }, 404)
    const jobId = crypto.randomUUID()
    try {
      await c.env.BACKUP_WORKFLOW.create({
        id: jobId,
        params: { action: 'export_backup', jobId, backupId },
        retention: { successRetention: '7 days', errorRetention: '30 days' },
        locationHint: 'apac'
      })
      return c.json({ job_id: jobId, status: 'queued' }, 202)
    } catch (error) {
      return c.json({ error: `无法启动导出任务：${error instanceof Error ? error.message : String(error)}` }, 500)
    }
  })

  app.get('/api/backups/:id/export', async (c) => {
    const backupId = c.req.param('id'),
      jobId = c.req.query('job')
    if (!isValidExportJobId(jobId)) return c.json({ error: '导出任务不存在' }, 404)
    const status = await readExportStatus(c.env, backupId, jobId)
    if (status) return c.json(status)
    // 还没有产生任何导出文件：用 Workflow 实例状态区分「排队中」与「任务不存在」。
    // 不存在的实例 ID：status() 会拒绝，这里统一按「任务不存在」处理。
    const instance = await readWorkflowInstanceStatus(c.env, jobId)
    if (!instance) return c.json({ error: '导出任务不存在' }, 404)
    if (instance.status === 'queued') return c.json({ status: 'queued' })
    if (instance.status === 'running') return c.json({ status: 'running', progress: { done: 0, total: 0 } })
    if (instance.status === 'complete') {
      const output = (instance.output || {}) as { error?: string }
      return c.json({ status: 'failed', error: output.error || '导出任务异常结束，请重试' })
    }
    const reason = 'error' in instance && typeof instance.error === 'string' ? instance.error : '导出任务被中断，请重试'
    return c.json({ status: 'failed', error: reason })
  })

  app.get('/api/backups/:id/export/download', async (c) => {
    const backupId = c.req.param('id'),
      jobId = c.req.query('job')
    if (!isValidExportJobId(jobId)) return c.json({ error: '导出任务不存在' }, 404)
    const meta = await readExportMeta(c.env, backupId, jobId)
    if (!meta) return c.json({ error: '导出包不存在或已被清理，请重新导出' }, 404)
    if (Date.now() > Date.parse(meta.expires_at)) return c.json({ error: '导出包已过期，请重新导出' }, 410)
    return exportDownloadResponse(c.env, jobId, meta)
  })

  // 从本地导出包导入：ZIP 先按 8 MB 分块上传到 R2，全部传完后再启动 Workflow。
  // 导入只生成一份服务器端备份，不改动当前数据；要覆盖数据仍在列表里点「恢复」。
  const importNotFound = (c: Context<AppEnv>) => c.json({ error: '导入任务不存在' }, 404)

  app.post('/api/backups/import', async (c) => {
    const body = await c.req.json<any>().catch(() => null)
    const upload = body ? await startImportUpload(c.env, body.filename, body.size) : null
    if (!upload) return c.json({ error: '文件信息无效：请选择不超过 4 GB 的 ZIP 文件' }, 400)
    return c.json(
      { job_id: upload.job_id, part_bytes: upload.part_bytes, parts: upload.parts, status: 'uploading' },
      201
    )
  })

  app.put('/api/backups/import/:jobId/parts/:index', async (c) => {
    const jobId = c.req.param('jobId'),
      index = Number(c.req.param('index'))
    if (!isValidImportJobId(jobId)) return importNotFound(c)
    const upload = await readImportUpload(c.env, jobId)
    if (!upload) return c.json({ error: '上传任务不存在或已过期，请重新选择文件' }, 404)
    const expected = importPartLength(upload, index)
    if (expected === null) return c.json({ error: '分块序号无效' }, 400)
    // 先看请求头再读请求体：明显超限的分块不必读进内存。
    if (Number(c.req.header('content-length')) > expected) return c.json({ error: '分块大小超出限制' }, 413)
    const saved = await saveImportPart(c.env, upload, jobId, index, new Uint8Array(await c.req.arrayBuffer()))
    if ('error' in saved) return c.json({ error: saved.error }, saved.status)
    return c.json(saved)
  })

  app.post('/api/backups/import/:jobId', async (c) => {
    const jobId = c.req.param('jobId')
    if (!isValidImportJobId(jobId)) return importNotFound(c)
    if (!(await readImportUpload(c.env, jobId))) return c.json({ error: '上传任务不存在或已过期，请重新选择文件' }, 404)
    // 已经提交过：直接返回当前状态，不重复启动。
    const current = await readImportStatus(c.env, jobId)
    if (current) return c.json(current)
    try {
      await c.env.BACKUP_WORKFLOW.create({
        id: jobId,
        params: { action: 'import_backup', jobId },
        retention: { successRetention: '7 days', errorRetention: '30 days' },
        locationHint: 'apac'
      })
      return c.json({ status: 'queued' }, 202)
    } catch (error) {
      // 同一个任务被重复提交时实例已存在：按「排队中」返回即可。
      if (await readWorkflowInstanceStatus(c.env, jobId)) return c.json({ status: 'queued' }, 202)
      return c.json({ error: `无法启动导入任务：${error instanceof Error ? error.message : String(error)}` }, 500)
    }
  })

  app.get('/api/backups/import/:jobId', async (c) => {
    const jobId = c.req.param('jobId')
    if (!isValidImportJobId(jobId)) return importNotFound(c)
    const status = await readImportStatus(c.env, jobId)
    if (status) return c.json(status)
    // 还没有产生任何导入文件：用 Workflow 实例状态区分「排队中」「运行中」与「仍在上传」。
    const instance = await readWorkflowInstanceStatus(c.env, jobId)
    if (!instance) return (await readImportUpload(c.env, jobId)) ? c.json({ status: 'uploading' }) : importNotFound(c)
    if (instance.status === 'queued') return c.json({ status: 'queued' })
    if (instance.status === 'running')
      return c.json({ status: 'running', progress: { stage: 'scan', done: 0, total: 0 } })
    if (instance.status === 'complete') {
      const output = (instance.output || {}) as { error?: string }
      return c.json({ status: 'failed', error: output.error || '导入任务异常结束，请重试' })
    }
    const reason =
      'error' in instance && typeof instance.error === 'string' ? instance.error : '导入任务被中断，请重新导入'
    return c.json({ status: 'failed', error: reason })
  })

  app.delete('/api/backups/import/:jobId', async (c) => {
    const jobId = c.req.param('jobId')
    if (!isValidImportJobId(jobId)) return importNotFound(c)
    await abortImport(c.env, jobId)
    return c.json({ success: true })
  })
}

/** 供统一调度器（Cron / 手动立即运行 / Workflow 分支）共用的完整备份+校验+保留+GC 执行器。 */
export function getSchedulerBackupRunner(): SchedulerBackupRunner {
  return {
    async runBackupWithGc(env, step, input) {
      const inlineStep = {
        do: async (_name: string, a: any, b?: any) => (typeof a === 'function' ? a() : b())
      } as unknown as WorkflowStep
      const effStep = step || inlineStep
      const label = `${input.labelPrefix} ${backupLabelDate(new Date())}`.slice(0, 80)
      await effStep.do('登记定时备份', { retries: { limit: 3, delay: '2 seconds' }, timeout: '1 minute' }, async () => {
        await env.DB.prepare(
          'INSERT OR IGNORE INTO backups(id,label,status,manifest_key,backup_mode) VALUES(?,?,?,?,?)'
        )
          .bind(input.backupId, label, 'running', `${BACKUP_PREFIX}${input.backupId}/manifest.json`, 'incremental')
          .run()
        return { id: input.backupId }
      })
      try {
        const result = await runChunkedBackup(env, effStep, input.backupId, label, '定时主备份')
        await verifyBackupWithSteps(env, effStep, input.backupId, '定时备份校验')
        await effStep.do(
          '执行定时备份保留策略',
          { retries: { limit: 2, delay: '5 seconds' }, timeout: '10 minutes' },
          () => pruneBackups(env, input.retention)
        )
        let gcRemoved = 0
        if (input.runGc) {
          const gc = await effStep.do(
            '定时备份对象回收',
            { retries: { limit: 2, delay: '10 seconds' }, timeout: '20 minutes' },
            () => runBackupObjectGc(env)
          )
          gcRemoved = Number((gc as any)?.deleted || 0)
        }
        return {
          row_count: result.row_count,
          table_count: result.table_count,
          verified: true,
          gc_removed: gcRemoved,
          label
        }
      } catch (error) {
        await env.DB.prepare("UPDATE backups SET status='failed',error=?,completed_at=datetime('now') WHERE id=?")
          .bind(String(error instanceof Error ? error.message : error).slice(0, 500), input.backupId)
          .run()
        throw error
      }
    }
  }
}
