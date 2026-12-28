import { spawn } from 'node:child_process'
import { serve } from '@hono/node-server'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { makeApp, json, asUser, api } from './helpers'

let cleanup: (() => void) | null = null
afterEach(() => {
  cleanup?.()
  cleanup = null
})

type App = ReturnType<typeof makeApp>['app']

async function setup() {
  const t = makeApp()
  cleanup = t.cleanup
  const cookie = await asUser(t.app, t.password, 'Connector Owner', 'connector.owner')
  return { ...t, cookie }
}

async function createToken(app: App, cookie: string, body: Record<string, unknown>) {
  const res = await api(app, cookie, '/api/tokens', json(body))
  return res
}

function bearer(token: string, extra: Record<string, string> = {}) {
  return { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra }
}

let rpcId = 0
async function rpc(app: App, token: string | null, method: string, params?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (token) headers.authorization = 'Bearer ' + token
  const res = await app.request('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) })
  const text = await res.text()
  return { status: res.status, data: text ? JSON.parse(text) : null, headers: res.headers }
}

async function callTool(app: App, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await rpc(app, token, 'tools/call', { name, arguments: args })
  expect(res.status).toBe(200)
  const result = res.data.result
  const text = result.content[0].text as string
  let parsed: any = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = text
  }
  return { isError: !!result.isError, data: parsed, text }
}

async function boardWithLists(app: App, cookie: string) {
  const created = await api(app, cookie, '/api/boards', json({ title: 'Connector board', template: 'blank' }))
  expect(created.status).toBe(201)
  const boardId = created.data.id as string
  const a = await api(app, cookie, `/api/boards/${boardId}/lists`, json({ title: 'To do' }))
  const b = await api(app, cookie, `/api/boards/${boardId}/lists`, json({ title: 'Doing' }))
  return { boardId, listA: a.data.id as string, listB: b.data.id as string }
}

describe('scoped API tokens', () => {
  it('creates a token, stores only its hash and prefix, and returns the raw token once', async () => {
    const t = await setup()
    const res = await createToken(t.app, t.cookie, { name: 'Claude', scopes: ['read'] })
    expect(res.status).toBe(201)
    const raw = res.data.token as string
    expect(raw.startsWith('wp_live_')).toBe(true)
    expect(res.data.info.prefix).toBe(raw.slice(0, 12))
    expect(res.data.info.scopes).toEqual(['read'])

    const row = t.ctx.db.get<{ token_hash: string; token_prefix: string }>('SELECT token_hash, token_prefix FROM api_tokens')!
    expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(row.token_hash).not.toBe(raw)
    expect(JSON.stringify(t.ctx.db.all('SELECT * FROM api_tokens'))).not.toContain(raw)

    const list = await api(t.app, t.cookie, '/api/tokens')
    expect(list.status).toBe(200)
    expect(list.data.tokens).toHaveLength(1)
    expect(list.text).not.toContain(raw)
    expect(list.text).not.toContain(row.token_hash)
  })

  it('lets a read token read but not write, and a write token do both', async () => {
    const t = await setup()
    const read = (await createToken(t.app, t.cookie, { name: 'r', scopes: ['read'] })).data.token as string
    const write = (await createToken(t.app, t.cookie, { name: 'w', scopes: ['read', 'write'] })).data.token as string

    const boards = await t.app.request('/api/boards', { headers: bearer(read) })
    expect(boards.status).toBe(200)

    const denied = await t.app.request('/api/boards', { ...json({ title: 'Nope' }), headers: bearer(read) })
    expect(denied.status).toBe(403)
    expect(((await denied.json()) as { error: string }).error).toBe('insufficient_scope')

    const allowed = await t.app.request('/api/boards', { ...json({ title: 'From agent' }), headers: bearer(write) })
    expect(allowed.status).toBe(201)

    const used = t.ctx.db.get<{ last_used_at: string | null }>("SELECT last_used_at FROM api_tokens WHERE name = 'r'")!
    expect(used.last_used_at).toBeTruthy()
  })

  it('never lets an API token manage tokens or change passwords', async () => {
    const t = await setup()
    const write = (await createToken(t.app, t.cookie, { name: 'w', scopes: ['write'] })).data.token as string
    const list = await t.app.request('/api/tokens', { headers: bearer(write) })
    expect(list.status).toBe(403)
    const mint = await t.app.request('/api/tokens', { ...json({ name: 'child', scopes: ['write'] }), headers: bearer(write) })
    expect(mint.status).toBe(403)
    const pw = await t.app.request('/api/account/password', {
      ...json({ currentPassword: t.password, newPassword: 'another long password' }),
      headers: bearer(write),
    })
    expect(pw.status).toBe(403)
    expect(t.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM api_tokens')!.n).toBe(1)
  })

  it('rejects revoked, expired, and invalid tokens', async () => {
    const t = await setup()
    const created = await createToken(t.app, t.cookie, { name: 'temp', scopes: ['read'] })
    const raw = created.data.token as string
    const id = created.data.info.id as string
    expect((await t.app.request('/api/boards', { headers: bearer(raw) })).status).toBe(200)

    const revoked = await api(t.app, t.cookie, '/api/tokens/' + id, { method: 'DELETE' })
    expect(revoked.status).toBe(200)
    expect(revoked.data.token.revokedAt).toBeTruthy()
    expect((await t.app.request('/api/boards', { headers: bearer(raw) })).status).toBe(401)

    const expiring = await createToken(t.app, t.cookie, { name: 'short', scopes: ['read'], expiresInDays: 1 })
    const expRaw = expiring.data.token as string
    expect((await t.app.request('/api/boards', { headers: bearer(expRaw) })).status).toBe(200)
    t.ctx.db.run("UPDATE api_tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE name = 'short'")
    expect((await t.app.request('/api/boards', { headers: bearer(expRaw) })).status).toBe(401)

    expect((await t.app.request('/api/boards', { headers: bearer('wp_live_not_a_real_token_value') })).status).toBe(401)
    const bad = await createToken(t.app, t.cookie, { name: 'bad', scopes: ['admin'] })
    expect(bad.status).toBe(400)
  })

  it('keeps cookie sessions working unchanged', async () => {
    const t = await setup()
    expect((await api(t.app, t.cookie, '/api/boards')).status).toBe(200)
    expect((await api(t.app, t.cookie, '/api/boards', json({ title: 'Cookie board' }))).status).toBe(201)
  })
})

describe('MCP server over /mcp', () => {
  it('requires a token and answers CORS preflight', async () => {
    const t = await setup()
    const anon = await rpc(t.app, null, 'initialize', { protocolVersion: '2025-03-26' })
    expect(anon.status).toBe(401)
    expect(anon.headers.get('www-authenticate')).toContain('Bearer')
    const pre = await t.app.request('/mcp', { method: 'OPTIONS', headers: { origin: 'https://agent.example', 'access-control-request-method': 'POST' } })
    expect(pre.status).toBe(204)
    expect(pre.headers.get('access-control-allow-origin')).toBe('*')
    expect((await t.app.request('/mcp', { method: 'GET' })).status).toBe(405)
  })

  it('runs initialize, tools/list, resources, and read tools', async () => {
    const t = await setup()
    const { boardId } = await boardWithLists(t.app, t.cookie)
    const read = (await createToken(t.app, t.cookie, { scopes: ['read'] })).data.token as string

    const init = await rpc(t.app, read, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    expect(init.status).toBe(200)
    expect(init.data.result.protocolVersion).toBe('2025-03-26')
    expect(init.data.result.serverInfo.name).toBe('waypoint')
    expect(init.data.result.capabilities.tools).toBeTruthy()

    const note = await t.app.request('/mcp', {
      method: 'POST',
      headers: bearer(read),
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    expect(note.status).toBe(202)

    const tools = await rpc(t.app, read, 'tools/list')
    const names = tools.data.result.tools.map((x: { name: string }) => x.name)
    expect(names).toEqual(expect.arrayContaining(['list_boards', 'get_board', 'search_cards', 'get_card', 'list_dependencies', 'list_members']))
    expect(names).not.toContain('create_card')

    const boards = await callTool(t.app, read, 'list_boards')
    expect(boards.isError).toBe(false)
    expect(boards.data.boards.some((b: { id: string }) => b.id === boardId)).toBe(true)

    const board = await callTool(t.app, read, 'get_board', { boardId })
    expect(board.data.lists).toHaveLength(2)
    expect((await callTool(t.app, read, 'list_members')).data.members.length).toBeGreaterThan(0)

    const resources = await rpc(t.app, read, 'resources/list')
    const uris = resources.data.result.resources.map((r: { uri: string }) => r.uri)
    expect(uris).toContain('waypoint://boards')
    expect(uris).toContain('waypoint://board/' + boardId)
    const snap = await rpc(t.app, read, 'resources/read', { uri: 'waypoint://board/' + boardId })
    expect(JSON.parse(snap.data.result.contents[0].text).board.id).toBe(boardId)
    const all = await rpc(t.app, read, 'resources/read', { uri: 'waypoint://boards' })
    expect(JSON.parse(all.data.result.contents[0].text).boards.length).toBeGreaterThan(0)
    const templates = await rpc(t.app, read, 'resources/templates/list')
    expect(templates.data.result.resourceTemplates[0].uriTemplate).toBe('waypoint://board/{boardId}')

    const unknown = await rpc(t.app, read, 'no/such')
    expect(unknown.data.error.code).toBe(-32601)
  })

  it('runs write tools with a write token and blocks them for a read-only token', async () => {
    const t = await setup()
    const { boardId, listA, listB } = await boardWithLists(t.app, t.cookie)
    const read = (await createToken(t.app, t.cookie, { scopes: ['read'] })).data.token as string
    const write = (await createToken(t.app, t.cookie, { scopes: ['read', 'write'] })).data.token as string

    const writeTools = (await rpc(t.app, write, 'tools/list')).data.result.tools.map((x: { name: string }) => x.name)
    expect(writeTools).toEqual(
      expect.arrayContaining([
        'create_board',
        'create_list',
        'create_card',
        'update_card',
        'move_card',
        'archive_card',
        'add_comment',
        'add_checklist_item',
        'toggle_checklist_item',
        'add_dependency',
        'remove_dependency',
      ]),
    )

    const blocked = await callTool(t.app, read, 'create_card', { listId: listA, title: 'Blocked' })
    expect(blocked.isError).toBe(true)
    expect(blocked.text).toMatch(/read-only/)

    const first = await callTool(t.app, write, 'create_card', {
      listId: listA,
      title: 'Design hull',
      description: 'Sketch it',
      startDate: '2026-01-05',
      dueDate: '2026-01-09',
      progress: 20,
    })
    expect(first.isError).toBe(false)
    expect(first.data.title).toBe('Design hull')
    expect(first.data.percentComplete).toBe(20)
    const second = await callTool(t.app, write, 'create_card', { listId: listA, title: 'Build hull', isMilestone: true })
    expect(second.data.isMilestone).toBe(true)

    const updated = await callTool(t.app, write, 'update_card', { cardId: first.data.id, title: 'Design the hull', progress: 50 })
    expect(updated.data.title).toBe('Design the hull')
    expect(updated.data.percentComplete).toBe(50)

    const moved = await callTool(t.app, write, 'move_card', { cardId: first.data.id, targetListId: listB })
    expect(moved.isError).toBe(false)
    expect(moved.data.listId).toBe(listB)

    const dep = await callTool(t.app, write, 'add_dependency', {
      predecessorCardId: first.data.id,
      successorCardId: second.data.id,
      depType: 'SS',
    })
    expect(dep.isError).toBe(false)
    const deps = await callTool(t.app, read, 'list_dependencies', { boardId })
    expect(deps.data.dependencies).toHaveLength(1)
    expect(deps.data.dependencies[0].depType).toBe('SS')

    const comment = await callTool(t.app, write, 'add_comment', { cardId: first.data.id, body: 'Looks good' })
    expect(comment.isError).toBe(false)

    const item = await callTool(t.app, write, 'add_checklist_item', { cardId: first.data.id, text: 'Review' })
    expect(item.isError).toBe(false)
    const toggled = await callTool(t.app, write, 'toggle_checklist_item', { itemId: item.data.id })
    expect(toggled.data.checked).toBe(true)

    const card = await callTool(t.app, read, 'get_card', { cardId: first.data.id })
    expect(card.data.comments.some((c: { body: string }) => c.body === 'Looks good')).toBe(true)
    expect(card.data.dependencies).toHaveLength(1)

    const search = await callTool(t.app, read, 'search_cards', { query: 'hull', boardId })
    expect(search.data.results.length).toBeGreaterThan(0)

    const removed = await callTool(t.app, write, 'remove_dependency', { dependencyId: deps.data.dependencies[0].id })
    expect(removed.isError).toBe(false)
    expect((await callTool(t.app, read, 'list_dependencies', { boardId })).data.dependencies).toHaveLength(0)

    const archived = await callTool(t.app, write, 'archive_card', { cardId: second.data.id })
    expect(archived.data.archivedAt).toBeTruthy()

    const nb = await callTool(t.app, write, 'create_board', { title: 'Agent board', template: 'blank' })
    expect(nb.isError).toBe(false)
    const nl = await callTool(t.app, write, 'create_list', { boardId: nb.data.id, title: 'Inbox' })
    expect(nl.data.title).toBe('Inbox')
  })
})

describe('discovery and OpenAPI', () => {
  it('serves a valid OpenAPI 3.1 spec with bearerAuth and a dynamic server URL', async () => {
    const t = await setup()
    const res = await t.app.request('http://boards.example.test/api/openapi.json')
    expect(res.status).toBe(200)
    const spec = (await res.json()) as any
    expect(spec.openapi).toBe('3.1.0')
    expect(spec.servers[0].url).toBe('http://boards.example.test')
    expect(spec.components.securitySchemes.bearerAuth.scheme).toBe('bearer')
    for (const p of [
      '/api/boards',
      '/api/boards/{boardId}',
      '/api/boards/{boardId}/lists',
      '/api/lists/{listId}/cards',
      '/api/cards/{cardId}',
      '/api/cards/{cardId}/move',
      '/api/cards/{cardId}/comments',
      '/api/checklists/{checklistId}/items',
      '/api/boards/{boardId}/dependencies',
      '/api/search',
      '/api/members',
    ]) {
      expect(spec.paths[p]).toBeTruthy()
    }
    const ids = Object.values(spec.paths).flatMap((ops: any) => Object.values(ops).map((o: any) => o.operationId))
    expect(new Set(ids).size).toBe(ids.length)

    const pub = makeApp({ WAYPOINT_PUBLIC_URL: 'https://waypoint.example.com/' })
    try {
      const r2 = await pub.app.request('http://internal:3000/api/openapi.json')
      expect(((await r2.json()) as any).servers[0].url).toBe('https://waypoint.example.com')
    } finally {
      pub.cleanup()
    }
  })

  it('serves MCP discovery metadata', async () => {
    const t = await setup()
    const res = await t.app.request('http://boards.example.test/.well-known/mcp.json')
    expect(res.status).toBe(200)
    const meta = (await res.json()) as any
    expect(meta.name).toBe('waypoint')
    expect(meta.endpoint).toBe('http://boards.example.test/mcp')
    expect(meta.authentication.type).toBe('bearer')
    expect(meta.openapi).toBe('http://boards.example.test/api/openapi.json')
    expect(meta.tools.length).toBe(40)
  })
})

describe('stdio MCP bridge', () => {
  it('prints help', async () => {
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['bin/waypoint-mcp.mjs', '--help'])
      let text = ''
      child.stdout.on('data', (d) => (text += d))
      child.on('error', reject)
      child.on('exit', (code) => (code === 0 ? resolve(text) : reject(new Error('exit ' + code))))
    })
    expect(out).toContain('WAYPOINT_API_TOKEN')
  })

  it('forwards MCP messages to a live server', async () => {
    const t = await setup()
    const { boardId } = await boardWithLists(t.app, t.cookie)
    const token = (await createToken(t.app, t.cookie, { scopes: ['read'] })).data.token as string
    const server = serve({ fetch: t.app.fetch, port: 0 })
    try {
      await new Promise((r) => (server.listening ? r(null) : server.once('listening', r)))
      const port = (server.address() as AddressInfo).port
      const lines = await new Promise<any[]>((resolve, reject) => {
        const child = spawn(process.execPath, ['bin/waypoint-mcp.mjs'], {
          env: { ...process.env, WAYPOINT_URL: `http://127.0.0.1:${port}`, WAYPOINT_API_TOKEN: token },
        })
        let buf = ''
        child.stdout.on('data', (d) => (buf += d))
        child.on('error', reject)
        child.on('exit', () =>
          resolve(
            buf
              .split('\n')
              .filter(Boolean)
              .map((l) => JSON.parse(l)),
          ),
        )
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n')
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_board', arguments: { boardId } } }) + '\n')
        child.stdin.end()
      })
      expect(lines).toHaveLength(2)
      expect(lines[0].result.serverInfo.name).toBe('waypoint')
      expect(JSON.parse(lines[1].result.content[0].text).board.id).toBe(boardId)
    } finally {
      server.close()
    }
  })
})
