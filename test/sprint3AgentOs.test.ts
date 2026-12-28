import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, makeApp, type TestApp } from './helpers'

let current: TestApp | null = null

afterEach(() => {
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

async function mcpCall(
  t: TestApp,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1,
  protoHeader?: string,
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  }
  if (protoHeader) headers['mcp-protocol-version'] = protoHeader
  const res = await t.app.request('http://localhost/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  const data = await res.json()
  return { status: res.status, headers: res.headers, data }
}

function makePkce() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url')
  return { verifier, challenge }
}

describe('Sprint #3 — First-Class Agent Members (Migration 23)', () => {
  it('migrates cleanly to schema version 23 with agent columns and OAuth 2.1 tables', () => {
    const t = makeApp()
    current = t
    expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(28)
    const tables = t.ctx.db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'oauth_%'")
      .map((r) => r.name)
      .sort()
    expect(tables).toEqual(['oauth_auth_codes', 'oauth_clients', 'oauth_refresh_tokens', 'oauth_tokens'])
  })

  it('creates, lists, updates, mints/revokes tokens for agent members, blocks password login, and attributes activity to the agent', async () => {
    const t = makeApp()
    current = t
    const adminCookie = await asUser(t.app, t.password, 'Avery Chen', 'avery')
    const session = await api(t.app, adminCookie, '/api/session')
    const adminId = session.data.me.id as string

    // Create a workspace AI agent with initial scoped token
    const createRes = await api(
      t.app,
      adminCookie,
      '/api/admin/agents',
      send('POST', {
        name: 'Triage Bot',
        role: 'member',
        agentMeta: {
          provider: 'Anthropic',
          model: 'claude-sonnet-4',
          ownerMemberId: adminId,
          description: 'Triages incoming bug cards',
          capabilities: ['triage', 'label'],
        },
        mintToken: true,
        tokenName: 'triage-primary',
        tokenScopes: ['read', 'write'],
      }),
    )
    expect(createRes.status).toBe(201)
    const created = createRes.data
    expect(created.agent.member.memberType).toBe('agent')
    expect(created.agent.member.role).toBe('member')
    expect(created.agent.owner?.id).toBe(adminId)
    expect(created.token.startsWith('wp_live_')).toBe(true)
    expect(created.agent.tokens).toHaveLength(1)

    const agentId = created.agent.member.id as string
    const agentToken = created.token as string

    // List agents — never returns plaintext token
    const listRes = await api(t.app, adminCookie, '/api/admin/agents')
    expect(listRes.status).toBe(200)
    expect(listRes.data.agents.some((a: any) => a.member.id === agentId)).toBe(true)
    expect(JSON.stringify(listRes.data)).not.toContain(agentToken)

    // Agent CANNOT sign in via password login (403 by name/username and by memberId)
    const loginByName = await t.app.request('http://localhost/login', send('POST', { user: 'Triage Bot', password: t.password }))
    expect(loginByName.status).toBe(403)
    const loginById = await t.app.request('http://localhost/login', send('POST', { memberId: agentId, password: t.password }))
    expect(loginById.status).toBe(403)

    // Agent token is blocked from managing agents (403)
    const agentAdminTry = await t.app.request('http://localhost/api/admin/agents', {
      headers: { authorization: `Bearer ${agentToken}` },
    })
    expect(agentAdminTry.status).toBe(403)

    // Create a workspace board so the agent can create a card and attribute activity to itself
    const bCreate = await api(t.app, adminCookie, '/api/boards', send('POST', { title: 'Agent Ops', visibility: 'workspace' }))
    expect(bCreate.status).toBe(201)
    const snap = await api(t.app, adminCookie, `/api/boards/${bCreate.data.id}`)
    const listId = snap.data.lists[0].id as string

    const cardCreateRes = await t.app.request(
      `http://localhost/api/lists/${listId}/cards`,
      send('POST', { title: 'Agent-filed defect' }, { authorization: `Bearer ${agentToken}` }),
    )
    // Default approval gates are all enabled, so an agent card creation pauses as a pending proposal.
    expect(cardCreateRes.status).toBe(202)
    const pendingBody = (await cardCreateRes.json()) as { pending_approval: boolean; proposal_id: string }
    expect(pendingBody.pending_approval).toBe(true)
    const approveRes = await api(t.app, adminCookie, '/api/proposals/' + pendingBody.proposal_id + '/approve', send('POST', {}))
    expect(approveRes.status).toBe(200)
    const snapAfter = await api(t.app, adminCookie, '/api/boards/' + bCreate.data.id)
    const cardId = (snapAfter.data.cards as { id: string; title: string }[]).find((c) => c.title === 'Agent-filed defect')!.id

    // Assign agent to the card
    const assignRes = await api(t.app, adminCookie, `/api/cards/${cardId}/members`, send('POST', { memberId: agentId }))
    expect(assignRes.status).toBe(200)
    const detail = await api(t.app, adminCookie, `/api/cards/${cardId}`)
    expect(detail.data.memberIds).toContain(agentId)
    expect(detail.data.activity.some((a: any) => a.type === 'card_created' && a.memberId === agentId)).toBe(true)

    // Mint a second token, then revoke the first token
    const mint2 = await api(
      t.app,
      adminCookie,
      `/api/admin/agents/${agentId}/tokens`,
      send('POST', { name: 'secondary', scopes: ['read'] }),
    )
    expect(mint2.status).toBe(201)
    const revokeRes = await api(
      t.app,
      adminCookie,
      `/api/admin/agents/${agentId}/tokens/${created.tokenInfo.id}`,
      { method: 'DELETE' },
    )
    expect(revokeRes.status).toBe(200)

    // Revoked token is immediately rejected
    const afterRevoke = await t.app.request('http://localhost/api/boards', {
      headers: { authorization: `Bearer ${agentToken}` },
    })
    expect(afterRevoke.status).toBe(401)

    // Update & deactivate agent
    const patchRes = await api(
      t.app,
      adminCookie,
      `/api/admin/agents/${agentId}`,
      send('PATCH', { name: 'Triage Bot v2', active: false }),
    )
    expect(patchRes.status).toBe(200)
    expect(patchRes.data.agent.member.displayName).toBe('Triage Bot v2')
    expect(patchRes.data.agent.member.status).toBe('suspended')
  })

  it('enforces server-side viewer RBAC on agent members', async () => {
    const t = makeApp()
    current = t
    const adminCookie = await asUser(t.app, t.password, 'Avery Chen', 'avery')

    const createRes = await api(
      t.app,
      adminCookie,
      '/api/admin/agents',
      send('POST', {
        name: 'Observer Bot',
        role: 'viewer',
        mintToken: true,
        tokenScopes: ['read', 'write'],
      }),
    )
    expect(createRes.status).toBe(201)
    const token = createRes.data.token as string

    const bCreate = await api(t.app, adminCookie, '/api/boards', send('POST', { title: 'Viewer Test', visibility: 'workspace' }))
    const snap = await api(t.app, adminCookie, `/api/boards/${bCreate.data.id}`)

    // Viewer agent can read boards
    const readRes = await t.app.request('http://localhost/api/boards', {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(readRes.status).toBe(200)

    // Viewer agent gets 403 on write attempts even with write scope
    const writeRes = await t.app.request(
      `http://localhost/api/lists/${snap.data.lists[0].id}/cards`,
      send('POST', { title: 'Should be blocked' }, { authorization: `Bearer ${token}` }),
    )
    expect(writeRes.status).toBe(403)
  })
})

describe('Sprint #3 — MCP 2026-07-28 + OAuth 2.1 + 33 Tools', () => {
  it('exposes RFC 9728 & RFC 8414 metadata, 401 WWW-Authenticate header, and completes OAuth 2.1 Auth Code + PKCE (S256)', async () => {
    const t = makeApp()
    current = t
    const adminCookie = await asUser(t.app, t.password, 'Avery Chen', 'avery')

    // Discovery metadata
    const prRes = await t.app.request('http://localhost/.well-known/oauth-protected-resource')
    expect(prRes.status).toBe(200)
    const pr = await prRes.json()
    expect(pr.resource).toBe('http://localhost/mcp')
    expect(pr.authorization_servers).toEqual(['http://localhost'])
    expect(pr.bearer_methods_supported).toEqual(['header'])
    expect(pr.scopes_supported).toEqual(['read', 'write', 'boards:read', 'boards:write', 'board:<boardId>'])

    const asRes = await t.app.request('http://localhost/.well-known/oauth-authorization-server')
    expect(asRes.status).toBe(200)
    const asMeta = await asRes.json()
    expect(asMeta.issuer).toBe('http://localhost')
    expect(asMeta.authorization_endpoint).toBe('http://localhost/api/oauth/authorize')
    expect(asMeta.token_endpoint).toBe('http://localhost/api/oauth/token')
    expect(asMeta.registration_endpoint).toBe('http://localhost/api/oauth/register')
    expect(asMeta.code_challenge_methods_supported).toEqual(['S256'])

    // Unauthenticated /mcp returns 401 with WWW-Authenticate resource_metadata
    const unauth = await t.app.request('http://localhost/mcp', send('POST', { jsonrpc: '2.0', id: 1, method: 'ping' }))
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get('www-authenticate')).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource"')

    // Reject insecure non-localhost HTTP redirect_uri
    const badReg = await api(
      t.app,
      adminCookie,
      '/api/oauth/register',
      send('POST', { name: 'Bad Client', redirect_uris: ['http://evil.example.com/cb'] }),
    )
    expect(badReg.status).toBe(400)

    // Register valid OAuth client
    const regRes = await api(
      t.app,
      adminCookie,
      '/api/oauth/register',
      send('POST', { name: 'Claude Desktop MCP', redirect_uris: ['http://127.0.0.1:49152/callback'], scopes: ['read', 'write'] }),
    )
    expect(regRes.status).toBe(201)
    const client = regRes.data

    // Wrong verifier is rejected and burns the single-use code
    const pkce1 = makePkce()
    const auth1 = await api(
      t.app,
      adminCookie,
      '/api/oauth/authorize',
      send('POST', {
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:49152/callback',
        response_type: 'code',
        code_challenge: pkce1.challenge,
        code_challenge_method: 'S256',
        state: 'st1',
        scope: 'read write',
      }),
    )
    expect(auth1.status).toBe(200)
    const code1 = auth1.data.code as string

    const badExchange = await t.app.request(
      'http://localhost/api/oauth/token',
      send('POST', {
        grant_type: 'authorization_code',
        code: code1,
        redirect_uri: 'http://127.0.0.1:49152/callback',
        client_id: client.client_id,
        code_verifier: 'wrong-verifier-that-does-not-match-the-challenge-at-all',
      }),
    )
    expect(badExchange.status).toBe(400)

    // Replaying code1 even with the right verifier fails (single-use)
    const replayExchange = await t.app.request(
      'http://localhost/api/oauth/token',
      send('POST', {
        grant_type: 'authorization_code',
        code: code1,
        redirect_uri: 'http://127.0.0.1:49152/callback',
        client_id: client.client_id,
        code_verifier: pkce1.verifier,
      }),
    )
    expect(replayExchange.status).toBe(400)

    // Valid PKCE exchange -> access token works on /mcp with 2026-07-28 + 2025-03-26 negotiation
    const pkce2 = makePkce()
    const auth2 = await api(
      t.app,
      adminCookie,
      '/api/oauth/authorize',
      send('POST', {
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:49152/callback',
        response_type: 'code',
        code_challenge: pkce2.challenge,
        code_challenge_method: 'S256',
        state: 'st2',
        scope: 'read write',
      }),
    )
    expect(auth2.status).toBe(200)
    const code2 = auth2.data.code as string

    const goodExchange = await t.app.request(
      'http://localhost/api/oauth/token',
      send('POST', {
        grant_type: 'authorization_code',
        code: code2,
        redirect_uri: 'http://127.0.0.1:49152/callback',
        client_id: client.client_id,
        code_verifier: pkce2.verifier,
      }),
    )
    expect(goodExchange.status).toBe(200)
    const tokenBody = (await goodExchange.json()) as { access_token: string; token_type: string }
    expect(tokenBody.access_token.startsWith('wo_live_')).toBe(true)
    expect(tokenBody.token_type).toBe('Bearer')

    // MCP initialize: 2026-07-28
    const initNew = await mcpCall(t, tokenBody.access_token, 'initialize', { protocolVersion: '2026-07-28' }, 1, '2026-07-28')
    expect(initNew.status).toBe(200)
    expect(initNew.headers.get('mcp-protocol-version')).toBe('2026-07-28')
    expect(initNew.data.result.protocolVersion).toBe('2026-07-28')

    // MCP initialize: backward compatibility with 2025-03-26
    const initOld = await mcpCall(t, tokenBody.access_token, 'initialize', { protocolVersion: '2025-03-26' }, 2, '2025-03-26')
    expect(initOld.status).toBe(200)
    expect(initOld.headers.get('mcp-protocol-version')).toBe('2025-03-26')
    expect(initOld.data.result.protocolVersion).toBe('2025-03-26')
  })

  it('exposes 33 MCP tools and executes CPM, baselines, schedule repair, workload, rules, intake, webhooks, and agent assignment', async () => {
    const t = makeApp()
    current = t
    const adminCookie = await asUser(t.app, t.password, 'Avery Chen', 'avery')

    const tokRes = await api(t.app, adminCookie, '/api/tokens', send('POST', { name: 'mcp-suite', scopes: ['read', 'write'] }))
    const token = tokRes.data.token as string

    const agRes = await api(t.app, adminCookie, '/api/admin/agents', send('POST', { name: 'Planner Agent', role: 'member' }))
    const agentId = agRes.data.agent.member.id as string

    // tools/list returns 33 tools
    const listRes = await mcpCall(t, token, 'tools/list', {}, 10)
    expect(listRes.status).toBe(200)
    expect(listRes.data.result.tools.length).toBeGreaterThanOrEqual(33)

    // Create board + 2 future dated tasks + FS dependency via MCP
    const boardCall = await mcpCall(t, token, 'tools/call', { name: 'create_board', arguments: { title: 'MCP Schedule Board' } }, 11)
    const boardId = boardCall.data.result.structuredContent.id as string
    const snapCall = await mcpCall(t, token, 'tools/call', { name: 'get_board', arguments: { boardId } }, 12)
    const listId = snapCall.data.result.structuredContent.lists[0].id as string

    const c1 = await mcpCall(
      t,
      token,
      'tools/call',
      { name: 'create_card', arguments: { listId, title: 'Design', startDate: '2027-02-01T00:00:00.000Z', dueDate: '2027-02-05T00:00:00.000Z' } },
      13,
    )
    const c2 = await mcpCall(
      t,
      token,
      'tools/call',
      { name: 'create_card', arguments: { listId, title: 'Build', startDate: '2027-02-06T00:00:00.000Z', dueDate: '2027-02-12T00:00:00.000Z' } },
      14,
    )
    await mcpCall(
      t,
      token,
      'tools/call',
      {
        name: 'add_dependency',
        arguments: { predecessorCardId: c1.data.result.structuredContent.card?.id ?? c1.data.result.structuredContent.id, successorCardId: c2.data.result.structuredContent.card?.id ?? c2.data.result.structuredContent.id, depType: 'FS' },
      },
      15,
    )

    // 1. get_critical_path
    const cpmRes = await mcpCall(t, token, 'tools/call', { name: 'get_critical_path', arguments: { boardId } }, 16)
    expect(cpmRes.data.result.structuredContent.criticalTaskIds.length).toBe(2)
    expect(cpmRes.data.result.structuredContent.projectDurationDays).toBeGreaterThanOrEqual(11)

    // 2. create_baseline + list_baselines + compare_baseline
    const blRes = await mcpCall(t, token, 'tools/call', { name: 'create_baseline', arguments: { boardId, name: 'Initial Plan' } }, 17)
    const baselineId = blRes.data.result.structuredContent.id as string
    const blList = await mcpCall(t, token, 'tools/call', { name: 'list_baselines', arguments: { boardId } }, 18)
    expect(blList.data.result.structuredContent.baselines.some((b: any) => b.id === baselineId)).toBe(true)

    const cmpRes = await mcpCall(t, token, 'tools/call', { name: 'compare_baseline', arguments: { boardId, baselineId } }, 19)
    expect(cmpRes.data.result.structuredContent.maxSlipDays).toBe(0)

    // 3. propose_schedule_repair -> onTrack: true
    const repairRes = await mcpCall(t, token, 'tools/call', { name: 'propose_schedule_repair', arguments: { boardId, baselineId } }, 20)
    expect(repairRes.data.result.structuredContent.onTrack).toBe(true)

    // 4. list_agent_members + assign_agent_to_card + get_workload
    const agentsRes = await mcpCall(t, token, 'tools/call', { name: 'list_agent_members', arguments: {} }, 21)
    expect(agentsRes.data.result.structuredContent.agents.some((a: any) => a.id === agentId)).toBe(true)

    const assignRes = await mcpCall(
      t,
      token,
      'tools/call',
      { name: 'assign_agent_to_card', arguments: { cardId: c1.data.result.structuredContent.card?.id ?? c1.data.result.structuredContent.id, memberId: agentId } },
      22,
    )
    expect(assignRes.data.result.structuredContent.memberIds).toContain(agentId)

    const wlRes = await mcpCall(t, token, 'tools/call', { name: 'get_workload', arguments: { boardId, weeks: 4, capacity: 5 } }, 23)
    expect(wlRes.data.result.structuredContent.rows.some((r: any) => r.memberId === agentId && r.memberType === 'agent')).toBe(true)

    // 5. create_saved_view + list_saved_views
    await mcpCall(t, token, 'tools/call', { name: 'create_saved_view', arguments: { boardId, name: 'Agent Queue', viewType: 'table' } }, 24)
    const svRes = await mcpCall(t, token, 'tools/call', { name: 'list_saved_views', arguments: { boardId } }, 25)
    expect(svRes.data.result.structuredContent.views.some((v: any) => v.name === 'Agent Queue')).toBe(true)

    // 6. create_rule_from_prompt + list_rules
    const ruleRes = await mcpCall(
      t,
      token,
      'tools/call',
      { name: 'create_rule_from_prompt', arguments: { boardId, prompt: 'When a card moves to Done, add the label Shipped' } },
      26,
    )
    expect(ruleRes.data.result.structuredContent.saved).toBe(true)
    expect(ruleRes.data.result.structuredContent.rule.actionType).toBe('add_label')

    const rulesList = await mcpCall(t, token, 'tools/call', { name: 'list_rules', arguments: { boardId } }, 27)
    expect(rulesList.data.result.structuredContent.rules.length).toBeGreaterThanOrEqual(1)

    // 7. configure_intake_form + get_intake_form
    await mcpCall(
      t,
      token,
      'tools/call',
      { name: 'configure_intake_form', arguments: { boardId, enabled: true, targetListId: listId, title: 'Customer Intake' } },
      28,
    )
    const intakeRes = await mcpCall(t, token, 'tools/call', { name: 'get_intake_form', arguments: { boardId } }, 29)
    expect(intakeRes.data.result.structuredContent.enabled).toBe(true)
    expect(intakeRes.data.result.structuredContent.title).toBe('Customer Intake')

    // 8. create_webhook + list_webhooks
    await mcpCall(
      t,
      token,
      'tools/call',
      { name: 'create_webhook', arguments: { boardId, name: 'Ops Hook', url: 'https://hooks.example.com/woodstack', preset: 'generic' } },
      30,
    )
    const whList = await mcpCall(t, token, 'tools/call', { name: 'list_webhooks', arguments: { boardId } }, 31)
    expect(whList.data.result.structuredContent.webhooks.some((w: any) => w.name === 'Ops Hook')).toBe(true)
  })
})
