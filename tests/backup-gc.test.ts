import { beforeEach, describe, expect, it } from 'vitest'
import { applyD1Migrations, env } from 'cloudflare:test'
import { runBackupObjectGc } from '../src/index'

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    CONFIG_ENCRYPTION_KEY: string
    SETUP_TOKEN: string
    TEST_MIGRATIONS: { name: string; queries: string[] }[]
  }
}

const referencedKey = '__backups/objects/referenced-12'
const orphanKey = '__backups/objects/orphan-34'
const manifestKey = '__backups/bg-test/manifest.json'
const objectPageKey = '__backups/bg-test/object-pages/0.json'

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.prepare('DELETE FROM backups').run()
  for (const key of [referencedKey, orphanKey, manifestKey, objectPageKey]) {
    await env.BUCKET.delete(key)
  }
})

describe('backup object garbage collection', () => {
  it('keeps objects referenced by completed backups and deletes orphans', async () => {
    await env.DB.prepare('INSERT INTO backups(id,label,status,manifest_key,backup_mode) VALUES(?,?,?,?,?)')
      .bind('bg-test', '测试备份', 'completed', manifestKey, 'incremental')
      .run()

    await env.BUCKET.put(
      manifestKey,
      JSON.stringify({
        format: 'trading-journal-full-backup',
        version: 4,
        id: 'bg-test',
        label: '测试备份',
        created_at: new Date().toISOString(),
        table_chunks: [],
        object_chunks: [{ key: objectPageKey, object_count: 1, total_size: 12, reused_object_count: 0 }],
        table_count: 0,
        row_count: 0,
        object_count: 1,
        reused_object_count: 0,
        total_size: 12
      })
    )
    await env.BUCKET.put(
      objectPageKey,
      JSON.stringify([
        {
          key: 'charts/original.png',
          backup_key: referencedKey,
          size: 12,
          etag: 'x',
          uploaded: new Date().toISOString()
        }
      ])
    )
    await env.BUCKET.put(referencedKey, 'referenced')
    await env.BUCKET.put(orphanKey, 'orphan')

    const result = await runBackupObjectGc(env, 0)

    expect(result.referenced).toBe(1)
    expect(result.deleted).toBe(1)
    expect(await env.BUCKET.head(referencedKey)).not.toBeNull()
    expect(await env.BUCKET.head(orphanKey)).toBeNull()
  })

  it('skips recently uploaded objects even when unreferenced', async () => {
    await env.BUCKET.put(orphanKey, 'fresh-orphan')
    const result = await runBackupObjectGc(env)
    expect(result.skipped_recent).toBe(1)
    expect(result.deleted).toBe(0)
    expect(await env.BUCKET.head(orphanKey)).not.toBeNull()
  })

  it('allows gc_backup_objects jobs to be recorded (CHECK constraint covers new kind)', async () => {
    const id = crypto.randomUUID()
    await env.DB.prepare('INSERT INTO maintenance_jobs(id,kind,target_id,status) VALUES(?,?,?,?)')
      .bind(id, 'gc_backup_objects', '备份对象清理', 'queued')
      .run()
    const row = await env.DB.prepare('SELECT kind FROM maintenance_jobs WHERE id=?').bind(id).first<{ kind: string }>()
    expect(row?.kind).toBe('gc_backup_objects')
    await env.DB.prepare('DELETE FROM maintenance_jobs WHERE id=?').bind(id).run()
  })
})
