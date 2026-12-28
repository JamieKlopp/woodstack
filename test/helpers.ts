import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadConfig, type Config } from '../src/server/config'
import { createCtx, type Ctx } from '../src/server/context'
import { createApp } from '../src/server/http/app'
import { resetLoginLimits } from '../src/server/auth'
import { resetOAuthRateLimits } from '../src/server/services/oauth'

type App = ReturnType<typeof createApp>

export interface TestApp {
  ctx: Ctx
  app: App
  dir: string
  password: string
  cleanup: () => void
}

export function makeApp(env: NodeJS.ProcessEnv = {}, overrides: Partial<Config> = {}): TestApp {
  resetLoginLimits()
  resetOAuthRateLimits()
  const dir = mkdtempSync(path.join(tmpdir(), 'waypoint-'))
  const password = 'correct horse battery'
  const config = loadConfig(
    {
      WAYPOINT_PASSWORD: password,
      WAYPOINT_SEED: 'none',
      WAYPOINT_DATA_DIR: dir,
      WAYPOINT_DUE_SOON_HOURS: '24',
      WAYPOINT_ALLOW_SELF_SIGNUP: 'true',
      ...env,
    },
    overrides,
  )
  const ctx = createCtx(config, { inMemory: true })
  const app = createApp(ctx)
  return {
    ctx,
    app,
    dir,
    password,
    cleanup: () => {
      ctx.db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export function json(body: unknown, extra: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extra },
    body: JSON.stringify(body),
  }
}

export async function login(app: App, password: string): Promise<string> {
  const res = await app.request('/login', json({ password }))
  if (res.status !== 200) throw new Error(`login failed ${res.status} ${await res.text()}`)
  const cookie = res.headers.get('set-cookie')
  if (!cookie) throw new Error('no cookie')
  return cookie.split(';')[0]
}

export async function become(app: App, cookie: string, body: Record<string, unknown>): Promise<string> {
  const res = await app.request('/api/session/identity', json(body, { cookie }))
  if (res.status !== 200 && res.status !== 201) throw new Error(`identity failed ${res.status} ${await res.text()}`)
  return cookie
}

export async function asUser(app: App, password: string, displayName: string, username?: string): Promise<string> {
  const cookie = await login(app, password)
  return become(app, cookie, { displayName, username })
}

export async function api(app: App, cookie: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('cookie', cookie)
  const res = await app.request(path, { ...init, headers })
  const text = await res.text()
  let data: any = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  }
  return { status: res.status, data, headers: res.headers, text }
}
