import { applyD1Migrations, env } from 'cloudflare:test'
import type { WorkflowStep } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { backupTelegramImages, restoreChunkedBackupWithSteps } from '../src/index'

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    CONFIG_ENCRYPTION_KEY: string
    SETUP_TOKEN: string
    TEST_MIGRATIONS: { name: string; queries: string[] }[]
  }
}

// 不启动真实 Workflow：直接执行每一步的回调。
const step = { do: (_name: string, _options: unknown, run: () => unknown) => run() } as unknown as WorkflowStep
const backupId = 'tg-test'
const imageBody = 'telegram-image-bytes'
// 用假的 Telegram 下载器代替网络请求：FILE-GONE 模拟 Telegram 拒绝下载。
const fakeDownload = async (_env: unknown, fileId: string) =>
  fileId === 'FILE-GONE'
    ? Response.json({ error: 'Bad Request: file is too big' }, { status: 400 })
    : new Response(imageBody, { headers: { 'content-type': 'image/jpeg' } })

async function clearBucket() {
  for (const prefix of ['__backups/', 'charts/']) {
    const listed = await env.BUCKET.list({ prefix })
    if (listed.objects.length) await env.BUCKET.delete(listed.objects.map((object) => object.key))
  }
}

async function insertTelegramImage(key: string, filename: string, mime = 'image/jpeg') {
  const inserted = await env.DB.prepare(
    "INSERT INTO images(key,storage,filename,mime_type,size) VALUES(?, 'tg', ?, ?, 18)"
  )
    .bind(key, filename, mime)
    .run()
  return Number(inserted.meta.last_row_id)
}

async function runBackup() {
  return backupTelegramImages(env, step, backupId, '测试', fakeDownload as never)
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.prepare('DELETE FROM images').run()
  await clearBucket()
})

describe('Telegram image backup', () => {
  it('archives Telegram-hosted images into the shared object pool and reports failures as warnings', async () => {
    await insertTelegramImage('FILE-A', 'a.jpg')
    await insertTelegramImage('FILE-B', 'b.png', 'image/png')
    await insertTelegramImage('FILE-GONE', 'gone.jpg')

    const result = await runBackup()

    // 两张内容相同的图片只占一个对象，第二张复用；下载失败的那张只记警告。
    expect(result.object_count).toBe(2)
    expect(result.reused_object_count).toBe(1)
    expect(result.total_size).toBe(imageBody.length * 2)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('gone.jpg')
    expect(result.warnings[0]).toContain('file is too big')
    expect(result.chunks).toHaveLength(1)

    const pageKey = result.chunks[0].key
    expect(pageKey).toBe(`__backups/${backupId}/object-pages/tg-0.json`)
    const page = await (await env.BUCKET.get(pageKey))!.json<
      { key: string; backup_key: string; storage: string; image_id: number; size: number }[]
    >()
    expect(page.map((item) => item.key)).toEqual([
      `charts/telegram/${page[0].image_id}.jpg`,
      `charts/telegram/${page[1].image_id}.png`
    ])
    expect(page.every((item) => item.storage === 'tg')).toBe(true)
    expect(page[0].backup_key).toBe(page[1].backup_key)

    const archived = await env.BUCKET.get(page[0].backup_key)
    expect(await archived!.text()).toBe(imageBody)
    expect(archived!.httpMetadata.contentType).toBe('image/jpeg')
    expect(page[0].backup_key.startsWith('__backups/objects/')).toBe(true)
  })

  it('does nothing when there are no Telegram-hosted images', async () => {
    const result = await runBackup()
    expect(result).toEqual({ chunks: [], object_count: 0, total_size: 0, reused_object_count: 0, warnings: [] })
  })

  it('restores Telegram-hosted images into R2 and switches the image record', async () => {
    await insertTelegramImage('FILE-A', 'a.jpg')
    const result = await runBackup()

    const snapshot = await env.DB.prepare('SELECT * FROM images ORDER BY rowid').all<Record<string, unknown>>()

    // 模拟数据丢失：图片记录没了、R2 里的图片也没了。备份文件（__backups/）必须保留。
    await env.DB.prepare('DELETE FROM images').run()
    const live = await env.BUCKET.list({ prefix: 'charts/' })
    if (live.objects.length) await env.BUCKET.delete(live.objects.map((object) => object.key))

    const tableKey = `__backups/${backupId}/tables/images-0.json`
    await env.BUCKET.put(tableKey, JSON.stringify(snapshot.results))

    const manifest = {
      format: 'trading-journal-full-backup',
      version: 4,
      id: backupId,
      label: '测试',
      created_at: new Date().toISOString(),
      table_chunks: [{ table: 'images', key: tableKey, row_count: snapshot.results.length, byte_size: 0 }],
      object_chunks: result.chunks,
      table_count: 1,
      row_count: snapshot.results.length,
      object_count: 1,
      reused_object_count: 0,
      total_size: imageBody.length
    }
    const restored = await restoreChunkedBackupWithSteps(env, step, manifest as never, 'safety-backup')

    expect(restored.restored_rows).toBe(1)
    expect(restored.restored_objects).toBe(1)
    const imageId = Number(snapshot.results[0].id),
      restoredKey = `charts/telegram/${imageId}.jpg`
    const image = await env.DB.prepare('SELECT key,storage FROM images WHERE id=?')
      .bind(imageId)
      .first<{ key: string; storage: string }>()
    expect(image).toEqual({ key: restoredKey, storage: 'r2' })
    expect(await (await env.BUCKET.get(restoredKey))!.text()).toBe(imageBody)
  })
})
