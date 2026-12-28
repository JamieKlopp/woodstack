import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import { buildWorkloadGrid, shiftIsoByDays, startOfIsoWeek } from '../src/shared/workload'
import type { CardSummary, CustomFieldDef, List, Member } from '../src/shared/types'
import { assertSafePublicUrl, isPrivateIp, validateWebhookUrlSync } from '../src/server/security/ssrf'
import {
  formatWebhookPayload,
  setWebhookTransportForTests,
  signWebhookPayload,
  verifyWebhookSignature,
} from '../src/server/services/webhooks'
import { resetIntakeRateLimit } from '../src/server/services/intakeForms'

let current: TestApp | null = null

afterEach(() => {
  setWebhookTransportForTests(null)
  resetIntakeRateLimit()
  current?.cleanup()
  current = null
})

function send(method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }
}

function makeCard(id: string, num: number, extra: Partial<CardSummary> = {}): CardSummary {
  return {
    id,
    boardId: 'b1',
    listId: 'l1',
    number: num,
    title: `Card ${num}`,
    startAt: null,
    dueAt: null,
    dueComplete: false,
    parentCardId: null,
    percentComplete: 0,
    isMilestone: false,
    timelineOrder: num,
    archivedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    coverColor: null,
    miroUrl: null,
    cover: null,
    coverSize: 'compact',
    hasDescription: false,
    labelIds: [],
    memberIds: [],
    counts: { comments: 0, attachments: 0, checkItems: 0, checkItemsChecked: 0 },
    ...extra,
  }
}

const sampleMembers: Member[] = [
  { id: 'm1', username: 'alice', displayName: 'Alice Lin', initials: 'AL', color: '#2563eb', role: 'admin', email: 'alice@example.com', deactivated: false, status: 'active' },
  { id: 'm2', username: 'bob', displayName: 'Bob Patel', initials: 'BP', color: '#16a34a', role: 'member', email: 'bob@example.com', deactivated: false, status: 'active' },
]

const sampleLists: List[] = [
  { id: 'l1', boardId: 'b1', title: 'To Do', archivedAt: null, stage: 'todo', color: null, collapsed: false },
  { id: 'l2', boardId: 'b1', title: 'Archived', archivedAt: '2026-01-02T00:00:00.000Z', stage: null, color: null, collapsed: false },
]

// ============================================================================
// Feature 1: Resource Workload & Capacity View
// ============================================================================
describe('Sprint 2 Feature 1: Resource Workload & Capacity View', () => {
  it('groups cards by assignee + Unassigned across weekly buckets and detects overload', () => {
    const start = new Date('2026-05-04T00:00:00.000Z') // Monday
    const cards: CardSummary[] = [
      makeCard('c1', 1, { dueAt: '2026-05-05T17:00:00.000Z', memberIds: ['m1'] }),
      makeCard('c2', 2, { dueAt: '2026-05-06T17:00:00.000Z', memberIds: ['m1'] }),
      makeCard('c3', 3, { dueAt: '2026-05-07T17:00:00.000Z', memberIds: ['m1'] }),
      makeCard('c4', 4, { dueAt: '2026-05-08T17:00:00.000Z', memberIds: ['m1'] }), // 4 cards > capacity 3 => overloaded
      makeCard('c5', 5, { dueAt: '2026-05-12T17:00:00.000Z', memberIds: ['m2'] }), // week 2
      makeCard('c6', 6, { dueAt: '2026-05-06T17:00:00.000Z', memberIds: [] }), // Unassigned
      makeCard('c7', 7, { dueAt: null, startAt: null, memberIds: ['m2'] }), // Unscheduled
      makeCard('c8', 8, { dueAt: '2026-05-06T17:00:00.000Z', memberIds: ['m1'], archivedAt: '2026-05-01T00:00:00.000Z' }), // archived ignored
    ]

    const grid = buildWorkloadGrid({
      cards,
      lists: sampleLists,
      members: sampleMembers,
      startDate: start,
      weekCount: 4,
      unit: 'cards',
      capacityPerWeek: 3,
      now: start,
    })

    expect(grid.weeks).toHaveLength(4)
    expect(grid.weeks[0].start).toBe('2026-05-04')
    expect(grid.weeks[0].isCurrent).toBe(true)
    expect(grid.totalScheduledCards).toBe(6)
    expect(grid.unscheduledCards).toBe(1)
    expect(grid.overloadedCells).toBe(1)

    const alice = grid.rows.find((r) => r.memberId === 'm1')!
    expect(alice.cells[0].totalLoad).toBe(4)
    expect(alice.cells[0].status).toBe('overloaded')
    expect(alice.overloadedWeeks).toBe(1)

    const bob = grid.rows.find((r) => r.memberId === 'm2')!
    expect(bob.cells[1].totalLoad).toBe(1)
    expect(bob.cells[1].status).toBe('normal')

    const unassigned = grid.rows.find((r) => r.isUnassigned)!
    expect(unassigned.cells[0].totalLoad).toBe(1)
  })

  it('splits numeric custom field hours across multi-week start-to-due spans', () => {
    const start = new Date('2026-05-04T00:00:00.000Z')
    const effortField: CustomFieldDef = {
      id: 'cf_hrs',
      boardId: 'b1',
      name: 'Effort (hrs)',
      fieldType: 'number',
      options: [],
      position: 1,
      sourceId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    }
    const cards: CardSummary[] = [
      // Spans 2 weeks (May 4 -> May 15): 60 hrs => 30 hrs/week
      makeCard('c1', 1, {
        startAt: '2026-05-04T09:00:00.000Z',
        dueAt: '2026-05-15T17:00:00.000Z',
        memberIds: ['m1'],
        customValues: { cf_hrs: 60 },
      }),
      // Week 1 additional 16 hrs => total 46 hrs > 40 => overloaded
      makeCard('c2', 2, {
        dueAt: '2026-05-07T17:00:00.000Z',
        memberIds: ['m1'],
        customValues: { cf_hrs: 16 },
      }),
    ]

    const grid = buildWorkloadGrid({
      cards,
      lists: sampleLists,
      members: sampleMembers,
      customFields: [effortField],
      startDate: start,
      weekCount: 4,
      unit: 'cf_hrs',
      capacityPerWeek: 40,
      now: start,
    })

    expect(grid.unitLabel).toBe('Effort (hrs)')
    const alice = grid.rows.find((r) => r.memberId === 'm1')!
    expect(alice.cells[0].totalLoad).toBe(46)
    expect(alice.cells[0].status).toBe('overloaded')
    expect(alice.cells[1].totalLoad).toBe(30)
    expect(alice.cells[1].status).toBe('normal')
  })

  it('shifts ISO timestamps by +/-7 days and supports workload saved views', async () => {
    expect(shiftIsoByDays('2026-05-04T09:00:00.000Z', 7)).toBe('2026-05-11T09:00:00.000Z')
    expect(shiftIsoByDays('2026-05-11T09:00:00.000Z', -7)).toBe('2026-05-04T09:00:00.000Z')
    expect(startOfIsoWeek(new Date('2026-05-10T12:00:00.000Z')).toISOString()).toBe('2026-05-04T00:00:00.000Z')

    const t = (current = await makeApp())
    const admin = await asUser(t.app, t.password, 'Admin One', 'admin.one')
    const board = (await api(t.app, admin, '/api/boards', json({ title: 'Workload Board' }))).data
    const sv = await api(t.app, admin, `/api/boards/${board.id}/saved-views`, json({ name: 'Team Load', viewType: 'workload', filter: {} }))
    expect(sv.status).toBe(201)
    expect(sv.data.view.viewType).toBe('workload')
  })
})

// ============================================================================
// Feature 2: Outbound Webhooks & Integrations Panel (Migration 22)
// ============================================================================
describe('Sprint 2 Feature 2: Outbound Webhooks & SSRF Protection', () => {
  it('blocks loopback, RFC1918, link-local/metadata, IPv6 private, non-HTTPS, and DNS-rebinding SSRF targets', async () => {
    const blockedUrls = [
      'http://hooks.example.com/test', // non-HTTPS blocked in production
      'ftp://hooks.example.com/test',
      'file:///etc/passwd',
      'https://user:pass@hooks.example.com/test',
      'https://localhost/hook',
      'https://sub.localhost/hook',
      'https://127.0.0.1/hook',
      'https://127.0.0.2:8443/hook',
      'https://10.0.0.1/hook',
      'https://172.16.0.1/hook',
      'https://192.168.1.1/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/hook',
      'https://[fc00::1]/hook',
      'https://[fe80::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://0.0.0.0/hook',
    ]

    for (const url of blockedUrls) {
      expect(() => validateWebhookUrlSync(url), `Expected ${url} to be blocked`).toThrow()
    }

    expect(isPrivateIp('169.254.169.254')).toBe(true)
    expect(isPrivateIp('::ffff:169.254.169.254')).toBe(true)
    expect(isPrivateIp('93.184.216.34')).toBe(false)

    // DNS rebinding to internal IP must be rejected
    await expect(
      assertSafePublicUrl('https://rebind.example.com/hook', {
        lookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    ).rejects.toThrow(/blocked private or loopback/i)

    // Public DNS resolution succeeds
    const okUrl = await assertSafePublicUrl('https://hooks.example.com/hook', {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    expect(okUrl.hostname).toBe('hooks.example.com')
  })

  it('formats Slack, Teams, and Generic payloads and computes verifiable HMAC-SHA256 signatures', () => {
    const generic = formatWebhookPayload('generic', 'card.created', 'bd_1', '2026-05-04T12:00:00.000Z', { title: 'Ship v2' })
    expect(generic.event).toBe('card.created')
    expect(generic.boardId).toBe('bd_1')

    const slack = formatWebhookPayload('slack', 'card.completed', 'bd_1', '2026-05-04T12:00:00.000Z', { title: 'Ship v2', cardNumber: 7 })
    expect(typeof slack.text).toBe('string')
    expect(Array.isArray(slack.blocks)).toBe(true)

    const teams = formatWebhookPayload('teams', 'card.moved', 'bd_1', '2026-05-04T12:00:00.000Z', { title: 'Ship v2', fromList: 'To Do', toList: 'Done' })
    expect(teams['@type']).toBe('MessageCard')
    expect(String(teams.text)).toContain('To Do → Done')

    const raw = JSON.stringify(generic)
    const sig = signWebhookPayload('whsec_test_secret_123', '2026-05-04T12:00:00.000Z', raw)
    expect(sig.startsWith('sha256=')).toBe(true)
    expect(verifyWebhookSignature('whsec_test_secret_123', '2026-05-04T12:00:00.000Z', raw, sig)).toBe(true)
    expect(verifyWebhookSignature('whsec_wrong_secret', '2026-05-04T12:00:00.000Z', raw, sig)).toBe(false)
  })

  it('supports webhook CRUD, signed test delivery, delivery log, and fires on card create/move/complete/intake', async () => {
    const t = (current = await makeApp())
    expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(25)

    const admin = await asUser(t.app, t.password, 'Admin Webhook', 'admin.wh')
    const member = await asUser(t.app, t.password, 'Member Webhook', 'member.wh')
    const board = (await api(t.app, admin, '/api/boards', json({ title: 'Hooks Board', visibility: 'workspace' }))).data
    const snap = (await api(t.app, admin, `/api/boards/${board.id}`)).data
    const list1 = snap.lists[0]
    const list2 = snap.lists[1]

    // Non-admin member cannot create webhooks
    const denied = await api(
      t.app,
      member,
      `/api/boards/${board.id}/webhooks`,
      json({ name: 'Nope', url: 'https://hooks.example.com/nope', events: ['card.created'] }),
    )
    expect(denied.status).toBe(403)

    // SSRF target rejected on creation
    const ssrfRes = await api(
      t.app,
      admin,
      `/api/boards/${board.id}/webhooks`,
      json({ name: 'Bad', url: 'https://169.254.169.254/latest/meta-data/', events: ['card.created'] }),
    )
    expect(ssrfRes.status).toBe(400)

    // Create valid webhook
    const created = await api(
      t.app,
      admin,
      `/api/boards/${board.id}/webhooks`,
      json({
        name: 'Ops Generic',
        url: 'https://hooks.example.com/woodstack',
        preset: 'generic',
        events: ['card.created', 'card.moved', 'card.completed', 'intake.submitted'],
      }),
    )
    expect(created.status).toBe(201)
    expect(created.data.secret).toMatch(/^whsec_/)
    const whId = created.data.webhook.id as string
    const signingSecret = created.data.secret as string

    // Listing webhooks never returns plaintext secret
    const listed = await api(t.app, admin, `/api/boards/${board.id}/webhooks`)
    expect(listed.status).toBe(200)
    expect(listed.data.webhooks).toHaveLength(1)
    expect(listed.data.webhooks[0].hasSecret).toBe(true)
    expect(listed.data.webhooks[0].secret).toBeUndefined()

    // Inject mock transport for delivery verification
    const received: Array<{ url: string; headers: Record<string, string>; body: string }> = []
    setWebhookTransportForTests({
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (url, init) => {
        received.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: String(init?.body ?? ''),
        })
        return { status: 200, ok: true }
      },
    })

    // 1) Test delivery endpoint
    const testRes = await api(t.app, admin, `/api/boards/${board.id}/webhooks/${whId}/test`, send('POST'))
    expect(testRes.status).toBe(200)
    expect(testRes.data.delivery.ok).toBe(true)
    expect(testRes.data.delivery.statusCode).toBe(200)
    expect(received).toHaveLength(1)
    expect(received[0].headers['x-woodstack-event']).toBe('webhook.test')
    expect(
      verifyWebhookSignature(
        signingSecret,
        received[0].headers['x-woodstack-timestamp'],
        received[0].body,
        received[0].headers['x-woodstack-signature'],
      ),
    ).toBe(true)

    // 2) Card created, moved, completed -> fire webhooks asynchronously
    const card = (await api(t.app, admin, `/api/lists/${list1.id}/cards`, json({ title: 'Hook Test Card' }))).data.cards[0]
    await api(t.app, admin, `/api/cards/${card.id}/move`, json({ listId: list2.id, index: 0 }))
    await api(t.app, admin, `/api/cards/${card.id}`, send('PATCH', { dueComplete: true }))

    // 3) Public intake form submission -> fires intake.submitted
    const intake = await api(
      t.app,
      admin,
      `/api/boards/${board.id}/intake-form`,
      send('PUT', { enabled: true, targetListId: list1.id, title: 'Hook Intake', slug: 'hook-intake-test' }),
    )
    expect(intake.status).toBe(200)
    const pubSub = await api(t.app, '', '/api/public/intake/hook-intake-test', json({ title: 'External Ticket' }))
    expect(pubSub.status).toBe(201)

    // Wait briefly for fire-and-forget async deliveries
    await new Promise((r) => setTimeout(r, 60))

    const eventsReceived = received.map((r) => r.headers['x-woodstack-event'])
    expect(eventsReceived).toContain('card.created')
    expect(eventsReceived).toContain('card.moved')
    expect(eventsReceived).toContain('card.completed')
    expect(eventsReceived).toContain('intake.submitted')

    // Delivery log recorded all attempts
    const logRes = await api(t.app, admin, `/api/boards/${board.id}/webhooks/${whId}/deliveries`)
    expect(logRes.status).toBe(200)
    expect(logRes.data.deliveries.length).toBeGreaterThanOrEqual(5)

    // Delete webhook
    const delRes = await api(t.app, admin, `/api/boards/${board.id}/webhooks/${whId}`, send('DELETE'))
    expect(delRes.status).toBe(200)
    const afterDel = await api(t.app, admin, `/api/boards/${board.id}/webhooks`)
    expect(afterDel.data.webhooks).toHaveLength(0)
  })
})

// ============================================================================
// Feature 3: Per-Member Accounts & RBAC (admin / member / viewer)
// ============================================================================
describe('Sprint 2 Feature 3: Per-Member Accounts & RBAC', () => {
  it('supports email+password login, password changes, workspace-password fallback, and strict viewer/member/admin RBAC', async () => {
    const t = (current = await makeApp())
    const adminCookie = await asUser(t.app, t.password, 'Chief Admin', 'chief.admin')
    const memberCookie = await asUser(t.app, t.password, 'Regular Member', 'reg.member')
    const viewerCookie = await asUser(t.app, t.password, 'Read Viewer', 'read.viewer')

    const session = (await api(t.app, adminCookie, '/api/session')).data
    const adminMember = session.members.find((m: any) => m.username === 'chief.admin')
    const regularMember = session.members.find((m: any) => m.username === 'reg.member')
    const viewerMember = session.members.find((m: any) => m.username === 'read.viewer')

    // Admin sets viewer role, email, and personal password via PATCH /api/admin/members/:id
    const setViewer = await api(
      t.app,
      adminCookie,
      `/api/admin/members/${viewerMember.id}`,
      send('PATCH', { role: 'viewer', email: 'viewer@company.com', password: 'ViewerPass123!' }),
    )
    expect(setViewer.status).toBe(200)
    expect(setViewer.data.role).toBe('viewer')
    expect(setViewer.data.email).toBe('viewer@company.com')

    // Admin sets member email and password via POST /api/admin/members/:id/password
    await api(t.app, adminCookie, `/api/admin/members/${regularMember.id}`, send('PATCH', { email: 'member@company.com' }))
    const shortPw = await api(t.app, adminCookie, `/api/admin/members/${regularMember.id}/password`, json({ password: 'short' }))
    expect(shortPw.status).toBe(400)
    const setMemberPw = await api(
      t.app,
      adminCookie,
      `/api/admin/members/${regularMember.id}/password`,
      json({ password: 'MemberPass123!' }),
    )
    expect(setMemberPw.status).toBe(200)

    // Cannot demote the last active admin
    const demoteLast = await api(
      t.app,
      adminCookie,
      `/api/admin/members/${adminMember.id}`,
      send('PATCH', { role: 'member' }),
    )
    expect(demoteLast.status).toBe(400)

    // Wrong password rejected (and shared workspace password rejected once personal password is set!)
    const badPw = await api(t.app, '', '/api/auth/login', json({ email: 'viewer@company.com', password: 'WrongPassword!' }))
    expect(badPw.status).toBe(401)
    const sharedPwBlocked = await api(t.app, '', '/api/auth/login', json({ email: 'viewer@company.com', password: t.password }))
    expect(sharedPwBlocked.status).toBe(401)

    // Email + password login succeeds for viewer
    const viewerLogin = await t.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'viewer@company.com', password: 'ViewerPass123!' }),
    })
    expect(viewerLogin.status).toBe(200)
    const viewerAuthCookie = viewerLogin.headers.get('set-cookie')!.split(';')[0]

    // GET /api/auth/me exposes role & email
    const meRes = await api(t.app, viewerAuthCookie, '/api/auth/me')
    expect(meRes.status).toBe(200)
    expect(meRes.data.role).toBe('viewer')
    expect(meRes.data.email).toBe('viewer@company.com')

    // Viewer can change their own password
    const chPw = await api(
      t.app,
      viewerAuthCookie,
      '/api/auth/change-password',
      json({ currentPassword: 'ViewerPass123!', newPassword: 'ViewerPass456!' }),
    )
    expect(chPw.status).toBe(200)
    const relogin = await api(t.app, '', '/api/auth/login', json({ email: 'viewer@company.com', password: 'ViewerPass456!' }))
    expect(relogin.status).toBe(200)

    // Backward compatibility: workspace-password login still works for legacy admin without personal password
    const legacyLogin = await api(t.app, '', '/api/auth/login', json({ password: t.password }))
    expect(legacyLogin.status).toBe(200)

    // Setup a workspace board + card as admin
    const board = (await api(t.app, adminCookie, '/api/boards', json({ title: 'RBAC Board', visibility: 'workspace' }))).data
    const snap = (await api(t.app, adminCookie, `/api/boards/${board.id}`)).data
    const listId = snap.lists[0].id
    const card = (await api(t.app, adminCookie, `/api/lists/${listId}/cards`, json({ title: 'Existing Card' }))).data.cards[0]

    // ---- VIEWER RBAC: 200 on reads, 403 on ALL mutating routes ----
    expect((await api(t.app, viewerAuthCookie, '/api/boards')).status).toBe(200)
    expect((await api(t.app, viewerAuthCookie, `/api/boards/${board.id}`)).status).toBe(200)
    expect((await api(t.app, viewerAuthCookie, '/api/boards', json({ title: 'Blocked Board' }))).status).toBe(403)
    expect((await api(t.app, viewerAuthCookie, `/api/boards/${board.id}/lists`, json({ title: 'Blocked List' }))).status).toBe(403)
    expect((await api(t.app, viewerAuthCookie, `/api/lists/${listId}/cards`, json({ title: 'Blocked Card' }))).status).toBe(403)
    expect((await api(t.app, viewerAuthCookie, `/api/cards/${card.id}`, send('PATCH', { title: 'Nope' }))).status).toBe(403)
    expect((await api(t.app, viewerAuthCookie, `/api/cards/${card.id}/comments`, json({ body: 'Nope' }))).status).toBe(403)
    expect((await api(t.app, viewerAuthCookie, '/api/themes/custom', json({ name: 'Nope', tokens: {} }))).status).toBe(403)
    expect((await api(t.app, viewerAuthCookie, '/api/admin/users')).status).toBe(403)

    // ---- MEMBER RBAC: 200 on card edits, 403 on admin routes ----
    const memberLogin = await t.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'member@company.com', password: 'MemberPass123!' }),
    })
    expect(memberLogin.status).toBe(200)
    const memberAuthCookie = memberLogin.headers.get('set-cookie')!.split(';')[0]

    expect((await api(t.app, memberAuthCookie, `/api/lists/${listId}/cards`, json({ title: 'Member Card' }))).status).toBe(201)
    expect((await api(t.app, memberAuthCookie, `/api/cards/${card.id}`, send('PATCH', { title: 'Updated by Member' }))).status).toBe(200)
    expect((await api(t.app, memberAuthCookie, '/api/admin/users')).status).toBe(403)
    expect((await api(t.app, memberAuthCookie, `/api/admin/members/${viewerMember.id}`, send('PATCH', { role: 'admin' }))).status).toBe(403)
    expect((await api(t.app, memberAuthCookie, `/api/admin/members/${viewerMember.id}/password`, json({ password: 'HackPass123!' }))).status).toBe(403)
    expect(
      (await api(t.app, memberAuthCookie, `/api/boards/${board.id}/webhooks`, json({ name: 'No', url: 'https://hooks.example.com/a', events: ['card.created'] }))).status,
    ).toBe(403)

    // ---- ADMIN RBAC: 200 on all ----
    expect((await api(t.app, adminCookie, '/api/admin/users')).status).toBe(200)
    void memberCookie
    void viewerCookie
  })
})
