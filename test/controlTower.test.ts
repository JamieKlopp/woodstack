import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import { setWebhookTransportForTests } from '../src/server/services/webhooks'
import type { BusEvent } from '../src/server/events'

let current: TestApp | null = null

afterEach(() => {
  setWebhookTransportForTests(null)
  current?.cleanup()
  current = null
})

const wait = (ms = 80) => new Promise((r) => setTimeout(r, ms))

async function createAgentWithToken(t: TestApp, admin: string, name: string, username: string) {
  const created = await api(
    t.app,
    admin,
    '/api/admin/agents',
    json({
      name,
      username,
      role: 'member',
      agentMeta: { provider: 'MCP', capabilities: ['QA'] },
    }),
  )
  expect(created.status).toBe(201)
  const agentId = created.data.agent.member.id as string
  const minted = await api(
    t.app,
    admin,
    '/api/admin/agents/' + agentId + '/tokens',
    json({ name: 'test-token', scopes: ['read', 'write'] }),
  )
  expect(minted.status).toBe(201)
  const token = minted.data.token as string
  return { agentId, token, username }
}

describe('Control Tower Home Screen & Live Comms (ATC Radio)', () => {
  it('aggregates cross-board active work, pending approval gates, overdue exceptions, board sectors, MCP fleet states, and audit tape', async () => {
    const t = (current = makeApp())
    const admin = await asUser(t.app, t.password, 'Admin Pilot', 'admin.pilot')

    // Enable schedule_shift approval gate at workspace level
    const pol = await api(
      t.app,
      admin,
      '/api/admin/approval-policy',
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          gates: { schedule_shift: true, move_done_blocked: true, delete_card: true, bulk_update: true },
        }),
      },
    )
    expect(pol.status).toBe(200)

    // Create 2 boards
    const b1 = (await api(t.app, admin, '/api/boards', json({ title: 'Mobile Shells', visibility: 'workspace', theme: 'coral-rose' }))).data
    const b2 = (await api(t.app, admin, '/api/boards', json({ title: 'Core Platform', visibility: 'workspace', theme: 'blueprint-cobalt' }))).data
    const snap1 = (await api(t.app, admin, '/api/boards/' + b1.id)).data
    const snap2 = (await api(t.app, admin, '/api/boards/' + b2.id)).data

    // Create cards: one active-work card on b1, one overdue card on b2
    const c1 = (await api(t.app, admin, '/api/lists/' + snap1.lists[0].id + '/cards', json({ title: 'Ship Android APK' }))).data.cards[0]
    const c2 = (await api(t.app, admin, '/api/lists/' + snap2.lists[0].id + '/cards', json({ title: 'Fix OAuth redirect' }))).data.cards[0]

    // Set c2 as overdue
    const pastIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
    await api(t.app, admin, '/api/cards/' + c2.id, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dueAt: pastIso }),
    })

    // Create 3 agents: one working, one waiting_gate, one idle
    const workingAgent = await createAgentWithToken(t, admin, 'Build Runner', 'build-runner')
    const gatedAgent = await createAgentWithToken(t, admin, 'Schedule Bot', 'schedule-bot')
    const idleAgent = await createAgentWithToken(t, admin, 'Idle Watcher', 'idle-watcher')

    // workingAgent starts active work on c1
    const awRes = await t.app.request('/api/cards/' + c1.id + '/active-work', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + workingAgent.token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ actionText: 'Compiling Android debug APK' }),
    })
    expect(awRes.status).toBe(200)

    // gatedAgent proposes a schedule shift on c2 -> creates pending approval gate
    const futureIso = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString()
    const propRes = await t.app.request('/api/cards/' + c2.id, {
      method: 'PATCH',
      headers: {
        authorization: 'Bearer ' + gatedAgent.token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ dueAt: futureIso }),
    })
    expect(propRes.status).toBe(202)
    const propData = (await propRes.json()) as { proposal_id: string }
    expect(propData.proposal_id).toBeTruthy()

    // Fetch GET /api/control-tower
    const ctRes = await api(t.app, admin, '/api/control-tower')
    expect(ctRes.status).toBe(200)
    const ct = ctRes.data

    expect(ct.serverTimeIso).toBeTruthy()
    expect(ct.telemetry.activeMcpCount).toBe(3)
    expect(ct.telemetry.pendingGatesCount).toBe(1)
    expect(ct.telemetry.activeWorkCount).toBe(1)
    expect(ct.telemetry.anomalyCount).toBeGreaterThanOrEqual(1)

    // Active Airspace contains both the live working strip and the gated card
    const strip1 = ct.activeWork.find((s: any) => s.cardId === c1.id)
    expect(strip1).toBeTruthy()
    expect(strip1.status).toBe('working')
    expect(strip1.actionText).toBe('Compiling Android debug APK')
    expect(strip1.boardTitle).toBe('Mobile Shells')

    const strip2 = ct.activeWork.find((s: any) => s.cardId === c2.id)
    expect(strip2).toBeTruthy()
    expect(strip2.status).toBe('waiting_gate')
    expect(strip2.gateId).toBe(propData.proposal_id)

    // Pending Gates has the before/after diff
    expect(ct.pendingGates).toHaveLength(1)
    expect(ct.pendingGates[0].id).toBe(propData.proposal_id)
    expect(ct.pendingGates[0].before).toBeTruthy()
    expect(ct.pendingGates[0].after).toBeTruthy()

    // Exceptions Radar has the overdue card
    expect(ct.exceptions.some((e: any) => e.cardId === c2.id && e.kind === 'overdue')).toBe(true)

    // Board Sectors has both boards with WIP counts
    expect(ct.sectors.map((s: any) => s.title).sort()).toEqual(['Core Platform', 'Mobile Shells'])
    expect(ct.sectors.every((s: any) => s.wip >= 1)).toBe(true)

    // MCP Agent Fleet reflects working / waiting_gate / idle states accurately
    const fWorking = ct.agentFleet.find((a: any) => a.memberId === workingAgent.agentId)
    const fGated = ct.agentFleet.find((a: any) => a.memberId === gatedAgent.agentId)
    const fIdle = ct.agentFleet.find((a: any) => a.memberId === idleAgent.agentId)
    expect(fWorking.state).toBe('working')
    expect(fWorking.activeCardId).toBe(c1.id)
    expect(fGated.state).toBe('waiting_gate')
    expect(fGated.pendingProposalId).toBe(propData.proposal_id)
    expect(fIdle.state).toBe('idle')

    // Audit tape recorded the proposal creation
    expect(ct.auditTape.some((e: any) => e.actionType === 'proposal.created')).toBe(true)

    // Pause an agent via POST /api/admin/agents/:id/pause
    const pauseRes = await api(t.app, admin, '/api/admin/agents/' + idleAgent.agentId + '/pause', json({ paused: true }))
    expect(pauseRes.status).toBe(200)
    expect(pauseRes.data.paused).toBe(true)
    const ctAfterPause = (await api(t.app, admin, '/api/control-tower')).data
    expect(ctAfterPause.agentFleet.find((a: any) => a.memberId === idleAgent.agentId).state).toBe('paused')
    expect(ctAfterPause.telemetry.activeMcpCount).toBe(2)
  })

  it('anchors Live Comms transmissions to card comments, fires mention.created webhooks, logs audit, and emits SSE events', async () => {
    const t = (current = makeApp())
    const admin = await asUser(t.app, t.password, 'Admin Pilot', 'admin.pilot')

    const receivedWebhooks: Array<{ event: string; body: any }> = []
    setWebhookTransportForTests({
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        receivedWebhooks.push({ event: headers['x-woodstack-event'], body: JSON.parse(String(init?.body ?? '{}')) })
        return { status: 200, ok: true }
      },
    })

    const busEvents: BusEvent[] = []
    const unsub = t.ctx.bus.subscribe((ev) => busEvents.push(ev))

    const board = (await api(t.app, admin, '/api/boards', json({ title: 'Flight Ops', visibility: 'workspace' }))).data
    const snap = (await api(t.app, admin, '/api/boards/' + board.id)).data
    const card = (await api(t.app, admin, '/api/lists/' + snap.lists[0].id + '/cards', json({ title: 'Verify telemetry' }))).data.cards[0]

    // Subscribe webhook to comment.created + mention.created
    const wh = await api(
      t.app,
      admin,
      '/api/boards/' + board.id + '/webhooks',
      json({
        name: 'Comms Wake Hook',
        url: 'https://hooks.example.com/comms',
        preset: 'generic',
        events: ['comment.created', 'mention.created'],
      }),
    )
    expect(wh.status).toBe(201)

    // Create agent and start active work on the card so directed comms auto-resolves cardId
    const agent = await createAgentWithToken(t, admin, 'Cursor Agent', 'cursor-agent')
    await t.app.request('/api/cards/' + card.id + '/active-work', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + agent.token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ actionText: 'Running integration suite' }),
    })

    // Send directed Live Comms transmission without explicit cardId (auto-scopes to active card!)
    const txRes = await api(
      t.app,
      admin,
      '/api/comms/transmissions',
      json({
        frequencyType: 'agent',
        targetAgentId: agent.agentId,
        text: 'Hold deploy until QA clears telemetry',
        mode: 'ptt',
      }),
    )
    expect(txRes.status).toBe(201)
    expect(txRes.data.transmission.cardId).toBe(card.id)
    expect(txRes.data.transmission.intentClass).toBe('deploy')
    expect(txRes.data.comment).toBeTruthy()
    expect(txRes.data.comment.body).toContain('@cursor-agent')
    expect(txRes.data.recipients).toEqual([agent.agentId])

    await wait(100)
    unsub()

    // Both comment.created and mention.created webhooks fired!
    const mentionHook = receivedWebhooks.find((w) => w.event === 'mention.created')
    expect(mentionHook).toBeTruthy()
    expect(mentionHook!.body.data.mentions).toContain('cursor-agent')
    expect(mentionHook!.body.data.cardId).toBe(card.id)

    // Audit log recorded comms.transmission and SSE emitted comms + audit events
    const auditRes = await api(t.app, admin, '/api/audit-log?action_type=comms.transmission')
    expect(auditRes.status).toBe(200)
    expect(auditRes.data.entries).toHaveLength(1)
    expect(auditRes.data.entries[0].summary).toContain('@cursor-agent')

    expect(busEvents.some((e) => e.type === 'comms' && (e.commsEvent as any)?.type === 'comms.tx')).toBe(true)
    expect(busEvents.some((e) => e.type === 'comms' && (e.commsEvent as any)?.type === 'comms.delivered')).toBe(true)
    expect(busEvents.some((e) => e.type === 'audit' && (e.auditEntry as any)?.actionType === 'comms.transmission')).toBe(true)
  })

  it('links consequential readbacks to pending AgentProposals as inline Readback Gates over SSE', async () => {
    const t = (current = makeApp())
    const admin = await asUser(t.app, t.password, 'Admin Pilot', 'admin.pilot')

    await api(t.app, admin, '/api/admin/approval-policy', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        gates: { schedule_shift: true, move_done_blocked: false, delete_card: false, bulk_update: false },
      }),
    })

    const board = (await api(t.app, admin, '/api/boards', json({ title: 'Release Board', visibility: 'workspace' }))).data
    const snap = (await api(t.app, admin, '/api/boards/' + board.id)).data
    const card = (await api(t.app, admin, '/api/lists/' + snap.lists[0].id + '/cards', json({ title: 'Cut v2.5' }))).data.cards[0]
    const agent = await createAgentWithToken(t, admin, 'Release Agent', 'release-agent')

    const propRes = await t.app.request('/api/cards/' + card.id, {
      method: 'PATCH',
      headers: {
        authorization: 'Bearer ' + agent.token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ dueAt: new Date(Date.now() + 86_400_000).toISOString() }),
    })
    expect(propRes.status).toBe(202)
    const { proposal_id: proposalId } = (await propRes.json()) as { proposal_id: string }

    const busEvents: BusEvent[] = []
    const unsub = t.ctx.bus.subscribe((ev) => busEvents.push(ev))

    // Agent posts a readback linked to that exact proposalId
    const rbRes = await t.app.request('/api/comms/readback', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + agent.token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        text: 'Readback: shifting Cut v2.5 due date by 1 day. Awaiting your approval.',
        intent: 'schedule_shift',
        proposalId,
      }),
    })
    expect(rbRes.status).toBe(201)
    const rbData = (await rbRes.json()) as any
    expect(rbData.transmission.direction).toBe('rx')
    expect(rbData.transmission.proposalId).toBe(proposalId)
    expect(rbData.proposal.id).toBe(proposalId)
    expect(rbData.proposal.status).toBe('pending')

    unsub()

    const rbEvent = busEvents.find((e) => e.type === 'comms' && (e.commsEvent as any)?.type === 'comms.readback')
    expect(rbEvent).toBeTruthy()
    expect((rbEvent!.commsEvent as any).proposalId).toBe(proposalId)
    expect((rbEvent!.commsEvent as any).proposal.id).toBe(proposalId)
  })
})
