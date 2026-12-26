import { applyD1Migrations, env } from 'cloudflare:test'
import type { WorkflowStep } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { restoreChunkedBackupWithSteps, runChunkedBackup, restoreBackupTables } from '../src/routes/backups'
import { BACKUP_PREFIX, BACKUP_TABLES, type BackupTable, type ChunkedBackupManifest } from '../src/lib/backup-format'

const step = { do: (_name: string, _options: unknown, run: () => unknown) => run() } as unknown as WorkflowStep

async function clearBucket() {
  for (const prefix of ['__backups/', 'charts/']) {
    const listed = await env.BUCKET.list({ prefix })
    if (listed.objects.length) await env.BUCKET.delete(listed.objects.map((object) => object.key))
  }
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.batch([
    env.DB.prepare('DELETE FROM discipline_memories'),
    env.DB.prepare('DELETE FROM discipline_reviews'),
    env.DB.prepare('DELETE FROM trades'),
    env.DB.prepare('DELETE FROM backups')
  ])
  await clearBucket()
})

describe('discipline tables in full backups', () => {
  it('backs up and restores discipline_reviews, discipline_memories and trade tags/exit_time', async () => {
    expect(BACKUP_TABLES).toContain('discipline_reviews')
    expect(BACKUP_TABLES).toContain('discipline_memories')

    await env.DB.prepare(
      "INSERT INTO trades(symbol,entry_time,exit_time,lots,direction,timeframe,return_amount,result,mistake_tags) VALUES('XAUUSD','2026-12-24 09:01:05','2026-12-24 09:03:10',0.2,'多','5M',-18.5,'败','追单,重仓')"
    ).run()
    await env.DB.prepare(
      "INSERT INTO discipline_reviews (trade_date,status,summary,verdict,review_json,markdown,model,note_memo_id) VALUES ('2026-12-24','completed','复盘摘要','较差','{\"verdict\":\"较差\"}','# md','@cf/test-model','memo-keep-1')"
    ).run()
    await env.DB.prepare(
      "INSERT INTO discipline_memories (kind,content,trigger_text,pinned,source,evidence_trade_ids) VALUES ('commitment','连亏两笔停手','连亏后',1,'manual','[1]')"
    ).run()
    await env.DB.prepare(
      "INSERT INTO backups(id,label,status,manifest_key) VALUES('bak-disc','纪律备份','running','k')"
    ).run()

    const created = await runChunkedBackup(env, step, 'bak-disc', '纪律备份', '备份')
    expect(created.table_count).toBe(BACKUP_TABLES.length)

    const manifestObj = await env.BUCKET.get(`${BACKUP_PREFIX}bak-disc/manifest.json`)
    const manifest = (await manifestObj!.json()) as ChunkedBackupManifest
    const reviewChunk = manifest.table_chunks.find((chunk) => chunk.table === 'discipline_reviews')
    const memoryChunk = manifest.table_chunks.find((chunk) => chunk.table === 'discipline_memories')
    expect(reviewChunk?.row_count).toBe(1)
    expect(memoryChunk?.row_count).toBe(1)

    // 改掉数据后再恢复，验证能完整还原。
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE discipline_reviews SET summary='被改掉', note_memo_id='memo-other' WHERE trade_date='2026-12-24'"
      ),
      env.DB.prepare('DELETE FROM discipline_memories'),
      env.DB.prepare('UPDATE trades SET mistake_tags=NULL, exit_time=NULL')
    ])

    const restored = await restoreChunkedBackupWithSteps(env, step, manifest, 'safety-id')
    expect(restored.success).toBe(true)

    const review = await env.DB.prepare('SELECT * FROM discipline_reviews WHERE trade_date=?')
      .bind('2026-12-24')
      .first<Record<string, any>>()
    expect(review).toMatchObject({ summary: '复盘摘要', note_memo_id: 'memo-keep-1', verdict: '较差' })
    const memory = await env.DB.prepare('SELECT * FROM discipline_memories').first<Record<string, any>>()
    expect(memory).toMatchObject({ content: '连亏两笔停手', pinned: 1 })
    const trade = await env.DB.prepare('SELECT exit_time,mistake_tags FROM trades').first<Record<string, any>>()
    expect(trade).toEqual({ exit_time: '2026-12-24 09:03:10', mistake_tags: '追单,重仓' })
  })

  it('restores older backups that predate the discipline tables without throwing', async () => {
    await env.DB.prepare(
      "INSERT INTO discipline_reviews (trade_date,verdict,summary,review_json) VALUES ('2026-12-20','一般','旧记录','{}')"
    ).run()
    // v3 老备份包含早期基线表，但没有后加的图床表与纪律两张新表。
    const addedLater = new Set([
      'image_folders',
      'daily_chart_images',
      'share_links',
      'discipline_reviews',
      'discipline_memories'
    ])
    const legacyTables = Object.fromEntries(
      BACKUP_TABLES.filter((t) => !addedLater.has(t)).map((t) => [t, []])
    ) as Record<BackupTable, Record<string, unknown>[]>
    await expect(restoreBackupTables(env.DB, legacyTables)).resolves.toBeUndefined()
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM discipline_reviews').first<{ n: number }>()
    expect(count?.n).toBe(0)

    // v4 分块备份同理：清单里没有纪律表块时不报错。
    await expect(
      restoreChunkedBackupWithSteps(
        env,
        step,
        {
          format: 'trading-journal-full-backup',
          version: 4,
          id: 'old-v4',
          label: '旧备份',
          created_at: '2026-01-01T00:00:00.000Z',
          table_chunks: [],
          object_chunks: [],
          table_count: 11,
          row_count: 0,
          object_count: 0,
          reused_object_count: 0,
          total_size: 0
        },
        'safety'
      )
    ).resolves.toMatchObject({ success: true })
  })
})
