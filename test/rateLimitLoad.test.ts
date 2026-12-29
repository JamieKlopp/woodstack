import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, login, makeApp, type TestApp } from './helpers'

let apps: TestApp[] = []
afterEach(() => {
  for (const t of apps) t.cleanup()
  apps = []
})

function send(method: string, body?: unknown): RequestInit {
  return { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }
}

async function workspace(agentCount: number) {
  const t = makeApp()
  apps.push(t)
  let clock = Date.parse('2026-12-29T00:00:00.000Z')
  t.ctx.now = () => new Date(clock)
  const admin = await asUser(t.app, t.password, 'Load Admin', 'load.admin')
  const adminId = (await api(t.app, admin, '/api/session')).data.me.id as string
  const tokens: string[] = []
  for (let i = 0; i < agentCount; i++) {
    const ag = await api(
      t.app,
      admin,
      '/api/admin/agents',
      send('POST', { name: 'Load Bot ' + i, role: 'member', agentMeta: { ownerMemberId: adminId, approvalPolicy: { mode: 'trusted' } }, mintToken: true, tokenScopes: ['read', 'write'] }),
    )
    expect(ag.status).toBe(201)
    tokens.push(ag.data.token as string)
  }
  const call = (token: string) => t.app.request('/api/boards', { headers: { authorization: 'Bearer ' + token } })
  return { t, tokens, call, advance: (ms: number) => (clock += ms) }
}

describe('workspace ceiling load test', () => {
  it('throttles 20 agents that each stay under 120/min once together they pass 1,200/min, without affecting another workspace', async () => {
    const a = await workspace(30)
    const b = await workspace(2)

    // Workspace A: 30 agents x 40 requests in one instant = 1,200 (each agent uses 40 of its burst of 60, under 120/min sustained).
    let allowedA = 0
    let deniedA = 0
    const scopes = new Set<string>()
    for (let round = 0; round < 40; round++) {
      for (const token of a.tokens) {
        const r = await a.call(token)
        if (r.status === 200) allowedA++
        else {
          deniedA++
          expect(r.status).toBe(429)
        }
      }
    }
    expect(allowedA).toBe(1200)
    expect(deniedA).toBe(0)

    // The next request from any agent in A is stopped by the workspace ceiling, not by that agent's own bucket
    // (each agent still has 20 of its burst left).
    const over = await a.call(a.tokens[7])
    expect(over.status).toBe(429)
    const body = (await over.json()) as any
    expect(body.error).toBe('rate_limited')
    expect(body.scope).toBe('workspace')
    scopes.add(body.scope)
    expect(over.headers.get('ratelimit-limit')).toBe('1200')

    // Keep hammering: 200 more attempts across all agents, all denied by the workspace ceiling.
    let extraDenied = 0
    for (let i = 0; i < 200; i++) {
      const r = await a.call(a.tokens[i % a.tokens.length])
      if (r.status === 429) {
        extraDenied++
        scopes.add(((await r.json()) as any).scope)
      }
    }
    expect(extraDenied).toBe(200)
    expect([...scopes]).toEqual(['workspace'])

    // Workspace B (separate tenant) is unaffected.
    let allowedB = 0
    for (let i = 0; i < 60; i++) {
      for (const token of b.tokens) if ((await b.call(token)).status === 200) allowedB++
    }
    expect(allowedB).toBe(120)

    // Audit log recorded the workspace throttling, deduplicated per actor per minute.
    const rows = a.t.ctx.db.all<{ after_json: string }>("SELECT after_json FROM audit_log WHERE action_type = 'rate_limit.throttled'")
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.length).toBeLessThanOrEqual(30)
    expect(rows.every((r) => JSON.parse(r.after_json).scope === 'workspace')).toBe(true)
    expect(b.t.ctx.db.all("SELECT id FROM audit_log WHERE action_type = 'rate_limit.throttled'").length).toBe(0)

    // After 30 s the workspace bucket refills 600 requests (1,200/min).
    a.advance(30_000)
    let refilled = 0
    for (let i = 0; i < 700; i++) if ((await a.call(a.tokens[i % a.tokens.length])).status === 200) refilled++
    expect(refilled).toBe(600)

    console.log(
      JSON.stringify({
        workspaceA: { agents: 30, allowedBeforeCeiling: allowedA, deniedAtCeiling: deniedA + 1 + extraDenied, scopes: [...scopes], auditRows: rows.length, allowedAfter30s: refilled },
        workspaceB: { agents: 2, allowed: allowedB, throttled: 0 },
      }),
    )
  })

  it('enforces the 600 writes/min workspace write ceiling across agents', async () => {
    const a = await workspace(12)
    const admin = await login(a.t.app, a.t.password)
    const board = (await api(a.t.app, admin, '/api/boards', send('POST', { title: 'Load', visibility: 'workspace' }))).data
    const listId = (await api(a.t.app, admin, '/api/boards/' + board.id)).data.lists[0].id
    let allowed = 0
    let deniedWs = 0
    // 12 agents x 50 writes = 600 allowed; each agent stays at or under its 100 write burst.
    for (let round = 0; round < 50; round++) {
      for (const token of a.tokens) {
        const r = await a.t.app.request('/api/lists/' + listId + '/cards', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
          body: JSON.stringify({ title: 'x' }),
        })
        if (r.status === 201 || r.status === 202) allowed++
      }
    }
    expect(allowed).toBe(600)
    const r = await a.t.app.request('/api/lists/' + listId + '/cards', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + a.tokens[3] },
      body: JSON.stringify({ title: 'y' }),
    })
    expect(r.status).toBe(429)
    expect(((await r.json()) as any).scope).toBe('workspace')
    deniedWs++
    expect(deniedWs).toBe(1)
  })
})
