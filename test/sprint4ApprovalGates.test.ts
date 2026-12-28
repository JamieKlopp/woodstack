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
) {
  const res = await t.app.request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  const data = await res.json()
  return { status: res.status, data }
}

async function setupWorkspaceWithAgent(t: TestApp, policyMode: 'inherit' | 'custom' | 'all_writes' | 'trusted' = 'inherit') {
  const adminCookie = await asUser(t.app, t.password, 'Avery Chen', 'avery')
  const session = await api(t.app, adminCookie, '/api/session')
  const adminId = session.data.me.id as string

  const agRes = await api(
    t.app,
    adminCookie,
    '/api/admin/agents',
    send('POST', {
      name: 'Schedule Bot',
      role: 'member',
      agentMeta: {
        provider: 'Anthropic',
        model: 'claude-sonnet-4',
        ownerMemberId: adminId,
        approvalPolicy: { mode: policyMode },
      },
      mintToken: true,
      tokenName: 'schedule-bot-primary',
      tokenScopes: ['read', 'write'],
    }),
  )
  expect(agRes.status).toBe(201)
  const agentId = agRes.data.agent.member.id as string
  const agentToken = agRes.data.token as string

  const bCreate = await api(t.app, adminCookie, '/api/boards', send('POST', { title: 'Control Plane Board', visibility: 'workspace' }))
  expect(bCreate.status).toBe(201)
  const boardId = bCreate.data.id as string

  // Create a "Blocked" list in addition to default lists (To Do / Doing / Done)
  const blockedListRes = await api(t.app, adminCookie, `/api/boards/${boardId}/lists`, send('POST', { title: 'Blocked' }))
  expect(blockedListRes.status).toBe(201)
  const blockedListId = blockedListRes.data.id as string

  const snap = await api(t.app, adminCookie, `/api/boards/${boardId}`)
  const lists = snap.data.lists as Array<{ id: string; title: string }>
  const todoList = lists[0]
  const doneList = lists.find((l) => /done/i.test(l.title)) ?? lists[lists.length - 1]

  const c1Res = await api(
    t.app,
    adminCookie,
    `/api/lists/${todoList.id}/cards`,
    send('POST', { title: 'Launch Prep', startAt: '2027-03-01T00:00:00.000Z', dueAt: '2027-03-05T00:00:00.000Z' }),
  )
  const c2Res = await api(
    t.app,
    adminCookie,
    `/api/lists/${todoList.id}/cards`,
    send('POST', { title: 'Release Notes', startAt: '2027-03-06T00:00:00.000Z', dueAt: '2027-03-08T00:00:00.000Z' }),
  )
  const card1Id = (c1Res.data.cards?.[0]?.id ?? c1Res.data.card?.id ?? c1Res.data.id) as string
  const card2Id = (c2Res.data.cards?.[0]?.id ?? c2Res.data.card?.id ?? c2Res.data.id) as string

  return { adminCookie, adminId, agentId, agentToken, boardId, todoList, doneList, blockedListId, card1Id, card2Id }
}

describe('Sprint #4 — Agent Approval Gates + Audit Log Polish (Migration 24)', () => {
  it('migrates cleanly to schema version 24 with approval_policies, agent_proposals, and audit_log tables', () => {
    const t = makeApp()
    current = t
    expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(25)
    const tables = t.ctx.db
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('approval_policies', 'agent_proposals', 'audit_log')",
      )
      .map((r) => r.name)
      .sort()
    expect(tables).toEqual(['agent_proposals', 'approval_policies', 'audit_log'])
  })

  it('gates high-impact agent actions (schedule_shift, move_done_blocked, delete_card, bulk_update) via REST while humans pass through unblocked', async () => {
    const t = makeApp()
    current = t
    const { adminCookie, agentToken, boardId, doneList, blockedListId, card1Id, card2Id } = await setupWorkspaceWithAgent(t)

    // 1. Human can shift dates directly (200) without creating a proposal
    const humanShift = await api(
      t.app,
      adminCookie,
      `/api/cards/${card1Id}`,
      send('PATCH', { dueAt: '2027-03-06T00:00:00.000Z' }),
    )
    expect(humanShift.status).toBe(200)
    expect(humanShift.data.dueAt).toBe('2027-03-06T00:00:00.000Z')

    // 2. Agent date shift is gated -> 202 PendingApprovalResponse; card NOT mutated yet
    const agentShift = await t.app.request(
      `http://localhost/api/cards/${card1Id}`,
      send('PATCH', { dueAt: '2027-03-20T00:00:00.000Z' }, { authorization: `Bearer ${agentToken}` }),
    )
    expect(agentShift.status).toBe(202)
    const shiftBody = await agentShift.json()
    expect(shiftBody.pending_approval).toBe(true)
    expect(shiftBody.status).toBe('pending')
    expect(shiftBody.action_type).toBe('schedule_shift')
    expect(shiftBody.diff.before.dueAt).toBe('2027-03-06T00:00:00.000Z')
    expect(shiftBody.diff.after.dueAt).toBe('2027-03-20T00:00:00.000Z')

    // Verify card still has old due date
    const cardCheck = await api(t.app, adminCookie, `/api/cards/${card1Id}`)
    expect(cardCheck.data.dueAt).toBe('2027-03-06T00:00:00.000Z')

    // 3. Agent moving card into Done or Blocked is gated -> 202 move_done_blocked
    const agentMoveDone = await t.app.request(
      `http://localhost/api/cards/${card1Id}/move`,
      send('POST', { listId: doneList.id, index: 0 }, { authorization: `Bearer ${agentToken}` }),
    )
    expect(agentMoveDone.status).toBe(202)
    const moveDoneBody = await agentMoveDone.json()
    expect(moveDoneBody.action_type).toBe('move_done_blocked')

    const agentMoveBlocked = await t.app.request(
      `http://localhost/api/cards/${card2Id}/move`,
      send('POST', { listId: blockedListId, index: 0 }, { authorization: `Bearer ${agentToken}` }),
    )
    expect(agentMoveBlocked.status).toBe(202)
    expect((await agentMoveBlocked.json()).action_type).toBe('move_done_blocked')

    // 4. Agent deleting a card is gated -> 202 delete_card
    const agentDelete = await t.app.request(
      `http://localhost/api/cards/${card2Id}`,
      send('DELETE', undefined, { authorization: `Bearer ${agentToken}` }),
    )
    expect(agentDelete.status).toBe(202)
    expect((await agentDelete.json()).action_type).toBe('delete_card')

    // 5. Agent bulk update is gated -> 202 bulk_update
    const agentBulk = await t.app.request(
      `http://localhost/api/boards/${boardId}/cards/bulk`,
      send(
        'POST',
        {
          updates: [
            { cardId: card1Id, patch: { title: 'Bulk 1' } },
            { cardId: card2Id, patch: { title: 'Bulk 2' } },
          ],
        },
        { authorization: `Bearer ${agentToken}` },
      ),
    )
    expect(agentBulk.status).toBe(202)
    expect((await agentBulk.json()).action_type).toBe('bulk_update')

    // Pending proposals list reflects all 5 queued proposals
    const listRes = await api(t.app, adminCookie, `/api/boards/${boardId}/proposals?status=pending`)
    expect(listRes.status).toBe(200)
    expect(listRes.data.pendingCount).toBe(5)
  })

  it('blocks agent self-approval with 403 and supports human Approve, Reject, and Undo (including deleted card restore) with dual audit attribution', async () => {
    const t = makeApp()
    current = t
    const { adminCookie, adminId, agentId, agentToken, boardId, card1Id, card2Id } = await setupWorkspaceWithAgent(t)

    // Agent proposes schedule shift on card1 and delete on card2
    const shiftRes = await t.app.request(
      `http://localhost/api/cards/${card1Id}`,
      send('PATCH', { dueAt: '2027-04-01T00:00:00.000Z' }, { authorization: `Bearer ${agentToken}` }),
    )
    const shiftPropId = (await shiftRes.json()).proposal_id as string

    const delRes = await t.app.request(
      `http://localhost/api/cards/${card2Id}`,
      send('DELETE', undefined, { authorization: `Bearer ${agentToken}` }),
    )
    const delPropId = (await delRes.json()).proposal_id as string

    // Agent CANNOT approve, reject, or undo its own proposals (403)
    const selfApprove = await t.app.request(
      `http://localhost/api/proposals/${shiftPropId}/approve`,
      send('POST', { note: 'self' }, { authorization: `Bearer ${agentToken}` }),
    )
    expect(selfApprove.status).toBe(403)

    const selfReject = await t.app.request(
      `http://localhost/api/proposals/${shiftPropId}/reject`,
      send('POST', { note: 'self' }, { authorization: `Bearer ${agentToken}` }),
    )
    expect(selfReject.status).toBe(403)

    // Human rejects shift proposal -> card1 unchanged
    const rej = await api(t.app, adminCookie, `/api/proposals/${shiftPropId}/reject`, send('POST', { note: 'Too late' }))
    expect(rej.status).toBe(200)
    expect(rej.data.proposal.status).toBe('rejected')
    expect(rej.data.proposal.decidedByMemberId).toBe(adminId)
    expect(rej.data.proposal.decisionNote).toBe('Too late')
    const c1AfterRej = await api(t.app, adminCookie, `/api/cards/${card1Id}`)
    expect(c1AfterRej.data.dueAt).toBe('2027-03-05T00:00:00.000Z')

    // Human approves delete proposal -> card2 is deleted
    const appDel = await api(t.app, adminCookie, `/api/proposals/${delPropId}/approve`, send('POST', { note: 'Confirmed duplicate' }))
    expect(appDel.status).toBe(200)
    expect(appDel.data.proposal.status).toBe('approved')
    const c2Gone = await api(t.app, adminCookie, `/api/cards/${card2Id}`)
    expect(c2Gone.status).toBe(404)

    // Human undoes delete proposal -> card2 is restored cleanly!
    const undoDel = await api(t.app, adminCookie, `/api/proposals/${delPropId}/undo`, send('POST', { note: 'Actually needed' }))
    expect(undoDel.status).toBe(200)
    expect(undoDel.data.proposal.status).toBe('undone')
    expect(undoDel.data.proposal.undoneByMemberId).toBe(adminId)
    const c2Restored = await api(t.app, adminCookie, `/api/cards/${card2Id}`)
    expect(c2Restored.status).toBe(200)
    expect(c2Restored.data.title).toBe('Release Notes')

    // Audit log records dual attribution (agent actor + approving/rejecting/undoing human)
    const agentAudit = await api(t.app, adminCookie, `/api/audit-log?actor_type=agent&board_id=${boardId}`)
    expect(agentAudit.status).toBe(200)
    const approvedEntry = agentAudit.data.entries.find((e: any) => e.actionType === 'proposal.approved')
    expect(approvedEntry).toBeTruthy()
    expect(approvedEntry.actorMemberId).toBe(agentId)
    expect(approvedEntry.actorType).toBe('agent')
    expect(approvedEntry.approverMemberId).toBe(adminId)
    expect(approvedEntry.approverName).toBe('Avery Chen')

    const rejectedEntry = agentAudit.data.entries.find((e: any) => e.actionType === 'proposal.rejected')
    expect(rejectedEntry?.approverMemberId).toBe(adminId)

    const undoneEntry = agentAudit.data.entries.find((e: any) => e.actionType === 'proposal.undone')
    expect(undoneEntry?.approverMemberId).toBe(adminId)

    // Filterable audit log by actor_type=human excludes agent entries
    const humanAudit = await api(t.app, adminCookie, `/api/audit-log?actor_type=human&board_id=${boardId}`)
    expect(humanAudit.status).toBe(200)
    expect(humanAudit.data.entries.every((e: any) => e.actorType === 'human')).toBe(true)
  })

  it('respects workspace, board, and per-agent policy overrides (trusted vs all_writes vs custom)', async () => {
    const t = makeApp()
    current = t
    const { adminCookie, agentId, agentToken, boardId, card1Id } = await setupWorkspaceWithAgent(t, 'trusted')

    // Trusted agent can shift dates immediately without gating
    const trustedShift = await t.app.request(
      `http://localhost/api/cards/${card1Id}`,
      send('PATCH', { dueAt: '2027-03-11T00:00:00.000Z' }, { authorization: `Bearer ${agentToken}` }),
    )
    expect(trustedShift.status).toBe(200)

    // Switch agent to all_writes -> even a simple title change is gated!
    const patchPolicy = await api(
      t.app,
      adminCookie,
      `/api/admin/agents/${agentId}`,
      send('PATCH', { agentMeta: { approvalPolicy: { mode: 'all_writes' } } }),
    )
    expect(patchPolicy.status).toBe(200)

    const gatedTitle = await t.app.request(
      `http://localhost/api/cards/${card1Id}`,
      send('PATCH', { title: 'Renamed by Agent' }, { authorization: `Bearer ${agentToken}` }),
    )
    expect(gatedTitle.status).toBe(202)
    expect((await gatedTitle.json()).action_type).toBe('agent_write')

    // Switch agent back to inherit, and disable schedule_shift on this board via custom board policy
    await api(
      t.app,
      adminCookie,
      `/api/admin/agents/${agentId}`,
      send('PATCH', { agentMeta: { approvalPolicy: { mode: 'inherit' } } }),
    )
    const boardPol = await api(
      t.app,
      adminCookie,
      `/api/boards/${boardId}/approval-policy`,
      send('PUT', {
        mode: 'custom',
        gates: { schedule_shift: false, move_done_blocked: true, delete_card: true, bulk_update: true },
      }),
    )
    expect(boardPol.status).toBe(200)
    expect(boardPol.data.policy.effectiveGates.schedule_shift).toBe(false)

    const ungatedShift = await t.app.request(
      `http://localhost/api/cards/${card1Id}`,
      send('PATCH', { dueAt: '2027-03-15T00:00:00.000Z' }, { authorization: `Bearer ${agentToken}` }),
    )
    expect(ungatedShift.status).toBe(200)
  })

  it('exposes gated proposal responses and 4 new read-only MCP tools (37 total) over MCP 2026-07-28', async () => {
    const t = makeApp()
    current = t
    const { adminCookie, agentToken, boardId, doneList, card1Id } = await setupWorkspaceWithAgent(t)

    // tools/list returns 37 tools and includes the 4 new read-only approval/audit tools (and NO approve/reject tool)
    const listTools = await mcpCall(t, agentToken, 'tools/list', {}, 1)
    expect(listTools.status).toBe(200)
    const toolNames = (listTools.data.result.tools as Array<{ name: string }>).map((x) => x.name)
    expect(toolNames.length).toBe(37)
    expect(toolNames).toContain('list_proposals')
    expect(toolNames).toContain('get_proposal')
    expect(toolNames).toContain('get_approval_policy')
    expect(toolNames).toContain('list_audit_log')
    expect(toolNames).not.toContain('approve_proposal')
    expect(toolNames).not.toContain('reject_proposal')

    // Agent checks approval policy via MCP
    const polCall = await mcpCall(t, agentToken, 'tools/call', { name: 'get_approval_policy', arguments: { boardId } }, 2)
    expect(polCall.data.result.isError).not.toBe(true)
    expect(polCall.data.result.structuredContent.effectiveForCaller.gates.move_done_blocked).toBe(true)

    // Agent calls move_card to Done via MCP -> returns structured pending_approval payload
    const moveCall = await mcpCall(
      t,
      agentToken,
      'tools/call',
      { name: 'move_card', arguments: { cardId: card1Id, targetListId: doneList.id } },
      3,
    )
    expect(moveCall.data.result.isError).not.toBe(true)
    const pending = moveCall.data.result.structuredContent
    expect(pending.pending_approval).toBe(true)
    expect(pending.status).toBe('pending')
    expect(pending.action_type).toBe('move_done_blocked')
    const proposalId = pending.proposal_id as string

    // Agent inspects its queue via list_proposals and get_proposal
    const lpCall = await mcpCall(t, agentToken, 'tools/call', { name: 'list_proposals', arguments: { boardId, status: 'pending' } }, 4)
    expect(lpCall.data.result.structuredContent.pendingCount).toBe(1)

    // Human approves via REST, then agent checks get_proposal via MCP and sees approved + human reviewer
    const approved = await api(t.app, adminCookie, `/api/proposals/${proposalId}/approve`, send('POST', { note: 'LGTM' }))
    expect(approved.status).toBe(200)

    const gpCall = await mcpCall(t, agentToken, 'tools/call', { name: 'get_proposal', arguments: { proposalId } }, 5)
    expect(gpCall.data.result.structuredContent.proposal.status).toBe('approved')
    expect(gpCall.data.result.structuredContent.proposal.decidedByName).toBe('Avery Chen')
    expect(gpCall.data.result.structuredContent.proposal.decisionNote).toBe('LGTM')

    // Agent queries audit log via MCP
    const alCall = await mcpCall(
      t,
      agentToken,
      'tools/call',
      { name: 'list_audit_log', arguments: { boardId, actorType: 'agent', actionType: 'proposal.approved' } },
      6,
    )
    expect(alCall.data.result.structuredContent.entries.length).toBeGreaterThanOrEqual(1)
    expect(alCall.data.result.structuredContent.entries[0].approverName).toBe('Avery Chen')
  })
})
