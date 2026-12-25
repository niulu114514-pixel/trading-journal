import { applyD1Migrations, env, SELF } from 'cloudflare:test'
import { beforeEach, describe, expect, it } from 'vitest'

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    CONFIG_ENCRYPTION_KEY: string
    SETUP_TOKEN: string
    TEST_MIGRATIONS: { name: string; queries: string[] }[]
  }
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

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.batch([
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM images'),
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('DELETE FROM login_attempts'),
    env.DB.prepare('DELETE FROM users')
  ])
})

describe('settings validation', () => {
  it('validates create and update payloads', async () => {
    const cookie = await setupOwner()
    const headers = { 'Content-Type': 'application/json', Cookie: cookie }

    const badCategory = await SELF.fetch('https://example.com/api/settings', {
      method: 'POST',
      headers,
      body: JSON.stringify({ category: 'bad category!', label: '名称', value: 'x' })
    })
    expect(badCategory.status).toBe(400)
    expect((await badCategory.json<{ error: string }>()).error).toContain('category')

    const emptyLabel = await SELF.fetch('https://example.com/api/settings', {
      method: 'POST',
      headers,
      body: JSON.stringify({ category: 'symbol', label: '   ', value: 'x' })
    })
    expect(emptyLabel.status).toBe(400)

    const longValue = await SELF.fetch('https://example.com/api/settings', {
      method: 'POST',
      headers,
      body: JSON.stringify({ category: 'symbol', label: '名称', value: 'x'.repeat(121) })
    })
    expect(longValue.status).toBe(400)

    const malformed = await SELF.fetch('https://example.com/api/settings', {
      method: 'POST',
      headers,
      body: '{bad json'
    })
    expect(malformed.status).toBe(400)

    const created = await SELF.fetch('https://example.com/api/settings', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        category: 'symbol',
        label: ' 黄金 ',
        value: ' XAUUSD ',
        color: '#3ec9c5',
        sort_order: 3,
        is_active: true
      })
    })
    expect(created.status).toBe(201)
    const { id } = await created.json<{ id: number }>()

    const moveCategory = await SELF.fetch(`https://example.com/api/settings/${id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ category: 'timeframe' })
    })
    expect(moveCategory.status).toBe(400)

    const invalidUpdate = await SELF.fetch(`https://example.com/api/settings/${id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ label: '' })
    })
    expect(invalidUpdate.status).toBe(400)

    const toggle = await SELF.fetch(`https://example.com/api/settings/${id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ is_active: false })
    })
    expect(toggle.status).toBe(200)

    const rows = await (
      await SELF.fetch('https://example.com/api/settings?category=symbol', { headers })
    ).json<Array<{ id: number; label: string; value: string; is_active: number }>>()
    expect(rows.find((row) => row.id === id)).toMatchObject({ label: '黄金', value: 'XAUUSD', is_active: 0 })

    expect((await SELF.fetch(`https://example.com/api/settings/${id}`, { method: 'DELETE', headers })).status).toBe(200)
    expect(
      (await SELF.fetch('https://example.com/api/settings/not-a-number', { method: 'DELETE', headers })).status
    ).toBe(400)
  })
})
