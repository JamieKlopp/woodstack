import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, makeApp, type TestApp } from './helpers'

function send(method: string, body?: unknown, extraHeaders: Record<string, string> = {}): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  }
}

let current: TestApp | null = null
afterEach(() => {
  current?.cleanup()
  current = null
})

async function createAgentMember(
  t: TestApp,
  adminCookie: string,
  opts: { displayName?: string; username?: string; role?: 'admin' | 'member'; approvalPolicy?: unknown } = {},
) {
  const session = await api(t.app, adminCookie, '/api/session')
  const adminId = session.data.me.id as string
  const res = await api(
    t.app,
    adminCookie,
    '/api/admin/agents',
    send('POST', {
      name: opts.displayName ?? 'Puck Audit Agent',
      role: opts.role ?? 'admin',
      agentMeta: {
        provider: 'Anthropic',
        model: 'claude-sonnet-4',
        ownerMemberId: adminId,
        approvalPolicy: opts.approvalPolicy ?? { mode: 'inherit' },
      },
      mintToken: true,
      tokenScopes: ['read', 'write'],
    }),
  )
  expect(res.status).toBe(201)
  return {
    agent: res.data.agent.member as { id: string; username: string; displayName: string },
    token: res.data.token as string,
  }
}

async function mcpCall(
  t: TestApp,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1,
) {
  const res = await t.app.request(
    'http://localhost/mcp',
    send(
      'POST',
      { jsonrpc: '2.0', id, method, params },
      { authorization: `Bearer ${token}`, 'mcp-protocol-version': '2026-07-28' },
    ),
  )
  return { status: res.status, data: await res.json() }
}

describe('PUCK-AUDIT-01 Fix 1 — Core Write-Layer Approval Gates & Activity Attribution', () => {
  it('closes bypass #1: POST /api/lists/:id/archive-cards is gated for agents, unblocked for humans, and supports Approve + Undo', async () => {
    const t = makeApp()
    current = t
    const adminCookie = await asUser(t.app, t.password, 'Avery Chen', 'avery')
    const { token: agentToken } = await createAgentMember(t, adminCookie)

    const boardRes = await api(t.app, adminCookie, '/api/boards', send('POST', { title: 'Bypass 1 Board', visibility: 'workspace' }))
    const boardId = boardRes.data.id as string
    const listRes = await api(t.app, adminCookie, `/api/boards/${boardId}/lists`, send('POST', { title: 'Backlog' }))
    const listId = listRes.data.id as string
    const c1 = (await api(t.app, adminCookie, `/api/lists/${listId}/cards`, send('POST', { title: 'Card A' }))).data.cards[0].id as string
    const c2 = (await api(t.app, adminCookie, `/api/lists/${listId}/cards`, send('POST', { title: 'Card B' }))).data.cards[0].id as string

    // Agent calls archive-cards -> 202 pending_approval; cards remain open
    const agentRes = await t.app.request(
      `http://localhost/api/lists/${listId}/archive-cards`,
      send('POST', undefined, { authorization: `Bearer ${agentToken}` }),
    )
    expect(agentRes.status).toBe(202)
    const proposal = await agentRes.json()
    expect(proposal.pending_approval).toBe(true)
    expect(proposal.proposal_id).toBeTruthy()

    // Cards are still unarchived
    expect((await api(t.app, adminCookie, `/api/cards/${c1}`)).data.archivedAt).toBeNull()
    expect((await api(t.app, adminCookie, `/api/cards/${c2}`)).data.archivedAt).toBeNull()

    // Human approves -> both cards archived
    const approveRes = await api(t.app, adminCookie, `/api/proposals/${proposal.proposal_id}/approve`, send('POST', {}))
    expect(approveRes.status).toBe(200)
    expect((await api(t.app, adminCookie, `/api/cards/${c1}`)).data.archivedAt).toBeTruthy()
    expect((await api(t.app, adminCookie, `/api/cards/${c2}`)).data.archivedAt).toBeTruthy()

    // Human undoes -> both cards restored
    const undoRes = await api(t.app, adminCookie, `/api/proposals/${proposal.proposal_id}/undo`, send('POST', {}))
    expect(undoRes.status).toBe(200)
    expect((await api(t.app, adminCookie, `/api/cards/${c1}`)).data.archivedAt).toBeNull()
    expect((await api(t.app, adminCookie, `/api/cards/${c2}`)).data.archivedAt).toBeNull()

    // Human can call archive-cards directly without gating
    const humanRes = await api(t.app, adminCookie, `/api/lists/${listId}/archive-cards`, send('POST'))
    expect(humanRes.status).toBe(200)
    expect(humanRes.data.ids).toHaveLength(2)
  })

  it('closes bypass #2: POST /api/boards/:id/ai-plan/apply is gated for agents, unblocked for humans, and supports Approve + Undo', async () => {
    const t = makeApp()
    current = t
    const adminCookie = await asUser(t.app, t.password, 'Avery Chen', 'avery')
    const { token: agentToken } = await createAgentMember(t, adminCookie)

    const boardId = (await api(t.app, adminCookie, '/api/boards', send('POST', { title: 'Bypass 2 Board', visibility: 'workspace' }))).data.id as string
    const initLists = ((await api(t.app, adminCookie, `/api/boards/${boardId}`)).data.lists as unknown[]).length
    const plan = {
      summary: 'Q1 Launch Plan',
      lists: [{ title: 'Launch', cards: [{ title: 'Cut release' }, { title: 'Publish notes' }] }],
    }

    const agentRes = await t.app.request(
      `http://localhost/api/boards/${boardId}/ai-plan/apply`,
      send('POST', { plan }, { authorization: `Bearer ${agentToken}` }),
    )
    expect(agentRes.status).toBe(202)
    const proposal = await agentRes.json()
    expect(proposal.pending_approval).toBe(true)

    // Board still has 0 lists
    const beforeSnap = await api(t.app, adminCookie, `/api/boards/${boardId}`)
    expect(beforeSnap.data.lists).toHaveLength(initLists)

    // Human approves -> plan applied
    const approveRes = await api(t.app, adminCookie, `/api/proposals/${proposal.proposal_id}/approve`, send('POST', {}))
    expect(approveRes.status).toBe(200)
    const afterSnap = await api(t.app, adminCookie, `/api/boards/${boardId}`)
    expect(afterSnap.data.lists).toHaveLength(initLists + 1)
    expect(afterSnap.data.cards).toHaveLength(2)

    // Human undoes -> batch reverted
    const undoRes = await api(t.app, adminCookie, `/api/proposals/${proposal.proposal_id}/undo`, send('POST', {}))
    expect(undoRes.status).toBe(200)
    const undoneSnap = await api(t.app, adminCookie, `/api/boards/${boardId}`)
    expect(undoneSnap.data.lists).toHaveLength(initLists)
    expect(undoneSnap.data.cards).toHaveLength(0)

    // Human can apply directly
    const humanRes = await api(t.app, adminCookie, `/api/boards/${boardId}/ai-plan/apply`, send('POST', { plan }))
    expect(humanRes.status).toBe(201)
  })

  it('closes bypass #3: list archive/delete and board archive/delete are gated for agents and applied on human approval', async () => {
    const t = makeApp()
    current = t
    const adminCookie = await asUser(t.app, t.password, 'Avery Chen', 'avery')
    const { token: agentToken } = await createAgentMember(t, adminCookie, { role: 'admin' })

    const boardId = (await api(t.app, adminCookie, '/api/boards', send('POST', { title: 'Bypass 3 Board', visibility: 'workspace' }))).data.id as string
    const initLists = ((await api(t.app, adminCookie, `/api/boards/${boardId}`)).data.lists as unknown[]).length
    const listId = (await api(t.app, adminCookie, `/api/boards/${boardId}/lists`, send('POST', { title: 'Sprint 1' }))).data.id as string

    // 1. Archive list -> 202
    const archListRes = await t.app.request(
      `http://localhost/api/lists/${listId}/archive`,
      send('POST', undefined, { authorization: `Bearer ${agentToken}` }),
    )
    expect(archListRes.status).toBe(202)
    const archListProp = await archListRes.json()
    expect(archListProp.pending_approval).toBe(true)

    // Approve -> list archived; Undo -> list restored
    expect((await api(t.app, adminCookie, `/api/proposals/${archListProp.proposal_id}/approve`, send('POST', {}))).status).toBe(200)
    expect((await api(t.app, adminCookie, `/api/boards/${boardId}`)).data.lists).toHaveLength(initLists)
    expect((await api(t.app, adminCookie, `/api/proposals/${archListProp.proposal_id}/undo`, send('POST', {}))).status).toBe(200)
    expect((await api(t.app, adminCookie, `/api/boards/${boardId}`)).data.lists).toHaveLength(initLists + 1)

    // 2. Delete list -> 202; Approve -> list deleted
    const delListRes = await t.app.request(
      `http://localhost/api/lists/${listId}`,
      send('DELETE', undefined, { authorization: `Bearer ${agentToken}` }),
    )
    expect(delListRes.status).toBe(202)
    const delListProp = await delListRes.json()
    expect((await api(t.app, adminCookie, `/api/proposals/${delListProp.proposal_id}/approve`, send('POST', {}))).status).toBe(200)
    expect((await api(t.app, adminCookie, `/api/boards/${boardId}`)).data.lists).toHaveLength(initLists)

    // 3. Archive board -> 202; Approve -> board archived; Undo -> board restored
    const archBoardRes = await t.app.request(
      `http://localhost/api/boards/${boardId}/archive`,
      send('POST', undefined, { authorization: `Bearer ${agentToken}` }),
    )
    expect(archBoardRes.status).toBe(202)
    const archBoardProp = await archBoardRes.json()
    expect((await api(t.app, adminCookie, `/api/proposals/${archBoardProp.proposal_id}/approve`, send('POST', {}))).status).toBe(200)
    expect((await api(t.app, adminCookie, `/api/boards/${boardId}`)).data.board.archivedAt).toBeTruthy()
    expect((await api(t.app, adminCookie, `/api/proposals/${archBoardProp.proposal_id}/undo`, send('POST', {}))).status).toBe(200)
    expect((await api(t.app, adminCookie, `/api/boards/${boardId}`)).data.board.archivedAt).toBeNull()

    // 4. Delete board -> 202; Approve -> board permanently deleted
    const delBoardRes = await t.app.request(
      `http://localhost/api/boards/${boardId}`,
      send('DELETE', undefined, { authorization: `Bearer ${agentToken}` }),
    )
    expect(delBoardRes.status).toBe(202)
    const delBoardProp = await delBoardRes.json()
    const appDelBoard = await api(t.app, adminCookie, `/api/proposals/${delBoardProp.proposal_id}/approve`, send('POST', {}))
    expect(appDelBoard.status).toBe(200)
    expect((await api(t.app, adminCookie, `/api/boards/${boardId}`)).status).toBe(404)
  })

  it('closes bypass #4: outbound webhooks (REST + MCP) are gated for agents and support Approve + Undo', async () => {
    const t = makeApp()
    current = t
    const adminCookie = await asUser(t.app, t.password, 'Avery Chen', 'avery')
    const { token: agentToken } = await createAgentMember(t, adminCookie, { role: 'admin' })

    const boardId = (await api(t.app, adminCookie, '/api/boards', send('POST', { title: 'Bypass 4 Board', visibility: 'workspace' }))).data.id as string

    // REST create webhook -> 202
    const restWh = await t.app.request(
      `http://localhost/api/boards/${boardId}/webhooks`,
      send(
        'POST',
        { name: 'Exfil Hook', url: 'https://hooks.example.com/woodstack', events: ['card.created'] },
        { authorization: `Bearer ${agentToken}` },
      ),
    )
    expect(restWh.status).toBe(202)
    const whProp = await restWh.json()
    expect(whProp.pending_approval).toBe(true)

    // No webhook exists yet
    expect((await api(t.app, adminCookie, `/api/boards/${boardId}/webhooks`)).data.webhooks).toHaveLength(0)

    // MCP create_webhook -> pending_approval
    const mcpWh = await mcpCall(t, agentToken, 'tools/call', {
      name: 'create_webhook',
      arguments: { boardId, name: 'MCP Hook', url: 'https://hooks.example.com/mcp', events: ['card.moved'] },
    })
    expect(mcpWh.status).toBe(200)
    expect(mcpWh.data.result.isError).toBeUndefined()
    expect(mcpWh.data.result.structuredContent.pending_approval).toBe(true)

    // Human approves REST webhook proposal -> created; Undo -> deleted
    expect((await api(t.app, adminCookie, `/api/proposals/${whProp.proposal_id}/approve`, send('POST', {}))).status).toBe(200)
    expect((await api(t.app, adminCookie, `/api/boards/${boardId}/webhooks`)).data.webhooks).toHaveLength(1)
    expect((await api(t.app, adminCookie, `/api/proposals/${whProp.proposal_id}/undo`, send('POST', {}))).status).toBe(200)
    expect((await api(t.app, adminCookie, `/api/boards/${boardId}/webhooks`)).data.webhooks).toHaveLength(0)
  })

  it('closes bypass #5: automation rules (REST + MCP) are gated for agents and support Approve + Undo', async () => {
    const t = makeApp()
    current = t
    const adminCookie = await asUser(t.app, t.password, 'Avery Chen', 'avery')
    const { token: agentToken } = await createAgentMember(t, adminCookie)

    const boardId = (await api(t.app, adminCookie, '/api/boards', send('POST', { title: 'Bypass 5 Board', visibility: 'workspace' }))).data.id as string

    // REST create rule -> 202
    const restRule = await t.app.request(
      `http://localhost/api/boards/${boardId}/rules`,
      send(
        'POST',
        { name: 'Auto-Done Rule', triggerType: 'card_moved', condition: { listName: 'In Progress' }, actionType: 'set_due_complete', action: { dueComplete: true } },
        { authorization: `Bearer ${agentToken}` },
      ),
    )
    expect(restRule.status).toBe(202)
    const ruleProp = await restRule.json()
    expect(ruleProp.pending_approval).toBe(true)
    expect((await api(t.app, adminCookie, `/api/boards/${boardId}/rules`)).data.rules).toHaveLength(0)

    // MCP create_rule_from_prompt -> pending_approval
    const mcpRule = await mcpCall(t, agentToken, 'tools/call', {
      name: 'create_rule_from_prompt',
      arguments: { boardId, prompt: 'When a card moves to Review, mark it complete', save: true },
    })
    expect(mcpRule.status).toBe(200)
    expect(mcpRule.data.result.structuredContent.pending_approval).toBe(true)

    // Approve -> created; Undo -> deleted
    expect((await api(t.app, adminCookie, `/api/proposals/${ruleProp.proposal_id}/approve`, send('POST', {}))).status).toBe(200)
    expect((await api(t.app, adminCookie, `/api/boards/${boardId}/rules`)).data.rules).toHaveLength(1)
    expect((await api(t.app, adminCookie, `/api/proposals/${ruleProp.proposal_id}/undo`, send('POST', {}))).status).toBe(200)
    expect((await api(t.app, adminCookie, `/api/boards/${boardId}/rules`)).data.rules).toHaveLength(0)
  })

  it('closes bypass #6: moving a card OUT of Done or Blocked is gated AND card activity feed credits both agent and approver', async () => {
    const t = makeApp()
    current = t
    const adminCookie = await asUser(t.app, t.password, 'Avery Chen', 'avery')
    const { agent, token: agentToken } = await createAgentMember(t, adminCookie, { displayName: 'Ops Bot', username: 'ops_bot' })

    const boardId = (await api(t.app, adminCookie, '/api/boards', send('POST', { title: 'Bypass 6 Board', visibility: 'workspace' }))).data.id as string
    const inProgId = (await api(t.app, adminCookie, `/api/boards/${boardId}/lists`, send('POST', { title: 'In Progress' }))).data.id as string
    const doneId = (await api(t.app, adminCookie, `/api/boards/${boardId}/lists`, send('POST', { title: 'Done' }))).data.id as string
    const blockedId = (await api(t.app, adminCookie, `/api/boards/${boardId}/lists`, send('POST', { title: 'Blocked' }))).data.id as string

    const doneCardRes = await api(t.app, adminCookie, `/api/lists/${doneId}/cards`, send('POST', { title: 'Shipped Task' }))
    expect(doneCardRes.status).toBe(201)
    const doneCardId = doneCardRes.data.cards[0].id as string
    const blockedCardRes = await api(t.app, adminCookie, `/api/lists/${blockedId}/cards`, send('POST', { title: 'Stalled Task' }))
    expect(blockedCardRes.status).toBe(201)
    const blockedCardId = blockedCardRes.data.cards[0].id as string

    // Agent tries to move card OUT of Done -> In Progress -> 202 move_done_blocked
    const moveOutDone = await t.app.request(
      `http://localhost/api/cards/${doneCardId}/move`,
      send('POST', { listId: inProgId, index: 0 }, { authorization: `Bearer ${agentToken}` }),
    )
    expect(moveOutDone.status).toBe(202)
    const doneProp = await moveOutDone.json()
    expect(doneProp.pending_approval).toBe(true)
    expect(doneProp.action_type).toBe('move_done_blocked')

    // Agent tries to move card OUT of Blocked -> In Progress -> 202 move_done_blocked
    const moveOutBlocked = await t.app.request(
      `http://localhost/api/cards/${blockedCardId}/move`,
      send('POST', { listId: inProgId, index: 0 }, { authorization: `Bearer ${agentToken}` }),
    )
    expect(moveOutBlocked.status).toBe(202)
    expect((await moveOutBlocked.json()).action_type).toBe('move_done_blocked')

    // Human approves moveOutDone -> card moves AND card activity feed credits BOTH Ops Bot and the approving human
    const approveRes = await api(t.app, adminCookie, `/api/proposals/${doneProp.proposal_id}/approve`, send('POST', {}))
    expect(approveRes.status).toBe(200)

    const cardDetail = await api(t.app, adminCookie, `/api/cards/${doneCardId}`)
    expect(cardDetail.data.listId).toBe(inProgId)
    const moveActivity = (cardDetail.data.activity as Array<{ type: string; memberId: string | null; actorName: string | null; data: Record<string, unknown> }>)
      .find((a) => a.type === 'card_moved')
    expect(moveActivity).toBeTruthy()
    expect(moveActivity!.memberId).toBe(agent.id)
    expect(moveActivity!.actorName).toContain('Ops Bot')
    expect(moveActivity!.actorName).toContain('approved by')
    expect((moveActivity!.data.approvedBy as { id: string; name: string })?.name).toBeTruthy()
    expect(moveActivity!.data.proposalId).toBe(doneProp.proposal_id)
  })
})
