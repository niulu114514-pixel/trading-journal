import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../app-types'
import {
  ensureSensitiveConfigEncrypted,
  encryptConfigValue,
  MASKED_CONFIG_VALUE,
  SENSITIVE_CONFIG_KEYS
} from '../services/config'

const categorySchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9_-]{1,40}$/i, 'category 只能包含字母、数字、下划线或连字符')
const settingFieldsSchema = z.object({
  category: categorySchema.optional(),
  label: z.string().trim().min(1, 'label 不能为空').max(80, 'label 最多 80 个字符').optional(),
  value: z.string().trim().min(1, 'value 不能为空').max(120, 'value 最多 120 个字符').optional(),
  color: z.string().trim().max(40, 'color 最多 40 个字符').nullable().optional(),
  sort_order: z.number().int('sort_order 必须是整数').min(-1_000_000).max(1_000_000).optional(),
  is_active: z.boolean().optional()
})
const settingCreateSchema = settingFieldsSchema.extend({
  category: categorySchema,
  label: z.string().trim().min(1, 'label 不能为空').max(80, 'label 最多 80 个字符'),
  value: z.string().trim().min(1, 'value 不能为空').max(120, 'value 最多 120 个字符')
})
const settingUpdateSchema = settingFieldsSchema

export function registerSettingsRoutes(app: Hono<AppEnv>): void {
  // ===================== Settings CRUD API =====================

  // 获取所有 Settings（按 category 分组）
  app.get('/api/settings/all', async (c) => {
    const db = c.env.DB
    const settings = await db.prepare('SELECT * FROM settings ORDER BY category, sort_order ASC, id ASC').all()

    const grouped: Record<string, any[]> = {}
    for (const s of settings.results) {
      const cat = (s as any).category
      if (!grouped[cat]) grouped[cat] = []
      grouped[cat].push(s)
    }
    return c.json(grouped)
  })

  // 获取 Settings 列表（按 category 筛选）
  app.get('/api/settings', async (c) => {
    const db = c.env.DB
    const category = c.req.query('category')

    let sql = 'SELECT * FROM settings'
    const params: any[] = []

    if (category) {
      sql += ' WHERE category = ?'
      params.push(category)
    }
    sql += ' ORDER BY category, sort_order ASC, id ASC'

    const settings = await db
      .prepare(sql)
      .bind(...params)
      .all()
    return c.json(settings.results)
  })

  // 图床分类与图片数量。分类本身由 settings(image_category) 管理。
  app.get('/api/images/categories', async (c) => {
    const db = c.env.DB
    const [categoryRows, totals] = await Promise.all([
      db
        .prepare(
          `SELECT s.id, s.category, s.label, s.value, s.color, s.sort_order, s.is_active,
          COUNT(i.id) AS image_count
         FROM settings s
         LEFT JOIN images i ON i.category = s.value
         WHERE s.category = 'image_category'
         GROUP BY s.id, s.category, s.label, s.value, s.color, s.sort_order, s.is_active
         ORDER BY s.sort_order ASC, s.id ASC`
        )
        .all(),
      db
        .prepare(
          `SELECT COUNT(*) AS total,
          SUM(CASE WHEN category IS NULL OR TRIM(category) = '' THEN 1 ELSE 0 END) AS unclassified_count
         FROM images`
        )
        .first<{ total: number; unclassified_count: number }>()
    ])
    return c.json({
      categories: categoryRows.results,
      total: totals?.total || 0,
      unclassified_count: totals?.unclassified_count || 0
    })
  })

  // 创建 Setting
  app.post('/api/settings', async (c) => {
    const parsed = settingCreateSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      return c.json({ error: issue?.message || '设置项参数无效' }, 400)
    }
    const { category, label, value, color, sort_order, is_active } = parsed.data
    const db = c.env.DB
    const res = await db
      .prepare(
        `INSERT INTO settings (category, label, value, color, sort_order, is_active)
       VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(category, label, value, color || null, sort_order ?? 0, is_active === false ? 0 : 1)
      .run()
    return c.json({ id: res.meta.last_row_id, success: true }, 201)
  })

  // 更新 Setting
  app.put('/api/settings/:id', async (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: '设置项 ID 无效' }, 400)
    const parsed = settingUpdateSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      return c.json({ error: issue?.message || '设置项参数无效' }, 400)
    }
    const body = parsed.data
    const db = c.env.DB
    const current = await db
      .prepare('SELECT category, value FROM settings WHERE id = ?')
      .bind(id)
      .first<{ category: string; value: string }>()
    if (!current) return c.json({ error: '设置项不存在' }, 404)

    const nextCategory = body.category ?? current.category
    if (nextCategory !== current.category) {
      return c.json({ error: '不允许修改设置项的分类' }, 400)
    }
    const nextValue = body.value ?? current.value
    if (current.category === 'image_category' && nextValue !== current.value) {
      await db.batch([
        db.prepare("UPDATE settings SET value = ?, updated_at = datetime('now') WHERE id = ?").bind(nextValue, id),
        db.prepare('UPDATE images SET category = ? WHERE category = ?').bind(nextValue, current.value)
      ])
      return c.json({ success: true })
    }

    const fields: string[] = []
    const values: any[] = []
    const updatable = ['category', 'label', 'value', 'color', 'sort_order', 'is_active'] as const
    for (const field of updatable) {
      if (body[field] !== undefined) {
        fields.push(`${field} = ?`)
        values.push(field === 'is_active' ? (body[field] ? 1 : 0) : body[field])
      }
    }
    if (fields.length === 0) return c.json({ error: 'No fields to update' }, 400)
    fields.push("updated_at = datetime('now')")
    values.push(id)
    await db
      .prepare(`UPDATE settings SET ${fields.join(', ')} WHERE id = ?`)
      .bind(...values)
      .run()
    return c.json({ success: true })
  })

  // 删除 Setting
  app.delete('/api/settings/:id', async (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: '设置项 ID 无效' }, 400)
    const db = c.env.DB
    const current = await db
      .prepare('SELECT category, value FROM settings WHERE id = ?')
      .bind(id)
      .first<{ category: string; value: string }>()
    if (!current) return c.json({ error: '设置项不存在' }, 404)
    if (current.category === 'image_category') {
      await db.batch([
        db.prepare('UPDATE images SET category = NULL WHERE category = ?').bind(current.value),
        db.prepare('DELETE FROM settings WHERE id = ?').bind(id)
      ])
    } else {
      await db.prepare('DELETE FROM settings WHERE id = ?').bind(id).run()
    }
    return c.json({ success: true })
  })

  // ===================== App Config API =====================

  // 获取所有 Config（敏感字段掩码，修复 #5）
  app.get('/api/config', async (c) => {
    const db = c.env.DB
    await ensureSensitiveConfigEncrypted(c.env)
    const configs = await db.prepare('SELECT * FROM app_config').all()
    const masked = configs.results.map((r) => {
      if (SENSITIVE_CONFIG_KEYS.has((r as any).config_key) && (r as any).config_value) {
        return { ...r, config_value: MASKED_CONFIG_VALUE }
      }
      return r
    })
    return c.json(masked)
  })

  // 更新 Config（支持批量 key-value）
  app.put('/api/config', async (c) => {
    const db = c.env.DB
    const raw = await c.req.json().catch(() => null)

    // body 可以是 { key: value, ... } 或 [{ key, value }, ...]
    let entries: { key: string; value: string }[] = []

    if (Array.isArray(raw)) {
      entries = raw
    } else if (raw && typeof raw === 'object') {
      for (const [key, value] of Object.entries(raw)) {
        entries.push({ key, value: String(value) })
      }
    }

    for (const entry of entries) {
      // 跳过被掩码的占位符，避免把真实 token 覆盖成蒙版值
      if (SENSITIVE_CONFIG_KEYS.has(entry.key) && entry.value === MASKED_CONFIG_VALUE) continue
      const storedValue = SENSITIVE_CONFIG_KEYS.has(entry.key)
        ? await encryptConfigValue(c.env.CONFIG_ENCRYPTION_KEY, entry.key, entry.value)
        : entry.value
      await db
        .prepare(
          `INSERT INTO app_config (config_key, config_value) VALUES (?, ?)
         ON CONFLICT(config_key) DO UPDATE SET config_value = excluded.config_value, updated_at = datetime('now')`
        )
        .bind(entry.key, storedValue)
        .run()
    }

    return c.json({ success: true })
  })
}
