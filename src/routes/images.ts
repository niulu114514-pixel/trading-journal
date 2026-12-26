import type { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv, Bindings } from '../app-types'
import { generateToken } from '../lib/crypto'
import { getAllConfig } from '../services/config'
import { createMaintenanceJob, updateMaintenanceJob } from '../services/maintenance-jobs'

export const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']
export const MAX_IMAGE_SIZE = 10 * 1024 * 1024 // 10MB

function hasBytes(bytes: Uint8Array, offset: number, expected: number[]): boolean {
  return expected.every((value, index) => bytes[offset + index] === value)
}

function imageBytesMatchMime(buffer: ArrayBuffer, mimeType: string): boolean {
  const bytes = new Uint8Array(buffer)
  if (mimeType === 'image/jpeg') return bytes.length >= 3 && hasBytes(bytes, 0, [0xff, 0xd8, 0xff])
  if (mimeType === 'image/png')
    return bytes.length >= 8 && hasBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (mimeType === 'image/gif') {
    return (
      bytes.length >= 6 &&
      (hasBytes(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
        hasBytes(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))
    )
  }
  return (
    mimeType === 'image/webp' &&
    bytes.length >= 12 &&
    hasBytes(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
    hasBytes(bytes, 8, [0x57, 0x45, 0x42, 0x50])
  )
}

// 上传图片到 Telegram（参考 Telegraph-Image 等开源项目方案）
// 流程：sendPhoto 发送到频道 → 获取 file_id → 记录 file_id 用于后续代理访问
async function uploadToTelegram(
  botToken: string,
  chatId: string,
  fileData: ArrayBuffer,
  filename: string,
  mimeType: string,
  caption: string
): Promise<{ fileId: string; messageId: string | null }> {
  const makeForm = (field: 'photo' | 'document') => {
    const form = new FormData()
    form.append('chat_id', chatId)
    if (caption) form.append('caption', caption.substring(0, 1024))
    form.append(field, new File([fileData], filename, { type: mimeType }))
    return form
  }

  const sendPhotoOnce = async () => {
    const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
      method: 'POST',
      body: makeForm('photo')
    })
    return (await resp.json().catch(() => null)) as any
  }
  let photoData = await sendPhotoOnce()
  // Telegram 限流（429）时按 retry_after 等待后重试一次，避免连续多张上传直接失败。
  if (photoData && !photoData.ok && photoData.error_code === 429) {
    const waitSec = Math.min(8, Math.max(1, Number(photoData.parameters?.retry_after || 2)))
    await new Promise((resolve) => setTimeout(resolve, waitSec * 1000))
    photoData = await sendPhotoOnce()
  }
  if (photoData?.ok) {
    const photos = photoData.result?.photo
    if (photos?.length) {
      return {
        fileId: photos[photos.length - 1].file_id,
        messageId: photoData.result?.message_id ? String(photoData.result.message_id) : null
      }
    }
  }

  // Telegram 会拒绝部分无法重编码的图片；按原文件发送可保留后缀和 MIME。
  const documentResp = await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, {
    method: 'POST',
    body: makeForm('document')
  })
  const documentData = (await documentResp.json().catch(() => null)) as any
  if (!documentData.ok || !documentData.result?.document?.file_id) {
    throw new Error(documentData?.description || photoData?.description || 'Telegram 上传失败')
  }
  return {
    fileId: documentData.result.document.file_id,
    messageId: documentData.result?.message_id ? String(documentData.result.message_id) : null
  }
}

// 统一的图片存储函数（Web 上传与 MCP 上传共用）
// 返回 { ok, error?, key?, url?, storage?, tg_uploaded?, tg_error? }
export async function storeImageBuffer(
  env: Bindings,
  buffer: ArrayBuffer,
  filename: string,
  mimeType: string,
  size: number,
  caption: string,
  metadata: {
    displayName?: string
    category?: string
    tags?: string
    resourceUrl?: string
    folderId?: number | null
  } = {}
): Promise<{
  ok: boolean
  error?: string
  id?: number
  key?: string
  url?: string
  public_id?: string
  storage?: string
  tg_uploaded?: boolean
  tg_error?: string
}> {
  if (!ALLOWED_IMAGE_TYPES.includes(mimeType)) {
    return { ok: false, error: '仅支持 JPG / PNG / GIF / WebP 格式图片' }
  }
  if (size > MAX_IMAGE_SIZE || buffer.byteLength > MAX_IMAGE_SIZE) {
    return { ok: false, error: '图片不能超过 10MB' }
  }
  if (!imageBytesMatchMime(buffer, mimeType)) {
    return { ok: false, error: '图片内容与声明格式不一致或文件已损坏' }
  }

  const config = await getAllConfig(env.DB, env.CONFIG_ENCRYPTION_KEY)
  let r2Key: string | null = null
  let tgFileId: string | null = null
  let tgMessageId: string | null = null
  let tgError: string | null = null

  // 存储策略：r2 / tg / both；若 tg 未配置凭据则自动回退 R2（R2 始终可用）
  let storageMode = config.image_storage || 'r2'
  const tgConfigured = !!(config.tg_bot_token && config.tg_chat_id)
  if ((storageMode === 'tg' || storageMode === 'both') && !tgConfigured) {
    tgError = 'Telegram 未配置，已回退 R2 存储'
    storageMode = 'r2'
  }

  const ext = (
    { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' } as Record<string, string>
  )[mimeType]
  const key = `charts/${new Date().toISOString().substring(0, 10)}/${generateToken(16)}.${ext}`

  // R2 存储
  if (storageMode === 'r2' || storageMode === 'both') {
    try {
      await env.BUCKET.put(key, buffer, {
        httpMetadata: { contentType: mimeType }
      })
      r2Key = key
    } catch (err: any) {
      if (storageMode === 'r2') {
        return { ok: false, error: `R2 上传失败: ${err.message}` }
      }
      tgError = `R2 上传失败: ${err.message}`
    }
  }

  // Telegram 存储
  if (storageMode === 'tg' || storageMode === 'both') {
    if (!config.tg_bot_token || !config.tg_chat_id) {
      if (storageMode === 'tg') {
        return { ok: false, error: '未配置 Telegram Bot Token 或 Chat ID，请到设置页配置' }
      }
      tgError = 'Telegram 未配置'
    } else {
      try {
        const telegram = await uploadToTelegram(
          config.tg_bot_token,
          config.tg_chat_id,
          buffer,
          filename,
          mimeType,
          caption
        )
        tgFileId = telegram.fileId
        tgMessageId = telegram.messageId
      } catch (err: any) {
        if (storageMode === 'tg') {
          return { ok: false, error: `Telegram 上传失败: ${err.message}` }
        }
        tgError = `Telegram 上传失败: ${err.message}`
      }
    }
  }

  if (!r2Key && !tgFileId) {
    return { ok: false, error: tgError || '上传失败：未配置有效的存储方式' }
  }

  // 保存图片记录
  const primaryStorage = r2Key ? 'r2' : 'tg'
  const primaryKey = r2Key || tgFileId!
  const publicId = generateToken(16)
  const inserted = await env.DB.prepare(
    'INSERT INTO images (key, storage, filename, mime_type, size, tg_file_id, tg_message_id, public_id, caption, display_name, category, tags, resource_url, folder_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      primaryKey,
      primaryStorage,
      filename,
      mimeType,
      size,
      tgFileId,
      tgMessageId,
      publicId,
      caption || null,
      metadata.displayName || null,
      metadata.category || null,
      metadata.tags || null,
      metadata.resourceUrl || null,
      metadata.folderId || null
    )
    .run()

  const url = `/i/${publicId}`

  return {
    ok: true,
    id: inserted.meta.last_row_id as number,
    key: primaryKey,
    url,
    public_id: publicId,
    storage: primaryStorage,
    tg_uploaded: !!tgFileId,
    tg_error: tgError || undefined
  }
}

export function absoluteUrl(requestUrl: string, pathOrUrl: string | null | undefined): string | null {
  if (!pathOrUrl) return null
  try {
    return new URL(pathOrUrl, requestUrl).toString()
  } catch {
    return pathOrUrl
  }
}

export async function imageCategoryExists(db: D1Database, rawCategory: unknown): Promise<boolean> {
  const category = String(rawCategory || '').trim()
  if (!category) return true
  const found = await db
    .prepare("SELECT id FROM settings WHERE category = 'image_category' AND value = ? LIMIT 1")
    .bind(category)
    .first()
  return Boolean(found)
}

export async function imageFolderExists(db: D1Database, rawFolderId: unknown): Promise<boolean> {
  if (rawFolderId === null || rawFolderId === undefined || rawFolderId === '') return true
  const folderId = Number(rawFolderId)
  if (!Number.isInteger(folderId) || folderId <= 0) return false
  return Boolean(await db.prepare('SELECT id FROM image_folders WHERE id = ?').bind(folderId).first())
}

export function normalizeExternalUrl(rawUrl: unknown): string | null {
  const value = String(rawUrl || '').trim()
  if (!value) return null
  if (value.length > 2048) throw new Error('资料链接不能超过 2048 个字符')
  const parsed = new URL(value)
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('资料链接仅支持 http 或 https')
  return parsed.toString()
}

// 内存缓存 file_id -> file_path（file_path 约 1 小时有效，缓存 45 分钟减少 getFile 往返）
const tgPathCache = new Map<string, { path: string; expires: number }>()
const TG_PATH_TTL = 45 * 60 * 1000
const TG_PATH_CACHE_MAX = 256

function cacheTelegramPath(fileId: string, path: string): void {
  const now = Date.now()
  for (const [key, entry] of tgPathCache) {
    if (entry.expires <= now) tgPathCache.delete(key)
  }
  while (tgPathCache.size >= TG_PATH_CACHE_MAX) {
    const oldestKey = tgPathCache.keys().next().value
    if (!oldestKey) break
    tgPathCache.delete(oldestKey)
  }
  tgPathCache.set(fileId, { path, expires: now + TG_PATH_TTL })
}

export async function deleteStoredImage(env: Bindings, record: any): Promise<{ tg_error?: string }> {
  let tgError: string | undefined
  if (record.storage === 'r2') {
    await env.BUCKET.delete(record.key)
  }

  // 新上传的 TG 图片保存了 message_id，可同步删除频道/聊天中的原消息。
  if (record.tg_message_id) {
    const config = await getAllConfig(env.DB, env.CONFIG_ENCRYPTION_KEY)
    if (config.tg_bot_token && config.tg_chat_id) {
      try {
        const resp = await fetch(`https://api.telegram.org/bot${config.tg_bot_token}/deleteMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: config.tg_chat_id, message_id: Number(record.tg_message_id) })
        })
        const data = (await resp.json()) as any
        if (!data.ok) tgError = data.description || 'Telegram 消息删除失败'
      } catch (e: any) {
        tgError = e?.message || 'Telegram 消息删除失败'
      }
    }
  }

  await env.DB.batch([
    env.DB.prepare(
      "UPDATE share_links SET revoked_at=datetime('now') WHERE target_type='image' AND target_id=? AND revoked_at IS NULL"
    ).bind(record.id),
    env.DB.prepare('DELETE FROM images WHERE id = ?').bind(record.id)
  ])
  return { tg_error: tgError }
}

// base64 → ArrayBuffer
export function base64ToArrayBuffer(base64: string, maxBytes = MAX_IMAGE_SIZE): ArrayBuffer {
  const clean = base64.replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) throw new Error('Base64 格式无效')
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  const estimatedBytes = Math.floor((clean.length * 3) / 4) - padding
  if (estimatedBytes > maxBytes) throw new Error('图片不能超过 10MB')
  const binary = atob(clean)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

export async function serveTelegramImage(env: Bindings, fileId: string, cacheControl: string): Promise<Response> {
  const config = await getAllConfig(env.DB, env.CONFIG_ENCRYPTION_KEY)

  if (!config.tg_bot_token) {
    return Response.json({ error: 'Telegram 未配置' }, { status: 400 })
  }

  let filePath: string | undefined = tgPathCache.get(fileId)?.path
  const expiresAt = tgPathCache.get(fileId)?.expires || 0
  if (!filePath || expiresAt < Date.now()) {
    try {
      const fileResp = await fetch(`https://api.telegram.org/bot${config.tg_bot_token}/getFile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file_id: fileId })
      })
      const fileData = (await fileResp.json()) as any
      if (!fileData.ok) {
        return Response.json({ error: `获取文件信息失败: ${fileData.description}` }, { status: 404 })
      }
      const pathStr: string = fileData.result.file_path
      filePath = pathStr
      cacheTelegramPath(fileId, pathStr)
    } catch (err: any) {
      return Response.json({ error: `无法连接 Telegram API: ${err.message || '网络错误'}` }, { status: 502 })
    }
  }

  let imageResp: Response
  try {
    imageResp = await fetch(`https://api.telegram.org/file/bot${config.tg_bot_token}/${filePath}`)
  } catch (err: any) {
    return Response.json({ error: `下载图片失败: ${err.message || '网络错误'}` }, { status: 502 })
  }
  if (!imageResp.ok) {
    return Response.json({ error: '下载图片失败' }, { status: 502 })
  }

  return new Response(imageResp.body, {
    headers: {
      'Content-Type': imageResp.headers.get('content-type') || 'image/jpeg',
      'Cache-Control': cacheControl,
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff'
    }
  })
}

export function registerImageRoutes(app: Hono<AppEnv>): void {
  // 上传图片（multipart/form-data: file, caption）
  // 存储策略由 app_config.image_storage 决定：r2 / tg / both
  app.post('/api/upload', async (c) => {
    let formData: FormData
    try {
      formData = await c.req.formData()
    } catch {
      return c.json({ error: '无效的表单数据' }, 400)
    }

    const file = formData.get('file') as any
    const caption = (formData.get('caption') as string) || ''
    const displayName = (formData.get('display_name') as string) || ''
    const category = ((formData.get('category') as string) || '').trim()
    const tags = (formData.get('tags') as string) || ''
    const folderValue = formData.get('folder_id')
    const folderId = folderValue === null || folderValue === '' ? null : Number(folderValue)
    let resourceUrl: string | null
    try {
      resourceUrl = normalizeExternalUrl(formData.get('resource_url'))
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '资料链接无效' }, 400)
    }

    if (!file || typeof file === 'string' || !file.arrayBuffer) {
      return c.json({ error: '未提供文件' }, 400)
    }
    if (!(await imageCategoryExists(c.env.DB, category))) {
      return c.json({ error: '图片分类不存在，请先创建分类' }, 400)
    }
    if (!(await imageFolderExists(c.env.DB, folderId))) {
      return c.json({ error: '目标文件夹不存在' }, 400)
    }

    const buffer = await file.arrayBuffer()

    const result = await storeImageBuffer(c.env, buffer, file.name, file.type, file.size, caption, {
      displayName,
      category,
      tags,
      resourceUrl: resourceUrl || undefined,
      folderId
    })
    if (!result.ok) {
      return c.json({ error: result.error }, 400)
    }

    return c.json(
      {
        success: true,
        id: result.id,
        key: result.key,
        url: absoluteUrl(c.req.url, result.url),
        share_url: absoluteUrl(c.req.url, result.url),
        public_id: result.public_id,
        storage: result.storage,
        tg_uploaded: result.tg_uploaded,
        tg_error: result.tg_error
      },
      201
    )
  })

  // 从 R2 读取图片（需登录）
  app.get('/api/image/r2/*', async (c) => {
    const key = decodeURIComponent(c.req.path.replace('/api/image/r2/', ''))
    if (!key) return c.json({ error: '无效的图片路径' }, 400)

    const object = await c.env.BUCKET.get(key)
    if (!object) return c.json({ error: '图片不存在' }, 404)

    const headers = new Headers()
    object.writeHttpMetadata(headers)
    headers.set('Cache-Control', 'private, max-age=86400')
    headers.set('ETag', object.httpEtag)
    return new Response(object.body, { headers })
  })

  // 从 Telegram 代理读取图片（需登录，token 不暴露给前端）
  app.get('/api/image/tg/:fileId', async (c) => {
    return serveTelegramImage(c.env, c.req.param('fileId'), 'private, max-age=3600')
  })

  // 图床公开链接：随机 public_id 不可枚举，无需登录即可在线查看/嵌入。
  app.get('/i/:publicId', async (c) => {
    const publicId = c.req.param('publicId')
    if (!/^[a-f0-9]{32}$/i.test(publicId)) return c.json({ error: '无效的图片链接' }, 400)

    const image = await c.env.DB.prepare(
      'SELECT id, key, storage, filename, display_name, mime_type, tg_file_id FROM images WHERE public_id = ?'
    )
      .bind(publicId)
      .first<any>()
    if (!image) return c.json({ error: '图片不存在或已删除' }, 404)

    if (image.storage === 'r2') {
      const object = await c.env.BUCKET.get(image.key)
      if (!object) {
        await c.env.DB.prepare('DELETE FROM images WHERE id = ?').bind(image.id).run()
        return c.json({ error: '图片已从存储中删除' }, 404)
      }
      const headers = new Headers()
      object.writeHttpMetadata(headers)
      // public_id 对应内容不会变化，但删除图片后链接需要尽快失效，因此设置 7 天缓存 + 后台再验证。
      headers.set('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400')
      const baseName = image.display_name || image.filename || 'image'
      const originalExt = String(image.filename || '').match(/\.[a-z0-9]+$/i)?.[0]
      const mimeExt =
        image.mime_type === 'image/jpeg' ? '.jpg' : `.${String(image.mime_type || 'image/png').split('/')[1] || 'png'}`
      const viewName = /\.[a-z0-9]+$/i.test(baseName) ? baseName : `${baseName}${originalExt || mimeExt}`
      headers.set('Content-Type', image.mime_type || headers.get('Content-Type') || 'application/octet-stream')
      headers.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(viewName)}`)
      headers.set('X-Content-Type-Options', 'nosniff')
      headers.set('ETag', object.httpEtag)
      return new Response(object.body, { headers })
    }

    const response = await serveTelegramImage(c.env, image.tg_file_id || image.key, 'public, max-age=3600')
    if (!response.ok) return response
    const headers = new Headers(response.headers)
    const baseName = image.display_name || image.filename || 'image'
    const originalExt = String(image.filename || '').match(/\.[a-z0-9]+$/i)?.[0]
    const mimeExt =
      image.mime_type === 'image/jpeg' ? '.jpg' : `.${String(image.mime_type || 'image/jpeg').split('/')[1] || 'jpg'}`
    const viewName = /\.[a-z0-9]+$/i.test(baseName) ? baseName : `${baseName}${originalExt || mimeExt}`
    headers.set('Content-Type', image.mime_type || 'image/jpeg')
    headers.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(viewName)}`)
    headers.set('X-Content-Type-Options', 'nosniff')
    return new Response(response.body, { status: response.status, headers })
  })

  // 测试 Telegram 配置
  app.post('/api/tg/test', async (c) => {
    const config = await getAllConfig(c.env.DB, c.env.CONFIG_ENCRYPTION_KEY)

    if (!config.tg_bot_token) {
      return c.json({ error: '未配置 Telegram Bot Token' }, 400)
    }

    // 1. 验证 Bot Token
    let meData: any
    try {
      const meResp = await fetch(`https://api.telegram.org/bot${config.tg_bot_token}/getMe`)
      meData = (await meResp.json()) as any
    } catch (err: any) {
      return c.json({ error: `无法连接 Telegram API: ${err.message || '网络错误'}` }, 502)
    }

    if (!meData.ok) {
      return c.json({ error: `Bot Token 无效: ${meData.description}` }, 400)
    }

    // 2. 验证 Chat ID（尝试发送测试消息）
    if (config.tg_chat_id) {
      let sendData: any
      try {
        const sendResp = await fetch(`https://api.telegram.org/bot${config.tg_bot_token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: config.tg_chat_id,
            text: '✅ 交易日志系统 Telegram 配置测试成功'
          })
        })
        sendData = (await sendResp.json()) as any
      } catch (err: any) {
        return c.json({ error: `无法连接 Telegram API: ${err.message || '网络错误'}` }, 502)
      }

      if (!sendData.ok) {
        return c.json(
          {
            error: `Bot 有效（@${meData.result.username}），但发送消息失败: ${sendData.description}。请确认 Chat ID 正确且 Bot 已加入该聊天。`
          },
          400
        )
      }

      return c.json({
        success: true,
        bot_name: meData.result.username,
        message: `Bot @${meData.result.username} 配置正确，测试消息已发送`
      })
    }

    return c.json({
      success: true,
      bot_name: meData.result.username,
      message: `Bot @${meData.result.username} 有效，但未配置 Chat ID`
    })
  })

  // 图床文件夹与“分类”相互独立：文件夹负责整理位置，分类负责多维检索。
  app.get('/api/image-folders', async (c) => {
    const [folders, totals] = await Promise.all([
      c.env.DB.prepare(
        `SELECT f.id,f.name,f.color,f.sort_order,f.created_at,f.updated_at,
        COUNT(i.id) AS image_count,COALESCE(SUM(i.size),0) AS total_bytes
       FROM image_folders f LEFT JOIN images i ON i.folder_id=f.id
       GROUP BY f.id ORDER BY f.sort_order ASC,f.id ASC`
      ).all(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS total,
        SUM(CASE WHEN folder_id IS NULL THEN 1 ELSE 0 END) AS root_count
       FROM images`
      ).first<{ total: number; root_count: number }>()
    ])
    return c.json({
      folders: folders.results,
      total: Number(totals?.total || 0),
      root_count: Number(totals?.root_count || 0)
    })
  })

  app.post('/api/image-folders', async (c) => {
    const parsed = z
      .object({
        name: z.string().trim().min(1).max(60),
        color: z
          .string()
          .regex(/^#[0-9a-f]{6}$/i)
          .default('#3ec9c5')
      })
      .safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: '文件夹名称或颜色无效' }, 400)
    const duplicate = await c.env.DB.prepare('SELECT id FROM image_folders WHERE name=?').bind(parsed.data.name).first()
    if (duplicate) return c.json({ error: '已存在同名文件夹' }, 409)
    const order = await c.env.DB.prepare('SELECT COALESCE(MAX(sort_order),-1)+1 AS next FROM image_folders').first<{
      next: number
    }>()
    const result = await c.env.DB.prepare('INSERT INTO image_folders(name,color,sort_order) VALUES(?,?,?)')
      .bind(parsed.data.name, parsed.data.color, Number(order?.next || 0))
      .run()
    return c.json({ success: true, id: result.meta.last_row_id, name: parsed.data.name, color: parsed.data.color }, 201)
  })

  app.put('/api/image-folders/:id', async (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: '无效的文件夹 ID' }, 400)
    const parsed = z
      .object({
        name: z.string().trim().min(1).max(60).optional(),
        color: z
          .string()
          .regex(/^#[0-9a-f]{6}$/i)
          .optional(),
        sort_order: z.number().int().min(0).max(10000).optional()
      })
      .safeParse(await c.req.json().catch(() => null))
    if (!parsed.success || !Object.keys(parsed.data).length) return c.json({ error: '没有可更新的文件夹信息' }, 400)
    const fields: string[] = [],
      values: unknown[] = []
    for (const field of ['name', 'color', 'sort_order'] as const)
      if (parsed.data[field] !== undefined) {
        fields.push(`${field}=?`)
        values.push(parsed.data[field])
      }
    try {
      const result = await c.env.DB.prepare(
        `UPDATE image_folders SET ${fields.join(',')},updated_at=datetime('now') WHERE id=?`
      )
        .bind(...values, id)
        .run()
      if (!result.meta.changes) return c.json({ error: '文件夹不存在' }, 404)
    } catch (error) {
      return c.json({ error: String(error).includes('UNIQUE') ? '已存在同名文件夹' : '文件夹更新失败' }, 409)
    }
    return c.json({ success: true })
  })

  app.delete('/api/image-folders/:id', async (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: '无效的文件夹 ID' }, 400)
    const folder = await c.env.DB.prepare('SELECT id FROM image_folders WHERE id=?').bind(id).first()
    if (!folder) return c.json({ error: '文件夹不存在' }, 404)
    const mode = c.req.query('mode') || 'delete'
    if (mode !== 'delete' && mode !== 'keep') return c.json({ error: '删除模式无效' }, 400)
    if (mode === 'delete') {
      const jobId = await createMaintenanceJob(c.env, 'delete_folder', String(id))
      try {
        await c.env.BACKUP_WORKFLOW.create({
          id: jobId,
          params: { action: 'delete_folder', jobId, folderId: id },
          retention: { successRetention: '7 days', errorRetention: '30 days' },
          locationHint: 'apac'
        })
        return c.json({ success: true, mode, status: 'queued', job_id: jobId }, 202)
      } catch (error) {
        await updateMaintenanceJob(c.env, jobId, 'failed', {
          error: error instanceof Error ? error.message : String(error)
        })
        return c.json({ error: '无法启动文件夹删除任务' }, 500)
      }
    }
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE images SET folder_id=NULL WHERE folder_id=?').bind(id),
      c.env.DB.prepare(
        "UPDATE share_links SET revoked_at=datetime('now') WHERE target_type='folder' AND target_id=? AND revoked_at IS NULL"
      ).bind(id),
      c.env.DB.prepare('DELETE FROM image_folders WHERE id=?').bind(id)
    ])
    return c.json({ success: true, mode })
  })

  // 获取图片列表（独立图床管理用）
  app.get('/api/images', async (c) => {
    const db = c.env.DB
    const page = Math.max(parseInt(c.req.query('page') || '1'), 1)
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '20'), 1), 100)
    const offset = (page - 1) * limit
    const query = (c.req.query('q') || '').trim()
    const category = (c.req.query('category') || '').trim()
    const folder = (c.req.query('folder') || '').trim()
    const where: string[] = []
    const params: any[] = []
    if (category === '__uncategorized__') {
      where.push("(category IS NULL OR TRIM(category) = '')")
    } else if (category) {
      where.push('category = ?')
      params.push(category)
    }
    if (folder === '__root__') {
      where.push('folder_id IS NULL')
    } else if (folder) {
      const folderId = Number(folder)
      if (!Number.isInteger(folderId) || folderId <= 0) return c.json({ error: '无效的文件夹筛选' }, 400)
      where.push('folder_id = ?')
      params.push(folderId)
    }
    if (query) {
      where.push('(filename LIKE ? OR display_name LIKE ? OR caption LIKE ? OR tags LIKE ?)')
      const like = `%${query}%`
      params.push(like, like, like, like)
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

    const countResult = await db
      .prepare(`SELECT COUNT(*) as total FROM images ${whereSql}`)
      .bind(...params)
      .first<{ total: number }>()
    const total = countResult?.total || 0

    const images = await db
      .prepare(
        `SELECT id, filename, display_name, storage, key, tg_file_id, size, mime_type,
      caption, public_id, category, tags, resource_url, folder_id, created_at
     FROM images ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`
      )
      .bind(...params, limit, offset)
      .all()

    const results = (images.results as any[]).map((img) => ({
      id: img.id,
      filename: img.filename,
      display_name: img.display_name,
      storage: img.storage,
      size: img.size,
      mime_type: img.mime_type,
      caption: img.caption,
      public_id: img.public_id,
      category: img.category,
      tags: img.tags,
      resource_url: img.resource_url,
      folder_id: img.folder_id,
      created_at: img.created_at,
      url: img.public_id
        ? `/i/${img.public_id}`
        : img.storage === 'r2'
          ? `/api/image/r2/${encodeURIComponent(img.key)}`
          : `/api/image/tg/${encodeURIComponent(img.tg_file_id || img.key)}`,
      share_url: img.public_id ? `${new URL(c.req.url).origin}/i/${img.public_id}` : null
    }))

    const usage = await db.prepare('SELECT COALESCE(SUM(size), 0) AS bytes FROM images').first<{ bytes: number }>()
    return c.json({ images: results, total, total_bytes: usage?.bytes || 0, page, limit })
  })

  app.put('/api/images/move', async (c) => {
    const parsed = z
      .object({
        image_ids: z.array(z.number().int().positive()).min(1).max(200),
        folder_id: z.number().int().positive().nullable()
      })
      .safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: '移动参数无效' }, 400)
    if (!(await imageFolderExists(c.env.DB, parsed.data.folder_id))) return c.json({ error: '目标文件夹不存在' }, 404)
    const placeholders = parsed.data.image_ids.map(() => '?').join(',')
    const result = await c.env.DB.prepare(`UPDATE images SET folder_id=? WHERE id IN (${placeholders})`)
      .bind(parsed.data.folder_id, ...parsed.data.image_ids)
      .run()
    return c.json({ success: true, moved: Number(result.meta.changes || 0) })
  })

  app.put('/api/images/:id', async (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: '无效的图片 ID' }, 400)
    const body = await c.req.json<any>()
    const exists = await c.env.DB.prepare('SELECT id FROM images WHERE id = ?').bind(id).first()
    if (!exists) return c.json({ error: '图片不存在' }, 404)
    const category = String(body.category || '').trim()
    if (!(await imageCategoryExists(c.env.DB, category))) {
      return c.json({ error: '图片分类不存在，请先创建分类' }, 400)
    }
    const folderId =
      body.folder_id === null || body.folder_id === '' || body.folder_id === undefined ? null : Number(body.folder_id)
    if (!(await imageFolderExists(c.env.DB, folderId))) return c.json({ error: '目标文件夹不存在' }, 400)
    let resourceUrl: string | null
    try {
      resourceUrl = normalizeExternalUrl(body.resource_url)
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '资料链接无效' }, 400)
    }
    await c.env.DB.prepare(
      'UPDATE images SET display_name = ?, category = ?, caption = ?, tags = ?, resource_url = ?, folder_id = ? WHERE id = ?'
    )
      .bind(
        body.display_name || null,
        category || null,
        body.caption || null,
        body.tags || null,
        resourceUrl,
        folderId,
        id
      )
      .run()
    return c.json({ success: true })
  })

  // 对账 R2 与 D1：修复用户直接在 R2 控制台删除后网页仍显示的问题。
  app.post('/api/images/reconcile', async (c) => {
    const jobId = await createMaintenanceJob(c.env, 'reconcile_images')
    try {
      await c.env.BACKUP_WORKFLOW.create({
        id: jobId,
        params: { action: 'reconcile_images', jobId },
        retention: { successRetention: '7 days', errorRetention: '30 days' },
        locationHint: 'apac'
      })
      return c.json({ success: true, status: 'queued', job_id: jobId }, 202)
    } catch (error) {
      await updateMaintenanceJob(c.env, jobId, 'failed', {
        error: error instanceof Error ? error.message : String(error)
      })
      return c.json({ error: '无法启动图片对账任务' }, 500)
    }
  })

  app.get('/api/maintenance-jobs/:id', async (c) => {
    const row = await c.env.DB.prepare('SELECT * FROM maintenance_jobs WHERE id=?').bind(c.req.param('id')).first<any>()
    if (!row) return c.json({ error: '后台任务不存在' }, 404)
    return c.json({ ...row, result: row.result_json ? JSON.parse(row.result_json) : null, result_json: undefined })
  })

  // 按数据库 ID 删除图片（同时删除 R2、TG 消息、D1 元数据和交易引用）
  app.delete('/api/images/:id', async (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: '无效的图片 ID' }, 400)
    const record = await c.env.DB.prepare('SELECT * FROM images WHERE id = ?').bind(id).first<any>()
    if (!record) return c.json({ error: '图片记录不存在' }, 404)
    try {
      const result = await deleteStoredImage(c.env, record)
      return c.json({ success: true, ...result })
    } catch (e: any) {
      return c.json({ error: `删除失败: ${e?.message || String(e)}` }, 502)
    }
  })

  // 兼容旧版按路径删除接口
  app.delete('/api/image/*', async (c) => {
    const db = c.env.DB
    const fullPath = c.req.path.replace('/api/image/', '')
    const [storage, ...keyParts] = fullPath.split('/')
    const key = decodeURIComponent(keyParts.join('/'))

    if (storage !== 'r2' && storage !== 'tg') {
      return c.json({ error: '无效的存储类型' }, 400)
    }

    const record = await db.prepare('SELECT * FROM images WHERE key = ?').bind(key).first<any>()
    if (!record) return c.json({ error: '图片记录不存在' }, 404)

    try {
      const result = await deleteStoredImage(c.env, record)
      return c.json({ success: true, ...result })
    } catch (e: any) {
      return c.json({ error: `删除失败: ${e?.message || String(e)}` }, 502)
    }
  })
}
