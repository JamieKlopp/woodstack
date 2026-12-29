import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import { migrate } from '../src/server/db/schema'
import { decryptSecret } from '../src/server/services/aiProviders'
import { createBoardWebhook, setWebhookTransportForTests } from '../src/server/services/webhooks'
import type { MemberRow } from '../src/server/services/rows'

let t: TestApp
let admin: string
let adminId: string
let viewer: string
let viewerId: string
let boardId: string
let listId: string
let agentToken: string
let trustedToken: string
let deliveries: Array<{ headers: Record<string, string>; body: string }>
let events: unknown[]
let logs: unknown[][]

beforeEach(async () => {
  t = makeApp()
  deliveries = []
  events = []
  logs = []
  setWebhookTransportForTests({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (_url, init) => {
      deliveries.push({ headers: init?.headers as Record<string, string>, body: init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init?.body ?? '') })
      return { status: 204, ok: true }
    },
  })
  admin = await asUser(t.app, t.password, 'Avery Chen', 'avery')
  adminId = (await api(t.app, admin, '/api/session')).data.me.id
  boardId = (await api(t.app, admin, '/api/boards', json({ title: 'Private secrets', visibility: 'private' }))).data.id
  listId = (await api(t.app, admin, '/api/boards/' + boardId)).data.lists[0].id
  viewer = await asUser(t.app, t.password, 'Vera Viewer', 'vera')
  viewerId = (await api(t.app, viewer, '/api/session')).data.me.id
  expect((await api(t.app, admin, '/api/boards/' + boardId + '/members', json({ memberId: viewerId, role: 'viewer' }))).status).toBe(200)
  agentToken = await agent('all_writes')
  trustedToken = await agent('trusted')
  t.ctx.bus.subscribe((e) => events.push(e))
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args) })
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  setWebhookTransportForTests(null)
  t.cleanup()
})

async function agent(mode: string) {
  const ag = await api(t.app, admin, '/api/admin/agents', json({
    name: 'Secret Bot ' + mode,
    role: 'admin',
    agentMeta: { ownerMemberId: adminId, approvalPolicy: { mode } },
    mintToken: true,
    tokenScopes: ['read', 'write'],
  }))
  expect(ag.status).toBe(201)
  return ag.data.token as string
}

const SECRET = 'custom signing secret with internal spaces 0123'
const base = () => '/api/boards/' + boardId + '/webhooks'

function body(extra: Record<string, unknown> = {}) {
  return {
    name: 'Hook',
    url: 'https://hooks.example.com/receive',
    preset: 'generic',
    events: ['card.created', 'mention.created'],
    signatureFormat: 'stripe',
    ...extra,
  }
}

async function bearer(token: string, path: string, data: unknown, method = 'POST') {
  const res = await t.app.request('http://localhost' + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(data),
  })
  const text = await res.text()
  let parsed: any = null
  try { parsed = JSON.parse(text) } catch { parsed = text }
  return { status: res.status, data: parsed, text }
}

async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await t.app.request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const data: any = await res.json()
  const text = String(data.result?.content?.[0]?.text ?? JSON.stringify(data.error ?? data))
  let parsed: any = text
  try { parsed = JSON.parse(text) } catch { /* plain text */ }
  return { parsed, text: JSON.stringify(data), isError: data.result?.isError === true || !!data.error }
}

async function propose(extra: Record<string, unknown> = { secret: SECRET }): Promise<string> {
  const r = await bearer(agentToken, base(), body(extra))
  expect(r.status, r.text).toBe(202)
  expect(JSON.stringify(r.data)).not.toContain(SECRET)
  return r.data.proposal_id as string
}

function decide(id: string, action: 'approve' | 'reject' | 'undo') {
  return api(t.app, admin, '/api/proposals/' + id + '/' + action, json({}))
}

const count = (table: string) => t.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ' + table)!.n

function dumpDb(): string {
  const tables = t.ctx.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
  return tables.map(({ name }) => JSON.stringify(t.ctx.db.all('SELECT * FROM "' + name + '"'))).join('\n')
}

function settlement() {
  return new Promise((r) => setTimeout(r, 30))
}

async function assertHidden(secret: string, proposalId: string) {
  expect(dumpDb()).not.toContain(secret)
  const encrypted = t.ctx.db.all<{ secret_enc: string }>('SELECT secret_enc FROM agent_proposal_secrets').map((r) => r.secret_enc)
  const check = (text: string) => {
    expect(text).not.toContain(secret)
    for (const enc of encrypted) expect(text).not.toContain(enc)
    expect(text).not.toContain('secret_enc')
  }

  const paths = [
    '/api/proposals',
    '/api/proposals?status=all',
    '/api/boards/' + boardId + '/proposals',
    '/api/proposals/' + proposalId,
    '/api/control-tower',
    '/api/audit-log',
    '/api/audit-log?boardId=' + boardId,
    '/api/boards/' + boardId,
    '/api/boards/' + boardId + '/activity',
    '/api/boards/' + boardId + '/rules',
    '/api/notifications',
  ]
  for (const path of paths) {
    const r = await api(t.app, viewer, path)
    expect(r.status, path + ': ' + r.text).toBe(200)
    check(r.text)
  }
  const listed = await api(t.app, viewer, '/api/proposals?status=all')
  expect(listed.data.proposals.some((p: any) => p.id === proposalId)).toBe(true)
  expect((await api(t.app, viewer, base())).status).toBe(403)
  check((await api(t.app, admin, base())).text)
  check((await api(t.app, admin, '/api/admin/audit')).text)

  for (const token of [agentToken]) {
    check((await mcp(token, 'list_proposals', { boardId, status: 'all' })).text)
    check((await mcp(token, 'get_proposal', { proposalId })).text)
  }
  const vt = await api(t.app, viewer, '/api/tokens', json({ name: 'viewer', scopes: ['read'] }))
  expect(vt.status, vt.text).toBe(201)
  const mcpGet = await mcp(vt.data.token, 'get_proposal', { proposalId })
  expect(mcpGet.isError, mcpGet.text).toBe(false)
  check(mcpGet.text)
  check((await mcp(vt.data.token, 'list_proposals', { boardId, status: 'all' })).text)
  check(JSON.stringify(events))
  check(JSON.stringify(deliveries))
  check(JSON.stringify(logs.map((l) => l.map(String))))
}

async function expectSignature(hookId: string, secret: string) {
  const before = deliveries.length
  const r = await api(t.app, admin, base() + '/' + hookId + '/test', json({}))
  expect(r.status, r.text).toBe(200)
  expect(deliveries.length).toBe(before + 1)
  const d = deliveries[deliveries.length - 1]
  const stored = t.ctx.db.get<{ secret_enc: string }>('SELECT secret_enc FROM board_webhooks WHERE id = ?', [hookId])!
  expect(decryptSecret(stored.secret_enc)).toBe(secret)
  const expected = 'sha256=' + createHmac('sha256', secret).update(d.headers['x-woodstack-timestamp'] + '.' + d.body).digest('hex')
  expect(d.headers['x-woodstack-signature']).toBe(expected)
  if (d.headers['x-woodstack-stripe-signature']) {
    const [ts, sig] = d.headers['x-woodstack-stripe-signature'].split(',')
    const stripe = createHmac('sha256', secret).update(ts.slice(2) + '.' + d.body).digest('hex')
    expect(sig).toBe('v1=' + stripe)
  }
}

describe('webhook secrets in approval proposals', () => {
  it('hides a custom secret from viewers and signs with the same secret after approval', async () => {
    const controller = new AbortController()
    const sse = await t.app.request('http://localhost/api/events', { headers: { cookie: viewer }, signal: controller.signal })
    const reader = sse.body!.getReader()
    let sseText = ''
    const reading = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          sseText += new TextDecoder().decode(value)
        }
      } catch { /* aborted */ }
    })()

    try {
      const id = await propose()
      const held = t.ctx.db.get<{ secret_enc: string }>('SELECT secret_enc FROM agent_proposal_secrets WHERE proposal_id = ?', [id])!
      expect(held.secret_enc).toMatch(/^v1\./)
      expect(decryptSecret(held.secret_enc)).toBe(SECRET)
      const pending = await api(t.app, viewer, '/api/proposals/' + id)
      expect(pending.data.proposal.payload.customSecret).toBe(true)
      expect(pending.data.proposal.payload.input.secret).toBeUndefined()
      expect(count('board_webhooks')).toBe(0)
      await assertHidden(SECRET, id)

      const approved = await decide(id, 'approve')
      expect(approved.status, approved.text).toBe(200)
      expect(approved.text).not.toContain(SECRET)
      expect(count('agent_proposal_secrets')).toBe(0)
      const hook = (await api(t.app, admin, base())).data.webhooks[0]
      await expectSignature(hook.id, SECRET)

      await api(t.app, admin, '/api/lists/' + listId + '/cards', json({ title: 'Delivered card' }))
      await settlement()
      expect(deliveries.length).toBeGreaterThan(1)
      await assertHidden(SECRET, id)
      expect((await decide(id, 'approve')).status).toBe(409)

      const undone = await decide(id, 'undo')
      expect(undone.status, undone.text).toBe(200)
      expect(undone.text).not.toContain(SECRET)
      await assertHidden(SECRET, id)
      await settlement()
      expect(sseText).toContain('proposals')
      expect(sseText).not.toContain(SECRET)
    } finally {
      controller.abort()
      await reader.cancel().catch(() => {})
      await reading
    }
  })

  it('discards encrypted secrets on rejection and board deletion, and generates a secret only when omitted', async () => {
    const rejected = await propose()
    expect((await decide(rejected, 'reject')).status).toBe(200)
    expect(count('agent_proposal_secrets')).toBe(0)
    expect(count('board_webhooks')).toBe(0)
    await assertHidden(SECRET, rejected)

    const omitted = await propose({})
    expect((await decide(omitted, 'approve')).status).toBe(200)
    const hook = (await api(t.app, admin, base())).data.webhooks[0]
    const stored = t.ctx.db.get<{ secret_enc: string }>('SELECT secret_enc FROM board_webhooks WHERE id = ?', [hook.id])!
    expect(decryptSecret(stored.secret_enc)).toMatch(/^whsec_[0-9a-f]{48}$/)

    await propose()
    expect(count('agent_proposal_secrets')).toBe(1)
    t.ctx.db.run('DELETE FROM boards WHERE id = ?', [boardId])
    expect(count('agent_proposal_secrets')).toBe(0)
  })

  it('fails approval without creating a webhook when the held secret is missing or unreadable', async () => {
    const missing = await propose()
    t.ctx.db.run('DELETE FROM agent_proposal_secrets WHERE proposal_id = ?', [missing])
    const r1 = await decide(missing, 'approve')
    expect(r1.status).toBe(409)
    expect(r1.text).toContain('submit a new webhook request')

    const corrupt = await propose()
    t.ctx.db.run("UPDATE agent_proposal_secrets SET secret_enc = 'invalid' WHERE proposal_id = ?", [corrupt])
    const r2 = await decide(corrupt, 'approve')
    expect(r2.status).toBe(409)
    expect(count('board_webhooks')).toBe(0)
    expect(count('agent_proposal_secrets')).toBe(1)
  })

  it('keeps the encrypted secret when approval fails so the proposal can be approved later', async () => {
    const id = await propose({ secret: SECRET, events: [] })
    // Empty event lists are rejected at approval; restore a valid list to retry.
    const row = t.ctx.db.get<{ payload_json: string }>('SELECT payload_json FROM agent_proposals WHERE id = ?', [id])!
    const failed = await decide(id, 'approve')
    expect(failed.status).toBe(400)
    expect(count('agent_proposal_secrets')).toBe(1)
    const payload = JSON.parse(row.payload_json)
    payload.input.events = ['card.created']
    t.ctx.db.run('UPDATE agent_proposals SET payload_json = ? WHERE id = ?', [JSON.stringify(payload), id])
    expect((await decide(id, 'approve')).status).toBe(200)
    expect(count('agent_proposal_secrets')).toBe(0)
    await expectSignature((await api(t.app, admin, base())).data.webhooks[0].id, SECRET)
  })

  it('migrates legacy pending and resolved proposals and removes other stored copies', async () => {
    const pending = await propose()
    const invalid: string[] = []
    const invalidValues = ['short', 'x'.repeat(201), 123456789, '   padded legacy secret   ']
    for (let i = 0; i < invalidValues.length; i++) invalid.push(await propose())

    const rejected = await propose()
    const approved = await propose()
    const undone = await propose()
    expect((await decide(rejected, 'reject')).status).toBe(200)
    expect((await decide(approved, 'approve')).status).toBe(200)
    expect((await decide(undone, 'approve')).status).toBe(200)
    expect((await decide(undone, 'undo')).status).toBe(200)

    const rule = await bearer(agentToken, '/api/boards/' + boardId + '/rules', {
      name: 'Legacy rule',
      triggerType: 'card_created',
      actionType: 'notify_webhook',
      action: { webhookUrl: 'https://hooks.example.com/rule' },
    })
    expect(rule.status, rule.text).toBe(202)

    const existing = t.ctx.db.get<any>('SELECT * FROM board_webhooks LIMIT 1')
    // Recreate the schema 30 state.
    t.ctx.db.exec('DROP TRIGGER agent_proposal_secrets_consume; DROP TABLE agent_proposal_secrets; UPDATE schema_version SET version = 30;')
    const legacy = (id: string, secret: unknown) => {
      const row = t.ctx.db.get<any>('SELECT payload_json, before_json FROM agent_proposals WHERE id = ?', [id])
      const payload = JSON.parse(row.payload_json)
      delete payload.customSecret
      payload.input.secret = secret
      const before = row.before_json ? JSON.parse(row.before_json) : {}
      before._leaked = { secret }
      t.ctx.db.run('UPDATE agent_proposals SET payload_json = ?, before_json = ?, after_json = ? WHERE id = ?', [
        JSON.stringify(payload), JSON.stringify(before), JSON.stringify({ ...JSON.parse(t.ctx.db.get<any>('SELECT after_json FROM agent_proposals WHERE id = ?', [id]).after_json ?? '{}'), secret }), id,
      ])
    }
    for (const id of [pending, rejected, approved, undone]) legacy(id, SECRET)
    invalid.forEach((id, i) => legacy(id, invalidValues[i]))

    const at = new Date().toISOString()
    t.ctx.db.run("INSERT INTO audit_log (workspace_id, actor_name, board_id, proposal_id, action_type, summary, before_json, after_json, created_at) VALUES (?, 'Agent', ?, ?, 'proposal.created', 'Legacy', ?, ?, ?)",
      [t.ctx.workspaceId, boardId, rule.data.proposal_id, JSON.stringify({ action: { apiKey: SECRET } }), JSON.stringify({ action: { token: SECRET } }), at])
    const rp = JSON.parse(t.ctx.db.get<any>('SELECT payload_json FROM agent_proposals WHERE id = ?', [rule.data.proposal_id]).payload_json)
    rp.input.action.password = SECRET
    t.ctx.db.run('UPDATE agent_proposals SET payload_json = ? WHERE id = ?', [JSON.stringify(rp), rule.data.proposal_id])
    t.ctx.db.run("INSERT INTO board_rules (id, board_id, name, prompt_text, enabled, trigger_type, condition_json, action_type, action_json, created_at, updated_at) VALUES ('rl_legacy', ?, 'Legacy', '', 1, 'card_created', '{}', 'notify_webhook', ?, ?, ?)",
      [boardId, JSON.stringify({ webhookUrl: 'https://hooks.example.com/rule', secret: SECRET }), at, at])
    t.ctx.db.run("INSERT INTO saved_views (id, board_id, name, view_type, filter_json, created_at) VALUES ('sv_legacy', ?, 'Legacy', 'board', ?, ?)",
      [boardId, JSON.stringify({ q: 'keep', token: SECRET }), at])
    t.ctx.db.run("INSERT INTO admin_audit_log (workspace_id, actor_name, action, target_id, target_name, summary, details, created_at) VALUES (?, 'Admin', 'webhook.create', 'w', 'Hook', 'Legacy', ?, ?)",
      [t.ctx.workspaceId, JSON.stringify({ secret: SECRET }), at])

    // Defense in depth: even before migration, reads redact legacy plaintext.
    const beforeUpgrade = await api(t.app, viewer, '/api/proposals/' + pending)
    expect(beforeUpgrade.text).not.toContain(SECRET)

    expect(migrate(t.ctx.db)).toBe(31)
    expect(dumpDb()).not.toContain(SECRET)
    expect(dumpDb()).not.toContain('x'.repeat(201))
    expect(t.ctx.db.all<any>('SELECT proposal_id FROM agent_proposal_secrets').map((r) => r.proposal_id)).toEqual([pending])
    expect(decryptSecret(t.ctx.db.get<any>('SELECT secret_enc FROM agent_proposal_secrets WHERE proposal_id = ?', [pending]).secret_enc)).toBe(SECRET)
    expect(t.ctx.db.get<any>('SELECT secret_enc FROM board_webhooks WHERE id = ?', [existing.id]).secret_enc).toBe(existing.secret_enc)
    expect(JSON.parse(t.ctx.db.get<any>("SELECT filter_json FROM saved_views WHERE id = 'sv_legacy'").filter_json)).toEqual({ q: 'keep' })
    expect(migrate(t.ctx.db)).toBe(31)
    await assertHidden(SECRET, pending)

    for (const id of invalid) {
      const r = await decide(id, 'approve')
      expect(r.status, r.text).toBe(409)
    }
    expect(count('board_webhooks')).toBe(1)
    expect((await decide(pending, 'approve')).status).toBe(200)
    const hooks = (await api(t.app, admin, base())).data.webhooks
    expect(hooks.length).toBe(2)
    for (const h of hooks) await expectSignature(h.id, SECRET)
    expect((await decide(rule.data.proposal_id, 'approve')).status).toBe(200)
    expect(count('agent_proposal_secrets')).toBe(0)
    expect(t.ctx.db.all('PRAGMA foreign_key_check')).toEqual([])
  })

  it('rejects unsupported credential fields in other gated integration actions', async () => {
    const proposalsBefore = count('agent_proposals')
    const ruleBody = {
      name: 'Rule',
      triggerType: 'card_created',
      actionType: 'notify_webhook',
      action: { webhookUrl: 'https://hooks.example.com/rule', secret: SECRET },
    }
    for (const token of [agentToken, trustedToken]) {
      const r = await bearer(token, '/api/boards/' + boardId + '/rules', ruleBody)
      expect(r.status, r.text).toBe(400)
      expect(r.text).not.toContain(SECRET)
    }
    const ok = await api(t.app, admin, '/api/boards/' + boardId + '/rules', json({ ...ruleBody, action: { webhookUrl: 'https://hooks.example.com/rule' } }))
    expect(ok.status, ok.text).toBe(201)
    const update = await bearer(agentToken, '/api/rules/' + ok.data.rule.id, { action: { webhookUrl: 'https://hooks.example.com/rule', nested: { password: SECRET } } }, 'PATCH')
    expect(update.status, update.text).toBe(400)

    const view = await bearer(agentToken, '/api/boards/' + boardId + '/saved-views', { name: 'View', viewType: 'board', filter: { apiKey: SECRET } })
    expect(view.status, view.text).toBe(400)

    const hook = await api(t.app, admin, base(), json(body({ secret: SECRET })))
    const patch = await bearer(agentToken, base() + '/' + hook.data.webhook.id, { secret: 'another custom secret' }, 'PATCH')
    expect(patch.status, patch.text).toBe(400)
    expect(count('agent_proposals')).toBe(proposalsBefore)

    // Internal service calls cannot smuggle extra credential aliases into a proposal.
    const agentMember = t.ctx.db.get<MemberRow>("SELECT * FROM members WHERE display_name = 'Secret Bot all_writes'")!
    expect(() => createBoardWebhook(t.ctx, { member: agentMember } as any, boardId, {
      ...(body({ secret: SECRET }) as any),
      apiKey: 'extra-alias-credential',
    })).toThrow()
    expect(dumpDb()).not.toContain('extra-alias-credential')
    expect(dumpDb()).not.toContain(SECRET)
  })
})

describe('webhook secret validation', () => {
  it('rejects invalid supplied secrets over REST and MCP for direct and gated requests', async () => {
    const invalid: Array<[unknown, string]> = [
      ['', 'empty'],
      ['   ', 'whitespace'],
      ['short', 'at least 8'],
      ['x'.repeat(201), 'at most 200'],
      [' leading-secret', 'start or end'],
      ['trailing-secret\n', 'start or end'],
      [null, 'must be text'],
      [12345678, 'must be text'],
      [false, 'must be text'],
      [['abcdefgh'], 'must be text'],
      [{ value: 'abcdefgh' }, 'must be text'],
    ]
    for (const [secret, message] of invalid) {
      for (const r of [
        await api(t.app, admin, base(), json(body({ secret }))),
        await bearer(agentToken, base(), body({ secret })),
        await bearer(trustedToken, base(), body({ secret })),
      ]) {
        expect(r.status, JSON.stringify(secret) + ': ' + r.text).toBe(400)
        expect(r.text).toContain(message)
        if (typeof secret === 'string' && secret.trim().length >= 3) expect(r.text).not.toContain(secret.trim())
      }
      for (const token of [agentToken, trustedToken]) {
        const r = await mcp(token, 'create_webhook', { boardId, ...body({ secret }) })
        expect(r.isError, JSON.stringify(secret) + ': ' + r.text).toBe(true)
        expect(r.text).toContain(message)
      }
    }
    expect(count('board_webhooks')).toBe(0)
    expect(count('agent_proposals')).toBe(0)
    expect(count('agent_proposal_secrets')).toBe(0)
  })

  it('accepts boundary lengths exactly and preserves MCP custom secrets', async () => {
    for (const secret of ['12345678', 'y'.repeat(200), 'internal spaces are kept']) {
      const r = await api(t.app, admin, base(), json(body({ secret })))
      expect(r.status, r.text).toBe(201)
      expect(r.data.secret).toBe(secret)
      await expectSignature(r.data.webhook.id, secret)
    }
    const generated = await api(t.app, admin, base(), json(body()))
    expect(generated.status).toBe(201)
    expect(generated.data.secret).toMatch(/^whsec_[0-9a-f]{48}$/)

    const direct = await mcp(trustedToken, 'create_webhook', { boardId, ...body({ secret: SECRET }) })
    expect(direct.isError, direct.text).toBe(false)
    expect(direct.parsed.secret).toBe(SECRET)
    await expectSignature(direct.parsed.webhook.id, SECRET)

    const gated = await mcp(agentToken, 'create_webhook', { boardId, ...body({ name: 'MCP gated', secret: SECRET }) })
    expect(gated.parsed.pending_approval).toBe(true)
    expect(gated.text).not.toContain(SECRET)
    expect((await decide(gated.parsed.proposal_id, 'approve')).status).toBe(200)
    const hook = (await api(t.app, admin, base())).data.webhooks.find((h: any) => h.name === 'MCP gated')
    await expectSignature(hook.id, SECRET)
  })
})

describe('webhook mention filter members', () => {
  async function user(name: string) {
    const cookie = await asUser(t.app, t.password, name, name.toLowerCase())
    const id = (await api(t.app, cookie, '/api/session')).data.me.id as string
    return { cookie, id }
  }

  it('lists only active members with access to the board and matches server validation', async () => {
    const outsider = await user('Outsider')
    const deactivated = await user('Deactivated')
    const suspended = await user('Suspended')
    for (const u of [deactivated, suspended]) {
      expect((await api(t.app, admin, '/api/boards/' + boardId + '/members', json({ memberId: u.id, role: 'member' }))).status).toBe(200)
    }
    t.ctx.db.run('UPDATE members SET deactivated_at = ? WHERE id = ?', [new Date().toISOString(), deactivated.id])
    t.ctx.db.run("UPDATE members SET status = 'suspended' WHERE id = ?", [suspended.id])

    const boardAdmin = await user('Boardadmin')
    expect((await api(t.app, admin, '/api/boards/' + boardId + '/members', json({ memberId: boardAdmin.id, role: 'admin' }))).status).toBe(200)

    const r = await api(t.app, admin, base() + '/mention-members')
    expect(r.status, r.text).toBe(200)
    const ids = r.data.members.map((m: any) => m.id) as string[]
    const agents = t.ctx.db.all<{ id: string }>("SELECT id FROM members WHERE member_type = 'agent'").map((m) => m.id)
    expect(new Set(ids)).toEqual(new Set([adminId, viewerId, boardAdmin.id, ...agents]))
    expect(r.data.members[0]).toEqual({ id: expect.any(String), displayName: expect.any(String) })

    const all = t.ctx.db.all<{ id: string }>('SELECT id FROM members WHERE workspace_id = ?', [t.ctx.workspaceId])
    for (const m of all) {
      const created = await api(t.app, admin, base(), json(body({ mentionedUserId: m.id })))
      expect(created.status, m.id + ': ' + created.text).toBe(ids.includes(m.id) ? 201 : 400)
    }

    expect((await api(t.app, boardAdmin.cookie, base() + '/mention-members')).data.members.map((m: any) => m.id)).toEqual(ids)
    expect((await api(t.app, viewer, base() + '/mention-members')).status).toBe(403)
    expect((await api(t.app, outsider.cookie, base() + '/mention-members')).status).toBe(404)

    await api(t.app, admin, '/api/boards/' + boardId + '/members/' + viewerId, { method: 'DELETE' })
    expect((await api(t.app, admin, base() + '/mention-members')).data.members.map((m: any) => m.id)).not.toContain(viewerId)

    const open = (await api(t.app, admin, '/api/boards', json({ title: 'Open board', visibility: 'workspace' }))).data.id
    const openIds = (await api(t.app, admin, '/api/boards/' + open + '/webhooks/mention-members')).data.members.map((m: any) => m.id)
    expect(openIds).toContain(outsider.id)
    expect(openIds).not.toContain(deactivated.id)
    expect(openIds).not.toContain(suspended.id)
  })

  it('loads the webhook dialog member list from the board-specific endpoint', () => {
    const source = readFileSync(new URL('../src/client/webhooksModal.tsx', import.meta.url), 'utf8')
    expect(source).toContain("'/webhooks/mention-members'")
    expect(source).not.toContain("'api/members'")
  })
})
