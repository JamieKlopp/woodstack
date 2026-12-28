import { afterEach, describe, expect, it } from 'vitest'
import type { BusEvent } from '../src/server/events'
import { cardTimeBounds, isDateOnlyIso, snapMsToMinutes } from '../src/shared/schedule'
import { api as req, asUser, makeApp } from './helpers'

function json(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

function patchJson(body: unknown): RequestInit {
  return {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

async function mcpCall(
  t: ReturnType<typeof makeApp>,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  id = 1,
) {
  const res = await t.app.request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  return { status: res.status, data: await res.json() }
}

async function setupWorkspaceWithAgent(t: ReturnType<typeof makeApp>) {
  const adminCookie = await asUser(t.app, t.password, 'Jordan', 'jordan')

  // Create a dedicated board with a list and a card
  const boardRes = await req(t.app, adminCookie, '/api/boards', json({ title: 'Live Gantt Ops' }))
  expect(boardRes.status).toBe(201)
  const boardId = boardRes.data.id as string

  const snapRes = await req(t.app, adminCookie, `/api/boards/${boardId}`)
  expect(snapRes.status).toBe(200)
  const todoListId = snapRes.data.lists[0].id as string

  const cardRes = await req(
    t.app,
    adminCookie,
    `/api/lists/${todoListId}/cards`,
    json({
      title: 'Run OAuth 2.1 verification',
      startAt: '2026-12-27T14:15:00Z',
      dueAt: '2026-12-27T14:45:00Z',
    }),
  )
  expect(cardRes.status).toBe(201)
  const cardId = cardRes.data.cards[0].id as string

  // Create an agent member with read+write token
  const agentRes = await req(
    t.app,
    adminCookie,
    '/api/admin/agents',
    json({
      name: 'Build Runner Bot',
      username: 'build-runner-bot',
      role: 'member',
      mintToken: true,
      tokenName: 'build-runner-primary',
      tokenScopes: ['read', 'write'],
      agentMeta: { provider: 'xai', model: 'grok-code', description: 'CI & test runner agent' },
    }),
  )
  expect(agentRes.status).toBe(201)
  const agentId = agentRes.data.agent.member.id as string
  const agentToken = agentRes.data.token as string

  // Add agent to board
  const addMember = await req(
    t.app,
    adminCookie,
    `/api/boards/${boardId}/members`,
    json({ memberId: agentId, role: 'member' }),
  )
  expect(addMember.status).toBe(200)

  return { adminCookie, boardId, todoListId, cardId, agentId, agentToken }
}

let current: ReturnType<typeof makeApp> | null = null
afterEach(() => {
  current?.cleanup()
  current = null
})

describe('Live Machine-Speed Gantt: Sub-day ISO timestamps & Active-Work Presence', () => {
  it('computes continuous ms bounds for sub-day ISO timestamps while expanding YYYY-MM-DD cards to full local day', () => {
    expect(isDateOnlyIso('2026-12-27')).toBe(true)
    expect(isDateOnlyIso('2026-12-27T00:00:00.000Z')).toBe(true)
    expect(isDateOnlyIso('2026-12-27T14:30:00Z')).toBe(false)

    // Sub-day ISO card preserves exact 30-minute window
    const subDay = cardTimeBounds({
      startAt: '2026-12-27T14:15:00Z',
      dueAt: '2026-12-27T14:45:00Z',
    })
    expect(subDay).not.toBeNull()
    expect(subDay!.hasSubDayPrecision).toBe(true)
    expect(subDay!.endMs - subDay!.startMs).toBe(30 * 60_000)

    // Date-only card expands to full 24h local day so it never collapses to zero width at Hour/Minute zoom
    const dayOnly = cardTimeBounds({
      startAt: '2026-12-27T00:00:00.000Z',
      dueAt: '2026-12-27T00:00:00.000Z',
    })
    expect(dayOnly).not.toBeNull()
    expect(dayOnly!.hasSubDayPrecision).toBe(false)
    expect(dayOnly!.endMs - dayOnly!.startMs).toBe(86_400_000)

    // Snap helper snaps cleanly to 5-minute intervals
    const raw = Date.parse('2026-12-27T14:17:00Z')
    expect(new Date(snapMsToMinutes(raw, 5)).toISOString()).toBe('2026-12-27T14:15:00.000Z')
  })

  it('accepts full ISO timestamps and YYYY-MM-DD via REST (startAt/dueAt & startDate/dueDate) and MCP', async () => {
    const t = makeApp()
    current = t
    const { adminCookie, boardId, todoListId, cardId, agentToken } = await setupWorkspaceWithAgent(t)

    // Verify sub-day card created in setup preserved exact ISO timestamps
    const detail1 = await req(t.app, adminCookie, `/api/cards/${cardId}`)
    expect(detail1.status).toBe(200)
    expect(detail1.data.startAt).toBe('2026-12-27T14:15:00.000Z')
    expect(detail1.data.dueAt).toBe('2026-12-27T14:45:00.000Z')

    // PATCH with startDate/dueDate aliases using YYYY-MM-DD (backward-compatible)
    const patched = await req(
      t.app,
      adminCookie,
      `/api/cards/${cardId}`,
      patchJson({ startDate: '2026-12-28', dueDate: '2026-12-29' }),
    )
    expect(patched.status).toBe(200)
    expect(patched.data.startAt).toBe('2026-12-28T00:00:00.000Z')
    expect(patched.data.dueAt).toBe('2026-12-29T00:00:00.000Z')

    // MCP create_card with full ISO timestamps
    const mcpCreated = await mcpCall(
      t,
      agentToken,
      'tools/call',
      {
        name: 'create_card',
        arguments: {
          listId: todoListId,
          title: 'Sub-day MCP task',
          startDate: '2026-12-27T16:05:00Z',
          dueDate: '2026-12-27T16:25:00Z',
        },
      },
      2,
    )
    expect(mcpCreated.status).toBe(200)
    // Default approval gates are all enabled, so the agent create_card call queues a proposal; approve it as a human.
    const pendingCreate = JSON.parse(mcpCreated.data.result.content[0].text)
    expect(pendingCreate.pending_approval).toBe(true)
    const approveCreate = await req(t.app, adminCookie, '/api/proposals/' + pendingCreate.proposal_id + '/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(approveCreate.status).toBe(200)
    const snapCreated = await req(t.app, adminCookie, '/api/boards/' + boardId)
    const createdCard = (snapCreated.data.cards as { title: string; startAt: string; dueAt: string }[]).find(
      (c) => c.title === 'Sub-day MCP task',
    )!
    expect(createdCard.startAt).toBe('2026-12-27T16:05:00.000Z')
    expect(createdCard.dueAt).toBe('2026-12-27T16:25:00.000Z')
  })

  it('runs full Active-Work lifecycle via REST, includes sessions in BoardSnapshot, emits SSE events, and expires stale sessions', async () => {
    const t = makeApp()
    current = t
    const { adminCookie, boardId, cardId } = await setupWorkspaceWithAgent(t)

    const events: BusEvent[] = []
    const unsub = t.ctx.bus.subscribe((ev) => {
      if (ev.type === 'active_work') events.push(ev)
    })

    try {
      // 1. Start active work as human via REST
      const startRes = await req(
        t.app,
        adminCookie,
        `/api/cards/${cardId}/active-work`,
        json({ actionText: 'Reviewing Q3 schematic', ttlSeconds: 120 }),
      )
      expect(startRes.status).toBe(200)
      const s1 = startRes.data.activeWork
      expect(s1.actorType).toBe('human')
      expect(s1.actionText).toBe('Reviewing Q3 schematic')
      expect(s1.cardId).toBe(cardId)

      // 2. Heartbeat upsert preserves startedAt and updates actionText
      const beatRes = await req(
        t.app,
        adminCookie,
        `/api/cards/${cardId}/active-work`,
        json({ actionText: 'Annotating power rail', ttlSeconds: 120 }),
      )
      expect(beatRes.status).toBe(200)
      expect(beatRes.data.activeWork.id).toBe(s1.id)
      expect(beatRes.data.activeWork.startedAt).toBe(s1.startedAt)
      expect(beatRes.data.activeWork.actionText).toBe('Annotating power rail')

      // 3. GET /api/boards/:boardId/active-work and BoardSnapshot both return the live session
      const listRes = await req(t.app, adminCookie, `/api/boards/${boardId}/active-work`)
      expect(listRes.status).toBe(200)
      expect(listRes.data.activeWork).toHaveLength(1)
      expect(listRes.data.activeWork[0].actionText).toBe('Annotating power rail')

      const snapRes = await req(t.app, adminCookie, `/api/boards/${boardId}`)
      expect(snapRes.status).toBe(200)
      expect(snapRes.data.activeWork).toHaveLength(1)

      // 4. Automatic staleness expiry: backdate expires_at in SQLite and verify read filters it out
      t.ctx.db.run('UPDATE card_active_work SET expires_at = ? WHERE id = ?', [
        new Date(Date.now() - 5_000).toISOString(),
        s1.id,
      ])
      const afterExpire = await req(t.app, adminCookie, `/api/boards/${boardId}/active-work`)
      expect(afterExpire.status).toBe(200)
      expect(afterExpire.data.activeWork).toHaveLength(0)

      // 5. Restart and DELETE active work
      await req(
        t.app,
        adminCookie,
        `/api/cards/${cardId}/active-work`,
        json({ actionText: 'Final check' }),
      )
      const stopRes = await req(t.app, adminCookie, `/api/cards/${cardId}/active-work`, { method: 'DELETE' })
      expect(stopRes.status).toBe(200)
      expect(stopRes.data.stopped).toBe(true)

      const afterStop = await req(t.app, adminCookie, `/api/boards/${boardId}/active-work`)
      expect(afterStop.data.activeWork).toHaveLength(0)

      // Verify SSE active_work events were published for upsert and stop
      expect(events.some((e) => e.activeWorkAction === 'upsert' && e.cardId === cardId)).toBe(true)
      expect(events.some((e) => e.activeWorkAction === 'stop' && e.cardId === cardId)).toBe(true)
    } finally {
      unsub()
    }
  })

  it('exposes 3 active-work MCP tools (42 total) and NEVER blocks them under strict approval gates', async () => {
    const t = makeApp()
    current = t
    const { adminCookie, boardId, cardId, agentId, agentToken } = await setupWorkspaceWithAgent(t)

    // Enable ALL strict agent approval gates on the workspace!
    const policyRes = await req(
      t.app,
      adminCookie,
      '/api/admin/approval-policy',
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          gates: {
            scheduleChange: true,
            moveToDoneOrBlocked: true,
            deleteOrArchive: true,
            bulkUpdate: true,
          },
        }),
      },
    )
    expect(policyRes.status).toBe(200)

    // 1. Verify MCP tools/list returns 42 tools including the 3 new active-work tools
    const listTools = await mcpCall(t, agentToken, 'tools/list', {}, 1)
    expect(listTools.status).toBe(200)
    const names = (listTools.data.result.tools as Array<{ name: string }>).map((x) => x.name)
    expect(names).toHaveLength(42)
    expect(names).toContain('start_card_work')
    expect(names).toContain('update_card_work')
    expect(names).toContain('stop_card_work')

    // 2. Agent calls start_card_work — succeeds immediately without creating a pending proposal
    const started = await mcpCall(
      t,
      agentToken,
      'tools/call',
      {
        name: 'start_card_work',
        arguments: {
          card_id: cardId,
          action_text: 'Running OAuth 2.1 test suite',
          ttl_seconds: 180,
        },
      },
      2,
    )
    expect(started.status).toBe(200)
    expect(started.data.result.isError).not.toBe(true)
    const startPayload = JSON.parse(started.data.result.content[0].text)
    expect(startPayload.activeWork.actorType).toBe('agent')
    expect(startPayload.activeWork.actorMemberId).toBe(agentId)
    expect(startPayload.activeWork.actorName).toBe('Build Runner Bot')
    expect(startPayload.activeWork.actionText).toBe('Running OAuth 2.1 test suite')

    // 3. Agent calls update_card_work — updates actionText & refreshes heartbeat
    const updated = await mcpCall(
      t,
      agentToken,
      'tools/call',
      {
        name: 'update_card_work',
        arguments: {
          card_id: cardId,
          action_text: 'Building Android APK',
          ttl_seconds: 240,
        },
      },
      3,
    )
    expect(updated.status).toBe(200)
    const updatePayload = JSON.parse(updated.data.result.content[0].text)
    expect(updatePayload.activeWork.actionText).toBe('Building Android APK')
    expect(updatePayload.activeWork.id).toBe(startPayload.activeWork.id)

    // Confirm zero pending proposals were created for active-work telemetry
    const propsRes = await req(t.app, adminCookie, `/api/boards/${boardId}/proposals?status=pending`)
    expect(propsRes.status).toBe(200)
    expect(propsRes.data.proposals).toHaveLength(0)

    // 4. Agent calls stop_card_work — clears session cleanly
    const stopped = await mcpCall(
      t,
      agentToken,
      'tools/call',
      {
        name: 'stop_card_work',
        arguments: { card_id: cardId },
      },
      4,
    )
    expect(stopped.status).toBe(200)
    const stopPayload = JSON.parse(stopped.data.result.content[0].text)
    expect(stopPayload.stopped).toBe(true)

    const boardWork = await req(t.app, adminCookie, `/api/boards/${boardId}/active-work`)
    expect(boardWork.data.activeWork).toHaveLength(0)
  })
})
