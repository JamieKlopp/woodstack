import { createHmac } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import { Db } from '../src/server/db/sqlite'
import { migrate, migrationSource } from '../src/server/db/schema'
import { buildOpenApiSpec } from '../src/server/openapi'
import {
  dispatchBoardWebhookEventAsync,
  setWebhookTransportForTests,
  signStripeWebhookPayload,
} from '../src/server/services/webhooks'

interface Captured {
  path: string
  headers: http.IncomingHttpHeaders
  body: Buffer
}

let t: TestApp
let admin: string
let adminId: string
let boardId: string
let cardId: string
let server: http.Server
let received: Captured[]
let clock: number
let replyStatus: number

beforeEach(async () => {
  t = makeApp()
  clock = Date.parse('2026-12-28T12:00:00.250Z')
  received = []
  replyStatus = 204
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      received.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) })
      res.statusCode = replyStatus
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  // Webhook URLs must be public HTTPS; forward only to this test's loopback receiver.
  setWebhookTransportForTests({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: (_url, init) =>
      fetch('http://127.0.0.1:' + port + new URL(String(_url)).pathname, {
        method: 'POST',
        redirect: 'manual',
        headers: init?.headers,
        body: init?.body,
      }),
  })
  admin = await asUser(t.app, t.password, 'Avery Chen', 'avery')
  adminId = (await api(t.app, admin, '/api/session')).data.me.id
  boardId = (await api(t.app, admin, '/api/boards', json({ title: 'Signing Board', visibility: 'private' }))).data.id
  const snap = (await api(t.app, admin, '/api/boards/' + boardId)).data
  cardId = (await api(t.app, admin, '/api/lists/' + snap.lists[0].id + '/cards', json({ title: 'Initial' }))).data.cards[0].id
  t.ctx.now = () => new Date(clock)
})

afterEach(async () => {
  setWebhookTransportForTests(null)
  t.cleanup()
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const base = () => '/api/boards/' + boardId + '/webhooks'

function create(extra: Record<string, unknown> = {}) {
  return api(t.app, admin, base(), json({
    name: 'Hook',
    url: 'https://hooks.example.com/receive',
    preset: 'generic',
    events: ['card.created', 'comment.created', 'mention.created'],
    ...extra,
  }))
}

function patch(id: string, body: Record<string, unknown>) {
  return api(t.app, admin, base() + '/' + id, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

function list() {
  return api(t.app, admin, base())
}

function sendTest(id: string) {
  return api(t.app, admin, base() + '/' + id + '/test', json({}))
}

/** Independent receiver-side verification over the raw bytes. */
function verify(c: Captured, secret: string): { t: number; ok: boolean } {
  const header = String(c.headers['x-woodstack-stripe-signature'] ?? '')
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header)
  if (!m) return { t: NaN, ok: false }
  const expected = createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(Buffer.concat([Buffer.from(m[1] + '.', 'utf8'), c.body]))
    .digest('hex')
  return { t: Number(m[1]), ok: expected === m[2] }
}

async function waitFor(n: number) {
  for (let i = 0; i < 100 && received.length < n; i++) await new Promise((r) => setTimeout(r, 10))
  await new Promise((r) => setTimeout(r, 30))
}

async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await t.app.request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const data: any = await res.json()
  const text = data.result?.content?.[0]?.text ?? JSON.stringify(data.error ?? data)
  let parsed: any = text
  try {
    parsed = JSON.parse(text)
  } catch {
    // keep text
  }
  return { parsed, text: String(text), isError: data.result?.isError === true || !!data.error }
}

async function agent(mode: 'trusted' | 'inherit', role = 'admin') {
  const ag = await api(t.app, admin, '/api/admin/agents', json({
    name: 'Signing Bot ' + mode,
    role,
    agentMeta: { ownerMemberId: adminId, approvalPolicy: { mode } },
    mintToken: true,
    tokenScopes: ['read', 'write'],
  }))
  expect(ag.status).toBe(201)
  return ag.data.token as string
}

const customHeaders = (c: Captured) =>
  Object.keys(c.headers)
    .filter((h) => h.startsWith('x-woodstack-') || ['content-type', 'user-agent'].includes(h))
    .sort()

describe('Stripe-style webhook signatures', () => {
  it('matches a known-answer vector and uses the whole secret as the key', () => {
    const body = '{"event":"card.created","title":"Café 東京 🌲"}'
    expect(signStripeWebhookPayload('whsec_known_answer_0123456789', 1798459200, body)).toBe(
      't=1798459200,v1=1ac5035c21c3847801b4e963bcb1e705cf7b4f36d3229252ba410f38c3cd4399',
    )
  })

  it('signs the exact UTF-8 bytes received by a local receiver, including test deliveries', async () => {
    const secret = 'whsec_caller supplied +/= Ünïcode'
    const r = await create({ signatureFormat: 'stripe', secret })
    expect(r.status).toBe(201)
    expect(r.data.secret).toBe(secret)
    expect(r.data.webhook.signatureFormat).toBe('stripe')

    await dispatchBoardWebhookEventAsync(t.ctx, boardId, 'card.created', { title: 'Café 東京 🌲' })
    expect(received.length).toBe(1)
    const c = received[0]
    expect(c.body.toString('utf8')).toContain('Café 東京 🌲')
    expect(verify(c, secret)).toEqual({ t: Math.floor(clock / 1000), ok: true })
    expect(verify(c, secret.slice('whsec_'.length)).ok).toBe(false)
    expect(verify({ ...c, body: Buffer.concat([c.body, Buffer.from(' ')]) }, secret).ok).toBe(false)

    expect(customHeaders(c)).toEqual([
      'content-type',
      'user-agent',
      'x-woodstack-delivery',
      'x-woodstack-event',
      'x-woodstack-signature',
      'x-woodstack-stripe-signature',
      'x-woodstack-timestamp',
    ])
    const legacy = createHmac('sha256', secret)
      .update(String(c.headers['x-woodstack-timestamp']) + '.')
      .update(c.body)
      .digest('hex')
    expect(c.headers['x-woodstack-signature']).toBe('sha256=' + legacy)

    expect((await sendTest(r.data.webhook.id)).status).toBe(200)
    expect(received[1].headers['x-woodstack-event']).toBe('webhook.test')
    expect(verify(received[1], secret).ok).toBe(true)
  })

  it('uses a fresh timestamp after a failed delivery and when time passes during DNS lookup', async () => {
    const r = await create({ signatureFormat: 'stripe' })
    expect(r.data.secret).toMatch(/^whsec_[0-9a-f]{48}$/)
    const id = r.data.webhook.id
    replyStatus = 500
    expect((await sendTest(id)).data.delivery.ok).toBe(false)
    const first = verify(received[0], r.data.secret)

    replyStatus = 204
    clock += 10 * 60_000
    expect((await sendTest(id)).data.delivery.ok).toBe(true)
    const second = verify(received[1], r.data.secret)
    expect(first.ok).toBe(true)
    expect(second).toEqual({ t: first.t + 600, ok: true })

    const sent: string[] = []
    await dispatchBoardWebhookEventAsync(t.ctx, boardId, 'card.created', { title: 'x' }, {
      lookup: async () => {
        clock += 5_000
        return [{ address: '93.184.216.34', family: 4 }]
      },
      fetchImpl: async (_u, init) => {
        sent.push(String((init?.headers as Record<string, string>)['x-woodstack-stripe-signature']))
        return { status: 200, ok: true }
      },
    })
    expect(sent[0].startsWith('t=' + Math.floor(clock / 1000) + ',')).toBe(true)
  })

  it('keeps default headers unchanged for omitted and explicit woodstack formats', async () => {
    const a = await create()
    expect(a.status).toBe(201)
    expect(a.data.webhook).toMatchObject({ signatureFormat: 'woodstack', mentionedUserId: null })
    expect(a.data.secret).toMatch(/^whsec_/)
    await sendTest(a.data.webhook.id)
    const b = await create({ signatureFormat: 'woodstack' })
    await sendTest(b.data.webhook.id)
    expect(received.length).toBe(2)
    for (const c of received) {
      expect(customHeaders(c)).toEqual([
        'content-type',
        'user-agent',
        'x-woodstack-delivery',
        'x-woodstack-event',
        'x-woodstack-signature',
        'x-woodstack-timestamp',
      ])
    }
  })

  it('round-trips through REST create, update, and list, and never lists secrets', async () => {
    const r = await create({ signatureFormat: 'stripe' })
    const id = r.data.webhook.id
    let l = await list()
    expect(l.data.webhooks[0]).toMatchObject({ id, signatureFormat: 'stripe', mentionedUserId: null })
    expect(l.text).not.toContain(r.data.secret)

    const renamed = await patch(id, { name: 'Renamed' })
    expect(renamed.data.webhook.signatureFormat).toBe('stripe')
    const changed = await patch(id, { signatureFormat: 'woodstack', mentionedUserId: adminId })
    expect(changed.status).toBe(200)
    expect(changed.data.webhook).toMatchObject({ signatureFormat: 'woodstack', mentionedUserId: adminId })
    l = await list()
    expect(l.data.webhooks[0]).toMatchObject({ signatureFormat: 'woodstack', mentionedUserId: adminId })

    const back = await patch(id, { signatureFormat: 'stripe', mentionedUserId: null })
    expect(back.data.webhook).toMatchObject({ signatureFormat: 'stripe', mentionedUserId: null })
  })

  it('rejects unknown signature formats with 400', async () => {
    const r = await create()
    for (const bad of ['github', '', 'Stripe', null, 1, true, {}, ['stripe']]) {
      expect((await create({ signatureFormat: bad })).status).toBe(400)
      expect((await patch(r.data.webhook.id, { signatureFormat: bad })).status).toBe(400)
    }
    const l = await list()
    expect(l.data.webhooks.length).toBe(1)
    expect(l.data.webhooks[0].signatureFormat).toBe('woodstack')
  })

  it('round-trips through MCP and documents the fields in OpenAPI and the tool schema', async () => {
    const token = await agent('trusted')
    const r = await mcp(token, 'create_webhook', {
      boardId,
      name: 'MCP hook',
      url: 'https://hooks.example.com/mcp',
      events: ['mention.created'],
      signatureFormat: 'stripe',
      mentionedUserId: adminId,
    })
    expect(r.isError).toBe(false)
    expect(r.parsed.webhook).toMatchObject({ signatureFormat: 'stripe', mentionedUserId: adminId })
    const l = await mcp(token, 'list_webhooks', { boardId })
    expect(l.parsed.webhooks[0]).toMatchObject({ signatureFormat: 'stripe', mentionedUserId: adminId })

    const bad = await mcp(token, 'create_webhook', { boardId, name: 'Bad', url: 'https://hooks.example.com/mcp', signatureFormat: 'other' })
    expect(bad.isError).toBe(true)

    const rest = await t.app.request('http://localhost/api/boards/' + boardId + '/webhooks', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ name: 'Unknown', url: 'https://hooks.example.com/mcp', events: ['card.created'], signatureFormat: 'other' }),
    })
    expect(rest.status).toBe(400)

    const tools = await t.app.request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    const tool = ((await tools.json()) as any).result.tools.find((x: any) => x.name === 'create_webhook')
    expect(tool.inputSchema.properties.signatureFormat.enum).toEqual(['woodstack', 'stripe'])
    expect(tool.inputSchema.properties.mentionedUserId).toBeTruthy()

    const spec: any = buildOpenApiSpec('http://localhost', '0.1.0')
    const path = spec.paths['/api/boards/{boardId}/webhooks']
    expect(path.post.requestBody.content['application/json'].schema.properties.signatureFormat).toEqual({ $ref: '#/components/schemas/WebhookSignatureFormat' })
    expect(spec.components.schemas.WebhookSignatureFormat.enum).toEqual(['woodstack', 'stripe'])
    expect(spec.paths['/api/boards/{boardId}/webhooks/{webhookId}'].patch.requestBody.content['application/json'].schema.properties.mentionedUserId).toBeTruthy()
  })

  it('preserves signature format and mention filter through approval and restores them on undo', async () => {
    const token = await agent('inherit')
    const invalid = await t.app.request('http://localhost/api/boards/' + boardId + '/webhooks', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ name: 'Unknown', url: 'https://hooks.example.com/mcp', events: ['card.created'], signatureFormat: 'other' }),
    })
    expect(invalid.status).toBe(400)

    const proposed = await mcp(token, 'create_webhook', {
      boardId,
      name: 'Gated',
      url: 'https://hooks.example.com/gated',
      events: ['mention.created'],
      signatureFormat: 'stripe',
      mentionedUserId: adminId,
    })
    expect(proposed.parsed.pending_approval).toBe(true)
    expect((await list()).data.webhooks.length).toBe(0)
    const approved = await api(t.app, admin, '/api/proposals/' + proposed.parsed.proposal_id + '/approve', json({}))
    expect(approved.status).toBe(200)
    const hook = (await list()).data.webhooks[0]
    expect(hook).toMatchObject({ name: 'Gated', signatureFormat: 'stripe', mentionedUserId: adminId })

    const upd = await t.app.request('http://localhost/api/boards/' + boardId + '/webhooks/' + hook.id, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ signatureFormat: 'woodstack', mentionedUserId: null }),
    })
    expect(upd.status).toBe(202)
    const proposal: any = await upd.json()
    expect((await api(t.app, admin, '/api/proposals/' + proposal.proposal_id + '/approve', json({}))).status).toBe(200)
    expect((await list()).data.webhooks[0]).toMatchObject({ signatureFormat: 'woodstack', mentionedUserId: null })

    const undone = await api(t.app, admin, '/api/proposals/' + proposal.proposal_id + '/undo', json({}))
    expect(undone.status).toBe(200)
    expect((await list()).data.webhooks[0]).toMatchObject({ signatureFormat: 'stripe', mentionedUserId: adminId })
  })

  it('filters only mention.created deliveries and validates the mentioned member', async () => {
    const other = await asUser(t.app, t.password, 'Blake Other', 'blake')
    const blakeId = (await api(t.app, other, '/api/session')).data.me.id as string

    // The board is private, so Blake has no access.
    expect((await create({ mentionedUserId: blakeId })).status).toBe(400)
    expect((await create({ mentionedUserId: 'mb_missing' })).status).toBe(400)
    expect((await create({ mentionedUserId: '' })).status).toBe(400)
    expect((await create({ mentionedUserId: 42 })).status).toBe(400)

    const added = await api(t.app, admin, '/api/boards/' + boardId + '/members', json({ memberId: blakeId, role: 'member' }))
    expect([200, 201]).toContain(added.status)

    const filtered = await create({ url: 'https://hooks.example.com/blake', mentionedUserId: blakeId, signatureFormat: 'stripe' })
    expect(filtered.status).toBe(201)
    expect((await create({ url: 'https://hooks.example.com/all' })).status).toBe(201)

    expect((await api(t.app, admin, '/api/cards/' + cardId + '/comments', json({ body: 'Hello @avery' }))).status).toBe(201)
    await waitFor(3)
    const summary = () => received.map((c) => c.path + ' ' + c.headers['x-woodstack-event']).sort()
    expect(summary()).toEqual([
      '/all comment.created',
      '/all mention.created',
      '/blake comment.created',
    ])

    received = []
    expect((await api(t.app, admin, '/api/cards/' + cardId + '/comments', json({ body: 'Hello @blake' }))).status).toBe(201)
    await waitFor(4)
    expect(summary()).toEqual([
      '/all comment.created',
      '/all mention.created',
      '/blake comment.created',
      '/blake mention.created',
    ])

    // Test deliveries are always sent.
    received = []
    await sendTest(filtered.data.webhook.id)
    expect(summary()).toEqual(['/blake webhook.test'])

    received = []
    expect((await api(t.app, admin, '/api/boards/' + boardId + '/webhooks/' + filtered.data.webhook.id, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mentionedUserId: 'mb_missing' }),
    })).status).toBe(400)

    const token = await agent('trusted')
    const bad = await mcp(token, 'create_webhook', {
      boardId,
      name: 'Bad filter',
      url: 'https://hooks.example.com/mcp',
      events: ['mention.created'],
      mentionedUserId: 'mb_missing',
    })
    expect(bad.isError).toBe(true)
  })

  it('migrates existing schema 29 webhooks to the default signature format', () => {
    const db = new Db(':memory:')
    try {
      db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)')
      for (let v = 0; v < 29; v++) {
        db.exec('PRAGMA foreign_keys = OFF')
        db.exec(migrationSource(v))
      }
      db.run('INSERT INTO schema_version (version) VALUES (29)')
      const at = new Date(clock).toISOString()
      db.run("INSERT INTO workspaces (id, name, created_at) VALUES ('ws', 'W', ?)", [at])
      db.run("INSERT INTO boards (id, workspace_id, title, visibility, created_at, updated_at, activity_at) VALUES ('b', 'ws', 'B', 'workspace', ?, ?, ?)", [at, at, at])
      db.run(
        "INSERT INTO board_webhooks (id, board_id, name, url, preset, events_json, secret_enc, enabled, created_at, updated_at) VALUES ('w', 'b', 'Old', 'https://hooks.example.com/old', 'generic', '[\"card.created\"]', 'encrypted', 1, ?, ?)",
        [at, at],
      )
      expect(migrate(db)).toBe(30)
      expect(db.get('SELECT id, name, secret_enc, signature_format, mentioned_user_id FROM board_webhooks WHERE id = ?', ['w'])).toMatchObject({
        id: 'w',
        name: 'Old',
        secret_enc: 'encrypted',
        signature_format: 'woodstack',
        mentioned_user_id: null,
      })
      db.run(
        "INSERT INTO board_webhooks (id, board_id, name, url, events_json, secret_enc, created_at, updated_at) VALUES ('w2', 'b', 'New', 'https://hooks.example.com/new', '[]', 'encrypted', ?, ?)",
        [at, at],
      )
      expect(db.get<{ signature_format: string }>("SELECT signature_format FROM board_webhooks WHERE id = 'w2'")?.signature_format).toBe('woodstack')
    } finally {
      db.close()
    }
  })
})
