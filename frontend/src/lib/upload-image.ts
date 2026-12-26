import { api, ApiError } from '../services/api'

/**
 * 上传图片到图床，遇到网络抖动、服务端 5xx 或 Telegram 限流时自动退避重试。
 * 400 等业务参数错误不重试，立即抛给调用方。
 */
export async function uploadImageWithRetry(form: FormData, attempts = 3): Promise<{ id: number }> {
  let lastError: unknown = null
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await api.upload<{ id: number }>('/upload', form)
    } catch (error) {
      lastError = error
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) throw error
      if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 2000 * (i + 1)))
    }
  }
  throw lastError instanceof Error ? lastError : new Error('图片上传失败')
}
