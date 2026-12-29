import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import { setWebhookTransportForTests } from '../src/server/services/webhooks'
import { resolveCommentMentions } from '../src/server/services/comments'

let current: TestApp | null = null

afterEach(() => {
  setWebhookTransportForTests(null)
  current?.cleanup()
  current = null
})

function send(method: string, body?: unknown, extraHeaders: Record<string, string> = {}): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  }
}

function bearer(token: string, method = 'GET', body?: unknown): RequestInit {
  return send(method, body, { authorization: 'Bearer ' + token })
}

async function mcpCall(t: TestApp, token: string, name: string, args: Record<string, unknown> = {}, id = 1) {
  const res = await t.app.request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, 'mcp-protocol-version': '2026-07-28' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  })
  const data = await res.json()
  const result = data.result ?? {}
  let parsed: any = null
  try {
    parsed = JSON.parse(result.content?.[0]?.text ?? 'null')
  } catch {
    parsed = result.content?.[0]?.text ?? null
  }
  return { status: res.status, result, parsed, isError: result.isError === true }
}

async function setup() {
  const t = (current = makeApp())
  const admin = await asUser(t.app, t.password, 'Avery Chen', 'avery')
  const adminId = (await api(t.app, admin, '/api/session')).data.me.id as string
  const ag = await api(
    t.app,
    admin,
    '/api/admin/agents',
    send('POST', {
      name: 'Build Bot',
      role: 'member',
      agentMeta: { ownerMemberId: adminId, approvalPolicy: { mode: 'inherit' } },
      mintToken: true,
      tokenScopes: ['read', 'write'],
    }),
  )
  expect(ag.status).toBe(201)
  const agentId = ag.data.agent.member.id as string
  const agentToken = ag.data.token as string
  const mkBoard = async (title: string) => {
    const b = await api(t.app, admin, '/api/boards', send('POST', { title, visibility: 'workspace' }))
    expect(b.status).toBe(201)
    const boardId = b.data.id as string
    const snap = (await api(t.app, admin, '/api/boards/' + boardId)).data
    return { boardId, lists: snap.lists as Array<{ id: string; title: string }> }
  }
  const a = await mkBoard('Board Alpha')
  const b = await mkBoard('Board Beta')
  const mkCard = async (listId: string, title: string) => {
    const r = await api(t.app, admin, '/api/lists/' + listId + '/cards', send('POST', { title }))
    return (r.data.cards?.[0]?.id ?? r.data.id) as string
  }
  const cardA1 = await mkCard(a.lists[0].id, 'Alpha one')
  const cardA2 = await mkCard(a.lists[0].id, 'Alpha two')
  const cardB1 = await mkCard(b.lists[0].id, 'Beta one')
  return { t, admin, adminId, agentId, agentToken, a, b, cardA1, cardA2, cardB1, mkCard }
}

async function snapshot(t: TestApp, cookie: string, boardId: string) {
  return (await api(t.app, cookie, '/api/boards/' + boardId)).data
}

async function approve(t: TestApp, cookie: string, proposalId: string) {
  const r = await api(t.app, cookie, '/api/proposals/' + proposalId + '/approve', send('POST', {}))
  expect(r.status).toBe(200)
  return r
}

async function undo(t: TestApp, cookie: string, proposalId: string) {
  const r = await api(t.app, cookie, '/api/proposals/' + proposalId + '/undo', send('POST', {}))
  expect(r.status).toBe(200)
  return r
}

describe('Default approval gates cover every agent write', () => {
  it('pauses agent move to WIP, title-only edit, and card create; approve applies and undo reverts', async () => {
    const s = await setup()
    const { t, admin, agentToken, a, cardA1 } = s
    const wip = a.lists.find((l) => /doing|progress|wip/i.test(l.title)) ?? a.lists[1]

    // Move To Do -> WIP pauses
    const mv = await t.app.request('/api/cards/' + cardA1 + '/move', bearer(agentToken, 'POST', { listId: wip.id, index: 0 }))
    expect(mv.status).toBe(202)
    const mvBody = await mv.json()
    expect(mvBody.pending_approval).toBe(true)
    expect((await snapshot(t, admin, a.boardId)).cards.find((c: any) => c.id === cardA1).listId).toBe(a.lists[0].id)
    await approve(t, admin, mvBody.proposal_id)
    expect((await snapshot(t, admin, a.boardId)).cards.find((c: any) => c.id === cardA1).listId).toBe(wip.id)
    await undo(t, admin, mvBody.proposal_id)
    expect((await snapshot(t, admin, a.boardId)).cards.find((c: any) => c.id === cardA1).listId).toBe(a.lists[0].id)

    // Title-only edit pauses
    const up = await t.app.request('/api/cards/' + cardA1, bearer(agentToken, 'PATCH', { title: 'Alpha one renamed' }))
    expect(up.status).toBe(202)
    const upBody = await up.json()
    expect((await snapshot(t, admin, a.boardId)).cards.find((c: any) => c.id === cardA1).title).toBe('Alpha one')
    await approve(t, admin, upBody.proposal_id)
    expect((await snapshot(t, admin, a.boardId)).cards.find((c: any) => c.id === cardA1).title).toBe('Alpha one renamed')
    await undo(t, admin, upBody.proposal_id)
    expect((await snapshot(t, admin, a.boardId)).cards.find((c: any) => c.id === cardA1).title).toBe('Alpha one')

    // Card creation pauses (REST)
    const cr = await t.app.request('/api/lists/' + a.lists[0].id + '/cards', bearer(agentToken, 'POST', { title: 'Agent created' }))
    expect(cr.status).toBe(202)
    const crBody = await cr.json()
    expect((await snapshot(t, admin, a.boardId)).cards.some((c: any) => c.title === 'Agent created')).toBe(false)
    await approve(t, admin, crBody.proposal_id)
    const created = (await snapshot(t, admin, a.boardId)).cards.find((c: any) => c.title === 'Agent created')
    expect(created).toBeTruthy()
    await undo(t, admin, crBody.proposal_id)
    const afterUndo = (await snapshot(t, admin, a.boardId)).cards.find((c: any) => c.id === created.id)
    expect(!afterUndo || afterUndo.archivedAt).toBeTruthy()

    // MCP create_card pauses too, and keeps labels/progress when approved
    const label = await api(t.app, admin, '/api/boards/' + a.boardId + '/labels', send('POST', { name: 'Urgent', color: 'red' }))
    const labelId = (label.data.id ?? label.data.label?.id) as string
    const mcpCreate = await mcpCall(t, agentToken, 'create_card', { listId: a.lists[0].id, title: 'MCP created', labels: [labelId], progress: 40 })
    expect(mcpCreate.parsed.pending_approval).toBe(true)
    await approve(t, admin, mcpCreate.parsed.proposal_id)
    const mcpCard = (await snapshot(t, admin, a.boardId)).cards.find((c: any) => c.title === 'MCP created')
    expect(mcpCard).toBeTruthy()
    expect(mcpCard.labelIds).toContain(labelId)
    expect(mcpCard.percentComplete).toBe(40)
  })

  it('pauses checklist, assignee, label, list, and copy writes by agents; comments and active work stay live', async () => {
    const s = await setup()
    const { t, admin, agentToken, a, cardA1, agentId } = s
    const checklist = await mcpCall(t, agentToken, 'add_checklist_item', { cardId: cardA1, text: 'Step 1' })
    expect(checklist.parsed.pending_approval).toBe(true)
    await approve(t, admin, checklist.parsed.proposal_id)
    let detail = (await api(t.app, admin, '/api/cards/' + cardA1)).data
    expect(detail.checklists.flatMap((c: any) => c.items).some((i: any) => i.text === 'Step 1')).toBe(true)
    await undo(t, admin, checklist.parsed.proposal_id)
    detail = (await api(t.app, admin, '/api/cards/' + cardA1)).data
    expect(detail.checklists.flatMap((c: any) => c.items).some((i: any) => i.text === 'Step 1')).toBe(false)

    const assign = await mcpCall(t, agentToken, 'assign_agent_to_card', { cardId: cardA1, memberId: agentId })
    expect(assign.parsed.pending_approval).toBe(true)
    await approve(t, admin, assign.parsed.proposal_id)
    expect((await api(t.app, admin, '/api/cards/' + cardA1)).data.memberIds).toContain(agentId)
    await undo(t, admin, assign.parsed.proposal_id)
    expect((await api(t.app, admin, '/api/cards/' + cardA1)).data.memberIds).not.toContain(agentId)

    const list = await mcpCall(t, agentToken, 'create_list', { boardId: a.boardId, title: 'Agent list' })
    expect(list.parsed.pending_approval).toBe(true)

    const copy = await t.app.request('/api/cards/' + cardA1 + '/copy', bearer(agentToken, 'POST', { listId: a.lists[1].id }))
    expect(copy.status).toBe(202)

    const comment = await mcpCall(t, agentToken, 'add_comment', { cardId: cardA1, body: 'Status update from agent' })
    expect(comment.isError).toBe(false)
    expect(comment.parsed?.pending_approval).not.toBe(true)

    const work = await mcpCall(t, agentToken, 'start_card_work', { card_id: cardA1, action_text: 'Investigating' })
    expect(work.isError).toBe(false)
    expect(work.parsed?.pending_approval).not.toBe(true)
  })

  it('does not gate ordinary agent writes when a default gate is turned off, unless the agent is all_writes', async () => {
    const s = await setup()
    const { t, admin, agentToken, a, cardA1 } = s
    const pol = await api(
      t.app,
      admin,
      '/api/boards/' + a.boardId + '/approval-policy',
      send('PUT', { mode: 'custom', gates: { schedule_shift: false, move_done_blocked: true, delete_card: true, bulk_update: true } }),
    )
    expect(pol.status).toBe(200)
    const up = await t.app.request('/api/cards/' + cardA1, bearer(agentToken, 'PATCH', { title: 'Still allowed' }))
    expect(up.status).toBe(200)
  })

  it('humans are never gated on create, move, or bulk operations', async () => {
    const s = await setup()
    const { t, admin, a, cardA1, cardA2 } = s
    const cr = await api(t.app, admin, '/api/lists/' + a.lists[0].id + '/cards', send('POST', { title: 'Human card' }))
    expect(cr.status).toBe(201)
    const mv = await api(t.app, admin, '/api/boards/' + a.boardId + '/cards/bulk-move', send('POST', { cardIds: [cardA1, cardA2], targetListId: a.lists[1].id }))
    expect(mv.status).toBe(200)
    expect(mv.data.count).toBe(2)
  })
})

describe('Bulk move and bulk copy', () => {
  it('moves and copies several cards over REST in one transaction with audit entries', async () => {
    const s = await setup()
    const { t, admin, a, cardA1, cardA2 } = s
    const mv = await api(t.app, admin, '/api/boards/' + a.boardId + '/cards/bulk-move', send('POST', { cardIds: [cardA1, cardA2], targetListId: a.lists[1].id }))
    expect(mv.status).toBe(200)
    const snap = await snapshot(t, admin, a.boardId)
    expect(snap.cards.find((c: any) => c.id === cardA1).listId).toBe(a.lists[1].id)
    expect(snap.cards.find((c: any) => c.id === cardA2).listId).toBe(a.lists[1].id)

    const cp = await api(t.app, admin, '/api/boards/' + a.boardId + '/cards/bulk-copy', send('POST', { cardIds: [cardA1, cardA2], targetListId: a.lists[2].id }))
    expect(cp.status).toBe(201)
    expect(cp.data.count).toBe(2)
    const snap2 = await snapshot(t, admin, a.boardId)
    expect(snap2.cards.filter((c: any) => c.listId === a.lists[2].id).length).toBe(2)

    const audit = await api(t.app, admin, '/api/audit-log?boardId=' + a.boardId)
    const actions = (audit.data.entries ?? audit.data.items ?? audit.data.audit ?? []).map((e: any) => e.actionType)
    expect(actions).toContain('cards.bulk_moved')
    expect(actions).toContain('cards.bulk_copied')

    // Cards from another board are rejected and nothing moves
    const bad = await api(t.app, admin, '/api/boards/' + a.boardId + '/cards/bulk-move', send('POST', { cardIds: [cardA1, s.cardB1], targetListId: a.lists[0].id }))
    expect(bad.status).toBe(400)
  })

  it('pauses agent bulk move/copy under default gates and applies + undoes on approval', async () => {
    const s = await setup()
    const { t, admin, agentToken, a, cardA1, cardA2 } = s
    const mv = await mcpCall(t, agentToken, 'bulk_move_cards', { boardId: a.boardId, cardIds: [cardA1, cardA2], listId: a.lists[1].id })
    expect(mv.parsed.pending_approval).toBe(true)
    let snap = await snapshot(t, admin, a.boardId)
    expect(snap.cards.find((c: any) => c.id === cardA1).listId).toBe(a.lists[0].id)
    await approve(t, admin, mv.parsed.proposal_id)
    snap = await snapshot(t, admin, a.boardId)
    expect(snap.cards.find((c: any) => c.id === cardA1).listId).toBe(a.lists[1].id)
    expect(snap.cards.find((c: any) => c.id === cardA2).listId).toBe(a.lists[1].id)
    await undo(t, admin, mv.parsed.proposal_id)
    snap = await snapshot(t, admin, a.boardId)
    expect(snap.cards.find((c: any) => c.id === cardA1).listId).toBe(a.lists[0].id)
    expect(snap.cards.find((c: any) => c.id === cardA2).listId).toBe(a.lists[0].id)

    const cp = await t.app.request(
      '/api/boards/' + a.boardId + '/cards/bulk-copy',
      bearer(agentToken, 'POST', { cardIds: [cardA1, cardA2], targetListId: a.lists[2].id }),
    )
    expect(cp.status).toBe(202)
    const cpBody = await cp.json()
    await approve(t, admin, cpBody.proposal_id)
    snap = await snapshot(t, admin, a.boardId)
    const copies = snap.cards.filter((c: any) => c.listId === a.lists[2].id && !c.archivedAt)
    expect(copies.length).toBe(2)
    await undo(t, admin, cpBody.proposal_id)
    snap = await snapshot(t, admin, a.boardId)
    expect(snap.cards.filter((c: any) => c.listId === a.lists[2].id && !c.archivedAt).length).toBe(0)
  })

  it('accepts listId as an alias for targetListId in MCP move_card', async () => {
    const s = await setup()
    const { t, admin, a, cardA1 } = s
    // Use a human-owned token so approval gates do not interfere.
    const tok = await api(t.app, admin, '/api/tokens', send('POST', { name: 'human', scopes: ['read', 'write'] }))
    const token = tok.data.token as string
    const viaAlias = await mcpCall(t, token, 'move_card', { cardId: cardA1, listId: a.lists[1].id })
    expect(viaAlias.isError).toBe(false)
    expect((await snapshot(t, admin, a.boardId)).cards.find((c: any) => c.id === cardA1).listId).toBe(a.lists[1].id)
    const viaTarget = await mcpCall(t, token, 'move_card', { cardId: cardA1, targetListId: a.lists[0].id })
    expect(viaTarget.isError).toBe(false)
    expect((await snapshot(t, admin, a.boardId)).cards.find((c: any) => c.id === cardA1).listId).toBe(a.lists[0].id)
    const list = await mcpCall(t, token, 'tools/list', {})
    void list
  })
})

describe('Board- and workspace-scoped tokens', () => {
  it('migrates to schema version 28 with board scope columns', () => {
    const t = (current = makeApp())
    expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(30)
    for (const table of ['api_tokens', 'oauth_tokens', 'oauth_auth_codes', 'oauth_refresh_tokens']) {
      const cols = t.ctx.db.all<{ name: string }>('PRAGMA table_info(' + table + ')').map((c) => c.name)
      expect(cols).toContain('allowed_board_ids')
      expect(cols).toContain('workspace_scope')
    }
  })

  it('limits an agent API token to its allowed boards over REST and MCP', async () => {
    const s = await setup()
    const { t, admin, agentId, a, b, cardA1, cardB1 } = s
    const mint = await api(
      t.app,
      admin,
      '/api/admin/agents/' + agentId + '/tokens',
      send('POST', { name: 'alpha only', scopes: ['read', 'write'], allowedBoardIds: [a.boardId] }),
    )
    expect(mint.status).toBe(201)
    expect(mint.data.info.allowedBoardIds).toEqual([a.boardId])
    expect(mint.data.info.workspaceScope).toBe('boards')
    const token = mint.data.token as string

    expect((await t.app.request('/api/boards/' + a.boardId, bearer(token))).status).toBe(200)
    expect((await t.app.request('/api/cards/' + cardA1, bearer(token))).status).toBe(200)
    expect((await t.app.request('/api/boards/' + b.boardId, bearer(token))).status).toBe(403)
    expect((await t.app.request('/api/cards/' + cardB1, bearer(token))).status).toBe(403)
    expect((await t.app.request('/api/lists/' + b.lists[0].id + '/cards', bearer(token, 'POST', { title: 'nope' }))).status).toBe(403)
    expect((await t.app.request('/api/cards/' + cardB1 + '/comments', bearer(token, 'POST', { body: 'nope' }))).status).toBe(403)

    const boards = await (await t.app.request('/api/boards', bearer(token))).json()
    const ids = boards.boards.map((x: any) => x.id)
    expect(ids).toContain(a.boardId)
    expect(ids).not.toContain(b.boardId)

    // Workspace-wide mutations are forbidden for board-limited tokens
    expect((await t.app.request('/api/boards', bearer(token, 'POST', { title: 'New board' }))).status).toBe(403)

    // MCP
    const okBoard = await mcpCall(t, token, 'get_board', { boardId: a.boardId })
    expect(okBoard.isError).toBe(false)
    const denied = await mcpCall(t, token, 'get_board', { boardId: b.boardId })
    expect(denied.isError).toBe(true)
    expect(String(denied.parsed)).toMatch(/limited to specific boards/)
    const deniedCard = await mcpCall(t, token, 'get_card', { cardId: cardB1 })
    expect(deniedCard.isError).toBe(true)
    const deniedWrite = await mcpCall(t, token, 'add_comment', { cardId: cardB1, body: 'nope' })
    expect(deniedWrite.isError).toBe(true)
    const deniedCreateBoard = await mcpCall(t, token, 'create_board', { title: 'Agent board' })
    expect(deniedCreateBoard.isError).toBe(true)
    const listBoards = await mcpCall(t, token, 'list_boards', {})
    expect(JSON.stringify(listBoards.parsed)).toContain(a.boardId)
    expect(JSON.stringify(listBoards.parsed)).not.toContain(b.boardId)

    // Scope strings board:<id> also work
    const mint2 = await api(t.app, admin, '/api/admin/agents/' + agentId + '/tokens', send('POST', { scopes: ['boards:write', 'board:' + b.boardId] }))
    expect(mint2.status).toBe(201)
    expect(mint2.data.info.allowedBoardIds).toEqual([b.boardId])
    expect(mint2.data.info.scopes).toContain('write')
    expect((await t.app.request('/api/boards/' + b.boardId, bearer(mint2.data.token))).status).toBe(200)
    expect((await t.app.request('/api/boards/' + a.boardId, bearer(mint2.data.token))).status).toBe(403)

    const bad = await api(t.app, admin, '/api/admin/agents/' + agentId + '/tokens', send('POST', { allowedBoardIds: ['bd_missing'] }))
    expect(bad.status).toBe(400)
  })

  it('limits personal API tokens and workspace-scoped tokens behave as before', async () => {
    const s = await setup()
    const { t, admin, a, b } = s
    const scoped = await api(t.app, admin, '/api/tokens', send('POST', { name: 'beta', scopes: ['read'], allowedBoardIds: [b.boardId] }))
    expect(scoped.status).toBe(201)
    expect((await t.app.request('/api/boards/' + b.boardId, bearer(scoped.data.token))).status).toBe(200)
    expect((await t.app.request('/api/boards/' + a.boardId, bearer(scoped.data.token))).status).toBe(403)
    const open = await api(t.app, admin, '/api/tokens', send('POST', { name: 'all', scopes: ['read', 'write'] }))
    expect(open.data.info.allowedBoardIds).toBeNull()
    expect((await t.app.request('/api/boards/' + a.boardId, bearer(open.data.token))).status).toBe(200)
    expect((await t.app.request('/api/boards/' + b.boardId, bearer(open.data.token))).status).toBe(200)
    expect((await t.app.request('/api/boards', bearer(open.data.token, 'POST', { title: 'Workspace board' }))).status).toBe(201)
  })

  it('carries OAuth 2.1 board scopes from consent through code, access token, refresh, and MCP', async () => {
    const s = await setup()
    const { t, admin, a, b, cardB1 } = s
    const reg = await t.app.request('http://localhost/api/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Scoped MCP', redirect_uris: ['http://localhost:9999/callback'] }),
    })
    expect(reg.status).toBe(201)
    const clientId = (await reg.json()).client_id as string
    const verifier = 'v'.repeat(64)
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const base = {
      client_id: clientId,
      redirect_uri: 'http://localhost:9999/callback',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: 'http://localhost/mcp',
    }
    const authz = await api(
      t.app,
      admin,
      '/api/oauth/authorize',
      send('POST', { ...base, response_type: 'code', scope: 'read write board:' + a.boardId }),
    )
    expect(authz.status).toBe(200)
    expect(authz.data.boardScope.allowedBoardIds).toEqual([a.boardId])
    const tok = await t.app.request('http://localhost/api/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authz.data.code,
        redirect_uri: base.redirect_uri,
        client_id: clientId,
        code_verifier: verifier,
        resource: base.resource,
      }).toString(),
    })
    expect(tok.status).toBe(200)
    const tokBody = await tok.json()
    expect(tokBody.scope).toContain('board:' + a.boardId)
    const access = tokBody.access_token as string
    expect((await mcpCall(t, access, 'get_board', { boardId: a.boardId })).isError).toBe(false)
    const denied = await mcpCall(t, access, 'get_board', { boardId: b.boardId })
    expect(denied.isError).toBe(true)
    expect((await t.app.request('/api/cards/' + cardB1, bearer(access))).status).toBe(403)
    expect((await t.app.request('/api/boards/' + a.boardId, bearer(access))).status).toBe(200)

    const refreshed = await t.app.request('http://localhost/api/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokBody.refresh_token, client_id: clientId }).toString(),
    })
    expect(refreshed.status).toBe(200)
    const refreshedBody = await refreshed.json()
    expect((await mcpCall(t, refreshedBody.access_token, 'get_board', { boardId: b.boardId })).isError).toBe(true)
    expect((await mcpCall(t, refreshedBody.access_token, 'get_board', { boardId: a.boardId })).isError).toBe(false)

    // Consent-screen selection via allowedBoardIds on programmatic approval
    const authz2 = await api(
      t.app,
      admin,
      '/api/oauth/authorize',
      send('POST', { ...base, response_type: 'code', scope: 'read write', allowedBoardIds: [b.boardId] }),
    )
    expect(authz2.status).toBe(200)
    expect(authz2.data.boardScope.allowedBoardIds).toEqual([b.boardId])
  })
})

describe('Multi-word @Display Name mentions', () => {
  it('resolves multi-word names, quoted names, Unicode handles, and slugs; ignores emails and unknown handles', async () => {
    const t = (current = makeApp())
    const admin = await asUser(t.app, t.password, 'Admin Person', 'admin.person')
    await asUser(t.app, t.password, 'Woodstack CEO', 'woodstack-ceo')
    await asUser(t.app, t.password, 'José Rivera', 'jose')
    const names = (text: string) => resolveCommentMentions(t.ctx, text).members.map((m) => m.name).sort()
    expect(names('Ping @Woodstack CEO please')).toEqual(['Woodstack CEO'])
    expect(resolveCommentMentions(t.ctx, 'Ping @Woodstack CEO please').mentions).toEqual(['Woodstack CEO'])
    expect(names('Ping @"Woodstack CEO" please')).toEqual(['Woodstack CEO'])
    expect(names('Ping @woodstack-ceo please')).toEqual(['Woodstack CEO'])
    expect(names('Hola @josé')).toEqual(['José Rivera'])
    expect(names('Mail ceo@example.com and @nobody here')).toEqual([])
    expect(names('@Woodstack CEO and @Admin Person')).toEqual(['Admin Person', 'Woodstack CEO'])
  })

  it('fires mention.created with the resolved multi-word member and not for unknown handles', async () => {
    const t = (current = makeApp())
    const admin = await asUser(t.app, t.password, 'Admin Person', 'admin.person')
    await asUser(t.app, t.password, 'Woodstack CEO', 'woodstack-ceo')
    const board = (await api(t.app, admin, '/api/boards', json({ title: 'Mentions', visibility: 'workspace' }))).data
    const snap = (await api(t.app, admin, '/api/boards/' + board.id)).data
    const card = (await api(t.app, admin, '/api/lists/' + snap.lists[0].id + '/cards', json({ title: 'Card' }))).data.cards[0]
    const hook = await api(
      t.app,
      admin,
      '/api/boards/' + board.id + '/webhooks',
      json({ name: 'Mentions hook', url: 'https://hooks.example.com/mentions', preset: 'generic', events: ['comment.created', 'mention.created'] }),
    )
    expect(hook.status).toBe(201)
    const received: Array<{ event: string; body: any }> = []
    setWebhookTransportForTests({
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        received.push({ event: headers['x-woodstack-event'], body: JSON.parse(String(init?.body ?? '{}')) })
        return { status: 200, ok: true }
      },
    })
    const wait = () => new Promise((r) => setTimeout(r, 120))

    await api(t.app, admin, '/api/cards/' + card.id + '/comments', json({ body: 'Ping @Woodstack CEO please' }))
    await wait()
    const mention = received.find((r) => r.event === 'mention.created')
    expect(mention).toBeTruthy()
    expect(mention!.body.data.mentionedMembers.map((m: any) => m.name)).toEqual(['Woodstack CEO'])
    expect(mention!.body.data.mentions).toEqual(['Woodstack CEO'])

    received.length = 0
    await api(t.app, admin, '/api/cards/' + card.id + '/comments', json({ body: 'Hello @nobody and ceo@example.com' }))
    await wait()
    expect(received.map((r) => r.event)).toEqual(['comment.created'])
  })
})

describe('Workspace-level and secondary agent writes pause under default gates', () => {
  it('pauses agent board creation, timeline task creation, and board member removal; approve applies and undo reverts', async () => {
    const s = await setup()
    const { t, admin, adminId, agentToken, a } = s

    const created = await mcpCall(t, agentToken, 'create_board', { title: 'Agent Board' })
    expect(created.parsed?.pending_approval).toBe(true)
    const beforeBoards = (await api(t.app, admin, '/api/boards')).data
    const titlesBefore = JSON.stringify(beforeBoards)
    expect(titlesBefore.includes('Agent Board')).toBe(false)
    const proposalId = created.parsed.proposal_id as string
    const listed = await api(t.app, admin, '/api/proposals/' + proposalId)
    expect(listed.status).toBe(200)
    expect(listed.data.boardId ?? listed.data.proposal?.boardId ?? null).toBe(null)
    await approve(t, admin, proposalId)
    const afterBoards = (await api(t.app, admin, '/api/boards')).data
    const boards = Array.isArray(afterBoards) ? afterBoards : afterBoards.boards
    const made = boards.find((b: any) => b.title === 'Agent Board')
    expect(made).toBeTruthy()
    await undo(t, admin, proposalId)
    const undoneBoards = (await api(t.app, admin, '/api/boards')).data
    const boards2 = Array.isArray(undoneBoards) ? undoneBoards : undoneBoards.boards
    const still = boards2.find((b: any) => b.id === made.id)
    expect(!still || still.archivedAt || still.archived_at).toBeTruthy()

    const task = await t.app.request('/api/boards/' + a.boardId + '/timeline/tasks', bearer(agentToken, 'POST', { title: 'Agent task' }))
    expect(task.status).toBe(202)
    const taskBody = await task.json()
    expect((await snapshot(t, admin, a.boardId)).cards.some((c: any) => c.title === 'Agent task')).toBe(false)
    await approve(t, admin, taskBody.proposal_id)
    expect((await snapshot(t, admin, a.boardId)).cards.some((c: any) => c.title === 'Agent task')).toBe(true)
    await undo(t, admin, taskBody.proposal_id)
    expect((await snapshot(t, admin, a.boardId)).cards.some((c: any) => c.title === 'Agent task')).toBe(false)

    const add = await api(t.app, admin, '/api/boards/' + a.boardId + '/members', send('POST', { memberId: s.agentId, role: 'member' }))
    expect([200, 201]).toContain(add.status)
    const rm = await t.app.request('/api/boards/' + a.boardId + '/members/' + s.agentId, bearer(agentToken, 'DELETE'))
    expect(rm.status).toBe(202)
    const rmBody = await rm.json()
    await approve(t, admin, rmBody.proposal_id)
    await undo(t, admin, rmBody.proposal_id)
  })
})
