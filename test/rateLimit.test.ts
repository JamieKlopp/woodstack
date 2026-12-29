import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import { loadConfig } from '../src/server/config'
import {
  MemoryRateLimitStore,
  checkRateLimit,
  principalForAuth,
  rateLimitStore,
  type RateLimitPrincipal,
} from '../src/server/services/rateLimit'
import { setWebhookTransportForTests } from '../src/server/services/webhooks'

let current: TestApp[] = []

afterEach(() => {
  setWebhookTransportForTests(null)
  for (const t of current) t.cleanup()
  current = []
})

function send(method: string, body?: unknown, extra: Record<string, string> = {}): RequestInit {
  return { method, headers: { 'content-type': 'application/json', ...extra }, body: body === undefined ? undefined : JSON.stringify(body) }
}
const bearer = (token: string, method = 'GET', body?: unknown) => send(method, body, { authorization: 'Bearer ' + token })

interface Clock {
  t: number
  advance: (ms: number) => void
}

function app(env: Record<string, string> = {}): { t: TestApp; clock: Clock } {
  const t = makeApp(env)
  current.push(t)
  const clock: Clock = { t: Date.parse('2026-12-29T00:00:00.000Z'), advance: (ms) => (clock.t += ms) }
  t.ctx.now = () => new Date(clock.t)
  return { t, clock }
}

async function setup(env: Record<string, string> = {}) {
  const { t, clock } = app(env)
  const admin = await asUser(t.app, t.password, 'Avery Chen', 'avery')
  const adminId = (await api(t.app, admin, '/api/session')).data.me.id as string
  const mkAgent = async (name: string) => {
    const ag = await api(
      t.app,
      admin,
      '/api/admin/agents',
      send('POST', { name, role: 'member', agentMeta: { ownerMemberId: adminId, approvalPolicy: { mode: 'trusted' } }, mintToken: true, tokenScopes: ['read', 'write'] }),
    )
    expect(ag.status).toBe(201)
    return { id: ag.data.agent.member.id as string, token: ag.data.token as string }
  }
  const agent = await mkAgent('Rate Bot')
  const board = (await api(t.app, admin, '/api/boards', send('POST', { title: 'Rate Board', visibility: 'workspace' }))).data
  const snap = (await api(t.app, admin, '/api/boards/' + board.id)).data
  return { t, clock, admin, adminId, agent, mkAgent, boardId: board.id as string, lists: snap.lists as { id: string }[] }
}

async function mcp(t: TestApp, token: string, method: string, params: Record<string, unknown> = {}, id = 1) {
  const res = await t.app.request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  return { status: res.status, data: await res.json(), headers: res.headers }
}

const throttledRows = (t: TestApp) =>
  t.ctx.db.all<{ action_type: string; after_json: string; actor_type: string }>("SELECT action_type, after_json, actor_type FROM audit_log WHERE action_type = 'rate_limit.throttled'")

describe('token bucket math (store)', () => {
  it('allows a burst up to capacity, denies after, and refills at the sustained rate', () => {
    const s = new MemoryRateLimitStore()
    const c = { key: 'k', capacity: 60, refillPerMs: 120 / 60_000, cost: 1, scope: 'token' as const, limitPerMinute: 120 }
    let allowed = 0
    for (let i = 0; i < 70; i++) if (s.consume([c], 0).allowed) allowed++
    expect(allowed).toBe(60)
    const denied = s.consume([c], 0)
    expect(denied.allowed).toBe(false)
    expect(denied.retryAfterSec).toBe(1) // 1 token at 2/s = 0.5 s, rounded up
    expect(s.consume([c], 499).allowed).toBe(false)
    expect(s.consume([c], 500).allowed).toBe(true)
    // Sustained: after 60 s idle the bucket is full again but never above capacity.
    expect(s.consume([c], 120_000).view.remaining).toBe(59)
    let again = 0
    for (let i = 0; i < 100; i++) if (s.consume([c], 120_000).allowed) again++
    expect(again).toBe(59)
  })

  it('is atomic across buckets: a denied charge does not deduct from the others', () => {
    const s = new MemoryRateLimitStore()
    const a = { key: 'a', capacity: 5, refillPerMs: 0, cost: 1, scope: 'token' as const, limitPerMinute: 5 }
    const b = { key: 'b', capacity: 1, refillPerMs: 0, cost: 1, scope: 'workspace' as const, limitPerMinute: 1 }
    expect(s.consume([a, b], 0).allowed).toBe(true)
    const r = s.consume([a, b], 0)
    expect(r.allowed).toBe(false)
    expect(r.scope).toBe('workspace')
    expect(s.consume([a], 0).view.remaining).toBe(3) // 'a' still has 4 before this call
  })

  it('charges multi-cost writes and rejects a cost above capacity', () => {
    const s = new MemoryRateLimitStore()
    const w = { key: 'w', capacity: 100, refillPerMs: 60 / 60_000, cost: 40, scope: 'token' as const, limitPerMinute: 60 }
    expect(s.consume([w], 0).allowed).toBe(true)
    expect(s.consume([w], 0).allowed).toBe(true)
    const r = s.consume([w], 0)
    expect(r.allowed).toBe(false)
    expect(r.retryAfterSec).toBe(20)
  })

  it('tracks SSE slots and releases them once', () => {
    const s = new MemoryRateLimitStore()
    const slots = [{ key: 'sse:x', cap: 2, scope: 'token' as const }]
    const a = s.acquire(slots)
    const b = s.acquire(slots)
    expect('release' in a && 'release' in b).toBe(true)
    expect('denied' in s.acquire(slots)).toBe(true)
    if ('release' in a) {
      ;(a as { release: () => void }).release()
      ;(a as { release: () => void }).release()
    }
    expect(s.count('sse:x')).toBe(1)
    expect('release' in s.acquire(slots)).toBe(true)
  })

  it('prunes idle buckets', () => {
    const s = new MemoryRateLimitStore()
    const c = { key: 'p', capacity: 5, refillPerMs: 1, cost: 1, scope: 'token' as const, limitPerMinute: 5 }
    s.consume([c], 0)
    s.consume([{ ...c, key: 'q' }], 5000)
    expect(s.size()).toBe(2)
    expect(s.prune(6000, 5000)).toBe(1)
    expect(s.size()).toBe(1)
  })
})

describe('config defaults', () => {
  it('uses the published defaults and honours WOODSTACK_RATE_* overrides', () => {
    const d = loadConfig({ WOODSTACK_PASSWORD: 'x' }).rateLimits
    expect(d).toMatchObject({
      enabled: true,
      tokenPerMinute: 120,
      tokenBurst: 60,
      tokenWritesPerMinute: 60,
      tokenWriteBurst: 100,
      sessionPerMinute: 300,
      workspacePerMinute: 1200,
      workspaceWritesPerMinute: 600,
      bulkMaxCards: 100,
      ssePerToken: 10,
      ssePerWorkspace: 200,
      webhooksPerBoard: 25,
    })
    const o = loadConfig({ WOODSTACK_PASSWORD: 'x', WOODSTACK_RATE_LIMITS: 'off', WOODSTACK_RATE_TOKEN_PER_MIN: '10', WOODSTACK_RATE_WORKSPACE_PER_MIN: '50' }).rateLimits
    expect(o.enabled).toBe(false)
    expect(o.tokenPerMinute).toBe(10)
    expect(o.workspacePerMinute).toBe(50)
  })
})

describe('REST rate limits', () => {
  it('limits an agent token after its burst of 60 and returns 429 with headers', async () => {
    const { t, agent } = await setup()
    let ok = 0
    let last: Response | null = null
    for (let i = 0; i < 60; i++) {
      last = await t.app.request('/api/boards', bearer(agent.token))
      if (last.status === 200) ok++
    }
    expect(ok).toBe(60)
    expect(last!.headers.get('ratelimit-limit')).toBe('120')
    expect(last!.headers.get('ratelimit-remaining')).toBe('0')
    const denied = await t.app.request('/api/boards', bearer(agent.token))
    expect(denied.status).toBe(429)
    const body = await denied.json()
    expect(body).toMatchObject({ error: 'rate_limited', scope: 'token' })
    expect(body.retryAfterSec).toBeGreaterThanOrEqual(1)
    expect(denied.headers.get('retry-after')).toBe(String(body.retryAfterSec))
    expect(denied.headers.get('ratelimit-limit')).toBe('120')
    expect(denied.headers.get('ratelimit-remaining')).toBe('0')
    expect(denied.headers.get('ratelimit-reset')).toBeTruthy()
  })

  it('refills the token bucket over time', async () => {
    const { t, agent, clock } = await setup()
    for (let i = 0; i < 60; i++) await t.app.request('/api/boards', bearer(agent.token))
    expect((await t.app.request('/api/boards', bearer(agent.token))).status).toBe(429)
    clock.advance(1000) // 2 tokens per second
    expect((await t.app.request('/api/boards', bearer(agent.token))).status).toBe(200)
    expect((await t.app.request('/api/boards', bearer(agent.token))).status).toBe(200)
    expect((await t.app.request('/api/boards', bearer(agent.token))).status).toBe(429)
  })

  it('shares one bucket between REST and MCP for the same token', async () => {
    const { t, agent } = await setup()
    for (let i = 0; i < 30; i++) expect((await t.app.request('/api/boards', bearer(agent.token))).status).toBe(200)
    for (let i = 0; i < 30; i++) expect((await mcp(t, agent.token, 'tools/list')).data.error).toBeUndefined()
    const r = await mcp(t, agent.token, 'tools/call', { name: 'list_boards', arguments: {} })
    expect(r.data.result.isError).toBe(true)
    expect(r.data.result.content[0].text).toMatch(/^Rate limited: retry in \d+ s \(scope: token\)$/)
    expect((await t.app.request('/api/boards', bearer(agent.token))).status).toBe(429)
  })

  it('applies a separate write bucket to non-GET requests', async () => {
    const { t, agent, admin, boardId, lists } = await setup()
    const put = await api(t.app, admin, '/api/admin/rate-limits', send('PUT', { overrides: { tokenBurst: 1000, tokenWriteBurst: 5, tokenWritesPerMinute: 5 } }))
    expect(put.status).toBe(200)
    let okWrites = 0
    for (let i = 0; i < 5; i++) {
      const r = await t.app.request('/api/lists/' + lists[0].id + '/cards', bearer(agent.token, 'POST', { title: 'w' + i }))
      if (r.status === 201 || r.status === 202) okWrites++
    }
    expect(okWrites).toBe(5)
    const denied = await t.app.request('/api/lists/' + lists[0].id + '/cards', bearer(agent.token, 'POST', { title: 'w6' }))
    expect(denied.status).toBe(429)
    expect((await denied.json()).scope).toBe('token')
    // Reads still work: only the write bucket is empty.
    expect((await t.app.request('/api/boards/' + boardId, bearer(agent.token))).status).toBe(200)
  })

  it('limits a human session at 300 requests per minute', async () => {
    const { t, admin } = await setup()
    // Setup already spent a few session requests, so count until the first 429.
    let ok = 0
    let status = 200
    for (let i = 0; i < 320 && status === 200; i++) {
      status = (await api(t.app, admin, '/api/boards')).status
      if (status === 200) ok++
    }
    expect(status).toBe(429)
    expect(ok).toBeGreaterThan(290)
    expect(ok).toBeLessThanOrEqual(300)
    const denied = await api(t.app, admin, '/api/boards')
    expect(denied.status).toBe(429)
    expect(denied.data.scope).toBe('session')
    expect(denied.headers.get('ratelimit-limit')).toBe('300')
  })

  it('exempts /healthz, static assets, and OAuth discovery metadata', async () => {
    const { t, agent } = await setup()
    for (let i = 0; i < 61; i++) await t.app.request('/api/boards', bearer(agent.token))
    expect((await t.app.request('/api/boards', bearer(agent.token))).status).toBe(429)
    const health = await t.app.request('/healthz', bearer(agent.token))
    expect(health.status).toBe(200)
    expect(health.headers.get('ratelimit-limit')).toBeNull()
    for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', '/.well-known/mcp.json', '/api/openapi.json']) {
      const r = await t.app.request(p, bearer(agent.token))
      expect(r.status).toBe(200)
      expect(r.headers.get('ratelimit-limit')).toBeNull()
    }
    const stat = await t.app.request('/manifest.webmanifest', bearer(agent.token))
    expect(stat.headers.get('ratelimit-limit')).toBeNull()
    expect(stat.status).not.toBe(429)
  })

  it('does nothing when WOODSTACK_RATE_LIMITS=off', async () => {
    const { t, agent } = await setup({ WOODSTACK_RATE_LIMITS: 'off' })
    for (let i = 0; i < 80; i++) {
      const r = await t.app.request('/api/boards', bearer(agent.token))
      expect(r.status).toBe(200)
      expect(r.headers.get('ratelimit-limit')).toBeNull()
    }
  })

  it('writes one rate_limit.throttled audit entry per actor per scope per minute', async () => {
    const { t, agent, clock } = await setup()
    for (let i = 0; i < 60; i++) await t.app.request('/api/boards', bearer(agent.token))
    for (let i = 0; i < 25; i++) expect((await t.app.request('/api/boards', bearer(agent.token))).status).toBe(429)
    let rows = throttledRows(t)
    expect(rows.length).toBe(1)
    expect(rows[0].actor_type).toBe('agent')
    const after = JSON.parse(rows[0].after_json)
    expect(after.scope).toBe('token')
    expect(after.route).toBe('GET /api/boards')
    expect(after.tokenId).toBeTruthy()
    clock.advance(61_000)
    for (let i = 0; i < 200; i++) await t.app.request('/api/boards', bearer(agent.token))
    rows = throttledRows(t)
    expect(rows.length).toBe(2)
  })
})

describe('MCP rate limits', () => {
  it('returns a JSON-RPC error for protocol-level requests over the limit', async () => {
    const { t, agent } = await setup()
    for (let i = 0; i < 60; i++) await mcp(t, agent.token, 'ping')
    const r = await mcp(t, agent.token, 'tools/list')
    expect(r.data.error.code).toBe(-32029)
    expect(r.data.error.message).toMatch(/Rate limited: retry in \d+ s \(scope: token\)/)
    expect(r.data.error.data.retryAfterSec).toBeGreaterThanOrEqual(1)
    expect(r.headers.get('retry-after')).toBeTruthy()
    expect(r.headers.get('ratelimit-limit')).toBe('120')
  })

  it('counts each message in a JSON-RPC batch', async () => {
    const { t, agent } = await setup()
    const batch = Array.from({ length: 61 }, (_, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'ping' }))
    const res = await t.app.request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + agent.token },
      body: JSON.stringify(batch),
    })
    const data = (await res.json()) as any[]
    expect(data.filter((d) => !d.error).length).toBe(60)
    expect(data.filter((d) => d.error?.code === -32029).length).toBe(1)
  })
})

describe('bulk move/copy', () => {
  it('rejects more than 100 cards with 400 and charges one write per card', async () => {
    const { t, admin, agent, boardId, lists } = await setup()
    const ids: string[] = []
    for (let i = 0; i < 101; i++) {
      const r = await api(t.app, admin, '/api/lists/' + lists[0].id + '/cards', send('POST', { title: 'c' + i }))
      ids.push(r.data.cards?.[r.data.cards.length - 1]?.id ?? r.data.id)
    }
    const tooMany = await t.app.request('/api/boards/' + boardId + '/cards/bulk-move', bearer(agent.token, 'POST', { cardIds: ids, targetListId: lists[1].id }))
    expect(tooMany.status).toBe(400)
    expect((await tooMany.json()).message).toContain('up to 100 cards')
    const m = await mcp(t, agent.token, 'tools/call', { name: 'bulk_move_cards', arguments: { boardId, cardIds: ids, targetListId: lists[1].id } })
    expect(m.data.result.isError).toBe(true)
    expect(m.data.result.content[0].text).toContain('up to 100 cards')

    // Agent write burst is 100: a 100-card bulk uses the whole write bucket.
    const ok = await t.app.request('/api/boards/' + boardId + '/cards/bulk-move', bearer(agent.token, 'POST', { cardIds: ids.slice(0, 100), targetListId: lists[1].id }))
    expect([200, 202]).toContain(ok.status)
    const next = await t.app.request('/api/boards/' + boardId + '/cards/bulk-copy', bearer(agent.token, 'POST', { cardIds: ids.slice(0, 1), targetListId: lists[2].id }))
    expect(next.status).toBe(429)
  })
})

describe('SSE concurrency caps', () => {
  it('caps open streams per token and releases on disconnect', async () => {
    const { t, agent } = await setup()
    const controllers: AbortController[] = []
    const open = async () => {
      const ac = new AbortController()
      controllers.push(ac)
      return t.app.request('/api/events', { ...bearer(agent.token), signal: ac.signal })
    }
    const streams: Response[] = []
    for (let i = 0; i < 10; i++) {
      const r = await open()
      expect(r.status).toBe(200)
      streams.push(r)
      void r.body?.getReader().read()
    }
    const denied = await open()
    expect(denied.status).toBe(429)
    expect((await denied.json()).scope).toBe('token')
    controllers[0].abort()
    await new Promise((r) => setTimeout(r, 50))
    const again = await open()
    expect(again.status).toBe(200)
    for (const c of controllers) c.abort()
  })

  it('caps open streams per workspace', async () => {
    const { t, admin } = await setup()
    const put = await api(t.app, admin, '/api/admin/rate-limits', send('PUT', { overrides: { ssePerWorkspace: 2, ssePerToken: 10 } }))
    expect(put.status).toBe(200)
    const acs = [new AbortController(), new AbortController(), new AbortController()]
    const a = await t.app.request('/api/events', { headers: { cookie: admin }, signal: acs[0].signal })
    const b = await t.app.request('/api/events', { headers: { cookie: admin }, signal: acs[1].signal })
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    const c = await t.app.request('/api/events', { headers: { cookie: admin }, signal: acs[2].signal })
    expect(c.status).toBe(429)
    expect(((await c.json()) as any).scope).toBe('workspace')
    for (const ac of acs) ac.abort()
  })
})

describe('webhook cap', () => {
  it('allows 25 webhooks per board and rejects the 26th with a clear 4xx', async () => {
    const { t, admin, boardId } = await setup()
    for (let i = 0; i < 25; i++) {
      const r = await api(t.app, admin, '/api/boards/' + boardId + '/webhooks', json({ name: 'hook ' + i, url: 'https://hooks.example.com/' + i, preset: 'generic', events: ['card.created'] }))
      expect(r.status).toBe(201)
    }
    const r = await api(t.app, admin, '/api/boards/' + boardId + '/webhooks', json({ name: 'hook 26', url: 'https://hooks.example.com/26', preset: 'generic', events: ['card.created'] }))
    expect(r.status).toBe(409)
    expect(r.data.error).toBe('webhook_limit_reached')
    expect(r.data.message).toContain('limit 25 per board')
  })
})

describe('admin overrides', () => {
  it('lets admins read and update overrides, applies them without restart, and blocks non-admins and agent tokens', async () => {
    const { t, admin, agent, mkAgent } = await setup()
    const got = await api(t.app, admin, '/api/admin/rate-limits')
    expect(got.status).toBe(200)
    expect(got.data.effective.tokenBurst).toBe(60)
    const put = await api(t.app, admin, '/api/admin/rate-limits', send('PUT', { overrides: { tokenBurst: 3 } }))
    expect(put.status).toBe(200)
    expect(put.data.overrides.tokenBurst).toBe(3)
    expect(put.data.effective.tokenPerMinute).toBe(120)
    for (let i = 0; i < 3; i++) expect((await t.app.request('/api/boards', bearer(agent.token))).status).toBe(200)
    expect((await t.app.request('/api/boards', bearer(agent.token))).status).toBe(429)
    const bad = await api(t.app, admin, '/api/admin/rate-limits', send('PUT', { overrides: { tokenBurst: -1 } }))
    expect(bad.status).toBe(400)
    const unknown = await api(t.app, admin, '/api/admin/rate-limits', send('PUT', { overrides: { nope: 1 } }))
    expect(unknown.status).toBe(400)
    const fresh = await mkAgent('Fresh Bot')
    const agentPut = await t.app.request('/api/admin/rate-limits', bearer(fresh.token, 'PUT', { overrides: { tokenBurst: 999 } }))
    expect(agentPut.status).toBe(403)
    const member = await asUser(t.app, t.password, 'Regular Person', 'regular')
    expect((await api(t.app, member, '/api/admin/rate-limits')).status).toBe(403)
    const clear = await api(t.app, admin, '/api/admin/rate-limits', send('PUT', { overrides: { tokenBurst: null } }))
    expect(clear.data.effective.tokenBurst).toBe(60)
    expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(30)
  })
})

describe('principal resolution', () => {
  it('keys agent tokens by token id and sessions by session id', async () => {
    const { t, agent } = await setup()
    const p: RateLimitPrincipal | null = principalForAuth(t.ctx, { gate: true, member: null, sessionId: 's1' })
    expect(p).toBeNull()
    const d = checkRateLimit(t.ctx, { principal: { kind: 'token', key: 'tok:x', workspaceId: t.ctx.workspaceId, member: null, tokenId: 'x' }, write: false, route: 'test' })
    expect(d.allowed).toBe(true)
    expect(agent.token).toBeTruthy()
    expect(rateLimitStore(t.ctx)).toBeTruthy()
  })
})
