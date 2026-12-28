import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import { buildTimelineTree, computeCriticalPath, computeSummaryRollups, dayKeyToIso } from '../src/shared/cpm'
import { buildTableGroups, computeCompletePct, summarizeCustomColumn } from '../src/shared/tableGrouping'
import type { CardDependency, CardSummary, CustomFieldDef, Label, List, Member } from '../src/shared/types'
import { parsePromptToRuleDeterministic } from '../src/server/services/rules'
import { formatImportedBoardTitle } from '../src/server/importers/title'
import { jiraAdapter } from '../src/server/importers/jira'
import { smartsheetAdapter } from '../src/server/importers/smartsheet'
import { resetIntakeRateLimit } from '../src/server/services/intakeForms'

let current: TestApp | null = null

afterEach(() => {
  current?.cleanup()
  current = null
  resetIntakeRateLimit()
})

function makeCard(id: string, num: number, startDay: string, endDay: string, extra: Partial<CardSummary> = {}): CardSummary {
  return {
    id,
    boardId: 'b1',
    listId: 'l1',
    number: num,
    title: `Task ${num}`,
    startAt: dayKeyToIso(startDay, 9),
    dueAt: dayKeyToIso(endDay, 17),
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

function makeDep(
  id: string,
  pred: string,
  succ: string,
  depType: CardDependency['depType'] = 'FS',
  lagDays = 0,
): CardDependency {
  return {
    id,
    boardId: 'b1',
    predecessorCardId: pred,
    successorCardId: succ,
    depType,
    lagDays,
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

describe('Sprint 1 Bug Fix 1: Critical Path Method (CPM)', () => {
  it('computes the full driving chain across a 14-card board with 12 FS/SS dependencies + lag and calendar gaps', () => {
    // 10-task primary chain (c1..c10) with weekend/buffer gaps between scheduled dates,
    // plus a shorter 4-task parallel branch (c11..c14)
    const cards: CardSummary[] = [
      makeCard('c1', 1, '2027-02-01', '2027-02-03'), // 3d
      makeCard('c2', 2, '2027-02-06', '2027-02-09'), // 4d (gap of 2d in calendar)
      makeCard('c3', 3, '2027-02-12', '2027-02-14'), // 3d
      makeCard('c4', 4, '2027-02-15', '2027-02-18'), // 4d (SS+1 from c3)
      makeCard('c5', 5, '2027-02-22', '2027-02-25'), // 4d
      makeCard('c6', 6, '2027-03-01', '2027-03-05'), // 5d
      makeCard('c7', 7, '2027-03-08', '2027-03-10'), // 3d
      makeCard('c8', 8, '2027-03-15', '2027-03-19'), // 5d
      makeCard('c9', 9, '2027-03-22', '2027-03-24'), // 3d
      makeCard('c10', 10, '2027-03-29', '2027-04-02'), // 5d
      // Shorter parallel branch off c1 -> c11 -> c12 -> c13 -> c14 (total 8d)
      makeCard('c11', 11, '2027-02-04', '2027-02-05'), // 2d
      makeCard('c12', 12, '2027-02-06', '2027-02-07'), // 2d
      makeCard('c13', 13, '2027-02-08', '2027-02-09'), // 2d
      makeCard('c14', 14, '2027-02-10', '2027-02-11'), // 2d
    ]

    const deps: CardDependency[] = [
      makeDep('d1', 'c1', 'c2', 'FS', 1),
      makeDep('d2', 'c2', 'c3', 'FS', 0),
      makeDep('d3', 'c3', 'c4', 'SS', 1),
      makeDep('d4', 'c4', 'c5', 'FS', 2),
      makeDep('d5', 'c5', 'c6', 'FS', 0),
      makeDep('d6', 'c6', 'c7', 'FS', 1),
      makeDep('d7', 'c7', 'c8', 'FS', 0),
      makeDep('d8', 'c8', 'c9', 'FS', 0),
      makeDep('d9', 'c9', 'c10', 'FS', 2),
      // Parallel non-critical branch (3 links = 12 total deps)
      makeDep('d10', 'c1', 'c11', 'FS', 0),
      makeDep('d11', 'c11', 'c12', 'FS', 0),
      makeDep('d12', 'c12', 'c13', 'FS', 0),
    ]

    const rows = buildTimelineTree(cards)
    const rollups = computeSummaryRollups(rows)
    const cpm = computeCriticalPath(rows, rollups, deps)

    // Full driving chain c1..c10 must all be critical (10 tasks, NOT 1!)
    for (let i = 1; i <= 10; i++) {
      expect(cpm.criticalTaskIds.has(`c${i}`), `c${i} should be critical`).toBe(true)
      expect(cpm.tasks.get(`c${i}`)?.totalFloat).toBe(0)
    }
    // Parallel branch must have positive float and not be critical
    for (let i = 11; i <= 14; i++) {
      expect(cpm.criticalTaskIds.has(`c${i}`)).toBe(false)
      expect((cpm.tasks.get(`c${i}`)?.totalFloat ?? 0) > 0).toBe(true)
    }
    // All 9 driving links are critical; parallel branch links are not
    for (let i = 1; i <= 9; i++) {
      expect(cpm.criticalDepIds.has(`d${i}`)).toBe(true)
    }
    expect(cpm.criticalDepIds.has('d10')).toBe(false)
  })

  it('supports FF, SF, negative lag (lead), and handles cycles safely without NaN', () => {
    const cards = [
      makeCard('a', 1, '2027-03-01', '2027-03-05'), // 5d
      makeCard('b', 2, '2027-03-04', '2027-03-08'), // 5d
      makeCard('c', 3, '2027-03-09', '2027-03-11'), // 3d
    ]
    const deps = [
      makeDep('d1', 'a', 'b', 'FS', -2), // lead time -2d -> b starts at 3, finishes at 8
      makeDep('d2', 'b', 'c', 'FF', 2),  // c finishes at 10 -> starts at 7
    ]
    const rows = buildTimelineTree(cards)
    const cpm = computeCriticalPath(rows, computeSummaryRollups(rows), deps)
    expect(cpm.criticalTaskIds.has('a')).toBe(true)
    expect(cpm.criticalTaskIds.has('b')).toBe(true)
    expect(cpm.criticalTaskIds.has('c')).toBe(true)
    expect(cpm.projectDurationDays).toBe(10)

    // Cycle safety: a -> b -> c -> a should not throw or produce NaN
    const cyclicCpm = computeCriticalPath(rows, computeSummaryRollups(rows), [...deps, makeDep('d3', 'c', 'a', 'SF', 0)])
    for (const t of cyclicCpm.tasks.values()) {
      expect(Number.isFinite(t.earlyStart)).toBe(true)
      expect(Number.isFinite(t.totalFloat)).toBe(true)
    }
  })
})

describe('Sprint 1 Bug Fix 2: Prompt-to-Rule deterministic parser', () => {
  it('maps add label, assign, move, set field, and mark complete accurately', () => {
    const r1 = parsePromptToRuleDeterministic('When a card moves to Rollout, add the label Release')
    expect(r1.triggerType).toBe('card_moved')
    expect(r1.condition.listName).toBe('Rollout')
    expect(r1.actionType).toBe('add_label')
    expect(r1.action.labelName).toBe('Release')

    const r2 = parsePromptToRuleDeterministic('When a new card is created, tag it with Urgent')
    expect(r2.triggerType).toBe('card_created')
    expect(r2.actionType).toBe('add_label')
    expect(r2.action.labelName).toBe('Urgent')

    const r3 = parsePromptToRuleDeterministic('When a card moves to Review, assign the card to @alex')
    expect(r3.actionType).toBe('assign_member')
    expect(r3.action.memberName).toBe('alex')

    const r4 = parsePromptToRuleDeterministic('When a card is created, move it to Triage')
    expect(r4.actionType).toBe('move_to_list')
    expect(r4.action.listName).toBe('Triage')

    const r5 = parsePromptToRuleDeterministic('When a card moves to QA, set Priority to High')
    expect(r5.actionType).toBe('set_custom_field')
    expect(r5.action.fieldName).toBe('Priority')
    expect(r5.action.fieldValue).toBe('High')

    const r6 = parsePromptToRuleDeterministic('When a card moves to Done, mark complete')
    expect(r6.actionType).toBe('set_due_complete')
    expect(r6.action.dueComplete).toBe(true)

    const r7 = parsePromptToRuleDeterministic('When a card moves to Backlog, mark incomplete')
    expect(r7.actionType).toBe('set_due_complete')
    expect(r7.action.dueComplete).toBe(false)
  })
})

describe('Sprint 1 Bug Fix 3: Schedule Repair on-track guard', () => {
  it('returns onTrack: true with empty options when future schedule has zero slip', async () => {
    const t = makeApp()
    current = t
    const admin = await asUser(t.app, t.password, 'Admin')
    const board = (await api(t.app, admin, '/api/boards', json({ title: '2027 Launch' }))).data
    const list = (await api(t.app, admin, `/api/boards/${board.id}/lists`, json({ title: 'Plan' }))).data

    const c1 = (
      await api(
        t.app,
        admin,
        `/api/lists/${list.id}/cards`,
        json({ title: 'Future A', startAt: '2027-06-01T09:00:00.000Z', dueAt: '2027-06-05T17:00:00.000Z' }),
      )
    ).data.cards[0]
    const c2 = (
      await api(
        t.app,
        admin,
        `/api/lists/${list.id}/cards`,
        json({ title: 'Future B', startAt: '2027-06-06T09:00:00.000Z', dueAt: '2027-06-10T17:00:00.000Z' }),
      )
    ).data.cards[0]
    await api(
      t.app,
      admin,
      `/api/boards/${board.id}/dependencies`,
      json({ predecessorCardId: c1.id, successorCardId: c2.id, depType: 'FS', lagDays: 0 }),
    )
    const baseline = (await api(t.app, admin, `/api/boards/${board.id}/baselines`, json({ name: 'B1' }))).data.baseline

    // On-track check
    const onTrackRes = await api(
      t.app,
      admin,
      `/api/boards/${board.id}/ai/schedule-repair`,
      json({ baselineId: baseline.id }),
    )
    expect(onTrackRes.status).toBe(200)
    expect(onTrackRes.data.onTrack).toBe(true)
    expect(onTrackRes.data.impactDays).toBe(0)
    expect(onTrackRes.data.options).toEqual([])
    expect(onTrackRes.data.summary.toLowerCase()).toContain('on track')

    // Now slip Future B by 5 days past baseline -> should propose recovery options
    await api(
      t.app,
      admin,
      `/api/cards/${c2.id}`,
      { ...json({ dueAt: '2027-06-15T17:00:00.000Z' }), method: 'PATCH' },
    )
    const slippedRes = await api(
      t.app,
      admin,
      `/api/boards/${board.id}/ai/schedule-repair`,
      json({ baselineId: baseline.id }),
    )
    expect(slippedRes.status).toBe(200)
    expect(slippedRes.data.onTrack).toBe(false)
    expect(slippedRes.data.impactDays).toBe(5)
    expect(slippedRes.data.options.length).toBeGreaterThan(0)
  })
})

describe('Sprint 1 Bug Fix 4 & 5: CSV/XLSX Title Case naming & /healthz app name', () => {
  it('formats raw lowercase/uppercase filenames into clean Title Case while preserving mixed-case names', () => {
    expect(formatImportedBoardTitle('nova-jira-migration.csv')).toBe('Nova Jira Migration')
    expect(formatImportedBoardTitle('q1_product_launch.xlsx')).toBe('Q1 Product Launch')
    expect(formatImportedBoardTitle('marketing-Grid view.csv')).toBe('Marketing')
    expect(formatImportedBoardTitle('Q2_API_ROADMAP.csv')).toBe('Q2 API Roadmap')
    expect(formatImportedBoardTitle('iOS App Launch.csv')).toBe('iOS App Launch')
    expect(formatImportedBoardTitle('')).toBe('Imported Board')

    const jiraBundle = jiraAdapter.normalize('Issue key,Summary,Status\nPROJ-1,Ship v1,To Do\n', {
      filename: 'nova-jira-migration.csv',
    })
    expect(jiraBundle.boards[0].name).toBe('Nova Jira Migration')

    const ssBundle = smartsheetAdapter.normalize('Task Name,Start Date,End Date,Status\nKickoff,2027-01-01,2027-01-05,In Progress\n', {
      filename: 'nova_smartsheet_migration.csv',
    })
    expect(ssBundle.boards[0].name).toBe('Nova Smartsheet Migration')
  })

  it('returns app: "woodstack" on /healthz', async () => {
    const t = makeApp()
    current = t
    const res = await t.app.request('/healthz')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; app: string }
    expect(body.ok).toBe(true)
    expect(body.app).toBe('woodstack')
  })
})

describe('Sprint 1 Feature 6: Public Board Intake Forms (Migration 21)', () => {
  it('supports admin config, disabled 404, zero data leakage, public submission with custom fields + rules, XSS safety, and 429 rate limiting', async () => {
    const t = makeApp({ TRUST_PROXY: 'true' })
    current = t
    expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(26)

    const admin = await asUser(t.app, t.password, 'Admin')
    const member = await asUser(t.app, t.password, 'RegularMember')
    const board = (await api(t.app, admin, '/api/boards', json({ title: 'Customer Requests' }))).data
    const list = (await api(t.app, admin, `/api/boards/${board.id}/lists`, json({ title: 'Inbox' }))).data

    // Create two custom fields: one exposed on form, one kept private
    const priorityField = (
      await api(
        t.app,
        admin,
        `/api/boards/${board.id}/custom-fields`,
        json({ name: 'Priority', fieldType: 'select', options: ['Low', 'High'] }),
      )
    ).data
    const secretField = (
      await api(
        t.app,
        admin,
        `/api/boards/${board.id}/custom-fields`,
        json({ name: 'Internal Margin', fieldType: 'number' }),
      )
    ).data

    // Create a local card_created rule to verify intake submissions trigger automations
    await api(
      t.app,
      admin,
      `/api/boards/${board.id}/rules`,
      json({
        name: 'Tag incoming requests',
        triggerType: 'card_created',
        actionType: 'add_label',
        action: { labelName: 'Intake' },
      }),
    )

    // Non-admin cannot configure intake form
    const forbiddenRes = await api(t.app, member, `/api/boards/${board.id}/intake-form`)
    expect(forbiddenRes.status).toBe(403)

    // Admin fetches default config (disabled)
    const defRes = await api(t.app, admin, `/api/boards/${board.id}/intake-form`)
    expect(defRes.status).toBe(200)
    expect(defRes.data.form.enabled).toBe(false)

    // Disabled form returns 404 publicly
    const disabledGet = await t.app.request(`/api/public/intake/${defRes.data.form.slug}`)
    expect(disabledGet.status).toBe(404)

    // Admin enables form with custom slug & only Priority field exposed
    const putRes = await api(
      t.app,
      admin,
      `/api/boards/${board.id}/intake-form`,
      { ...json({
        enabled: true,
        slug: 'customer-intake',
        targetListId: list.id,
        title: 'Submit a Request',
        description: 'Tell us what you need.',
        allowDueDate: true,
        fieldIds: [priorityField.id],
      }), method: 'PUT' },
    )
    expect(putRes.status).toBe(200)
    expect(putRes.data.form.enabled).toBe(true)
    expect(putRes.data.form.slug).toBe('customer-intake')

    // Verify admin_audit_log recorded the update
    const audit = t.ctx.db.get<{ action: string }>(
      "SELECT action FROM admin_audit_log WHERE action = 'intake_form.updated' AND target_id = ?",
      [board.id],
    )
    expect(audit?.action).toBe('intake_form.updated')

    // Public GET returns ONLY public metadata (no boardId, cards, members, or unexposed fields)
    const pubGet = await t.app.request('/api/public/intake/customer-intake')
    expect(pubGet.status).toBe(200)
    const pubBody = (await pubGet.json()) as { form: Record<string, unknown> }
    expect(pubBody.form.title).toBe('Submit a Request')
    expect(pubBody.form.boardId).toBeUndefined()
    expect(pubBody.form.cards).toBeUndefined()
    expect(pubBody.form.members).toBeUndefined()
    expect(pubBody.form.fields).toHaveLength(1)

    // Public POST creates card, stores plain text safely, ignores unexposed custom field, fires card_created rule
    const xssTitle = '<script>alert(1)</script> Need SSO\u0000'
    const pubPost = await t.app.request('/api/public/intake/customer-intake', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
      body: JSON.stringify({
        title: xssTitle,
        description: 'Details with <b>plain text</b>',
        dueAt: '2027-07-01',
        customValues: {
          [priorityField.id]: 'High',
          [secretField.id]: 9999, // must be ignored!
        },
      }),
    })
    expect(pubPost.status).toBe(201)
    const postBody = (await pubPost.json()) as { ok: boolean; cardNumber: number }
    expect(postBody.ok).toBe(true)
    expect(postBody.cardNumber).toBe(1)

    // Verify card landed in board with expected custom field, label from rule, and stripped null byte
    const snap = await api(t.app, admin, `/api/boards/${board.id}`)
    expect(snap.data.cards).toHaveLength(1)
    const created = snap.data.cards[0]
    expect(created.title).toBe('<script>alert(1)</script> Need SSO')
    expect(created.customValues[priorityField.id]).toBe('High')
    expect(created.customValues[secretField.id]).toBeUndefined()
    expect(created.labelIds.length).toBe(1)

    // Verify submit_count incremented
    const afterConfig = await api(t.app, admin, `/api/boards/${board.id}/intake-form`)
    expect(afterConfig.data.form.submitCount).toBe(1)

    // Rate limit check (15/min per IP -> 16th returns 429)
    for (let i = 0; i < 14; i++) {
      const r = await t.app.request('/api/public/intake/customer-intake', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
        body: JSON.stringify({ title: `Req ${i}` }),
      })
      expect(r.status).toBe(201)
    }
    const rateLimited = await t.app.request('/api/public/intake/customer-intake', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
      body: JSON.stringify({ title: 'Too many' }),
    })
    expect(rateLimited.status).toBe(429)
  })
})

describe('Sprint 1 Feature 7: Table View Grouping & Per-Group Rollups', () => {
  it('groups rows by List, Label, Assignee, and Select Custom Field with accurate per-group rollups', () => {
    const lists: List[] = [
      { id: 'l1', boardId: 'b1', title: 'To Do', color: null, stage: null, collapsed: false, archivedAt: null },
      { id: 'l2', boardId: 'b1', title: 'Done', color: null, stage: null, collapsed: false, archivedAt: null },
    ]
    const labels: Label[] = [
      { id: 'lb1', boardId: 'b1', name: 'Backend', color: '#3b82f6' },
      { id: 'lb2', boardId: 'b1', name: 'Frontend', color: '#f97316' },
    ]
    const members: Member[] = [
      { id: 'm1', username: 'alice', displayName: 'Alice', initials: 'A', role: 'admin', color: '#10b981', avatarUrl: null, email: null, deactivated: false, status: 'active' },
    ]
    const customFields: CustomFieldDef[] = [
      { id: 'cf_pri', boardId: 'b1', name: 'Priority', fieldType: 'select', options: ['High', 'Low'], position: 1, sourceId: null, createdAt: '' },
      { id: 'cf_pts', boardId: 'b1', name: 'Points', fieldType: 'number', options: [], position: 2, sourceId: null, createdAt: '' },
      { id: 'cf_qa', boardId: 'b1', name: 'QA Signed', fieldType: 'checkbox', options: [], position: 3, sourceId: null, createdAt: '' },
    ]
    const cards: CardSummary[] = [
      makeCard('c1', 1, '2027-01-01', '2027-01-02', {
        listId: 'l1',
        labelIds: ['lb1'],
        memberIds: ['m1'],
        percentComplete: 50,
        customValues: { cf_pri: 'High', cf_pts: 8, cf_qa: true },
      }),
      makeCard('c2', 2, '2027-01-03', '2027-01-04', {
        listId: 'l2',
        labelIds: [],
        memberIds: [],
        dueComplete: true,
        customValues: { cf_pri: 'High', cf_pts: 4, cf_qa: false },
      }),
      makeCard('c3', 3, '2027-01-05', '2027-01-06', {
        listId: 'l1',
        labelIds: ['lb2'],
        memberIds: ['m1'],
        percentComplete: 0,
        customValues: { cf_pts: 2, cf_qa: false },
      }),
    ]
    const ctx = { lists, labels, members, customFields }

    // Group by List
    const byList = buildTableGroups(cards, ctx, 'list')
    expect(byList.map((g) => [g.label, g.cards.length, g.completePct])).toEqual([
      ['To Do', 2, 25],
      ['Done', 1, 100],
    ])
    expect(summarizeCustomColumn(customFields[1], byList[0].cards)).toBe('SUM 10 · AVG 5')
    expect(summarizeCustomColumn(customFields[2], byList[0].cards)).toBe('COUNT 1/2 (50%)')

    // Group by Label (includes Unlabeled)
    const byLabel = buildTableGroups(cards, ctx, 'label')
    expect(byLabel.map((g) => g.label)).toEqual(['Backend', 'Frontend', 'Unlabeled'])

    // Group by Assignee (includes Unassigned)
    const byAssignee = buildTableGroups(cards, ctx, 'assignee')
    expect(byAssignee.map((g) => [g.label, g.cards.length])).toEqual([
      ['Alice', 2],
      ['Unassigned', 1],
    ])

    // Group by Select Custom Field (includes No Priority)
    const byField = buildTableGroups(cards, ctx, 'field:cf_pri')
    expect(byField.map((g) => [g.label, g.cards.length, g.completePct])).toEqual([
      ['High', 2, 75],
      ['No Priority', 1, 0],
    ])
    expect(computeCompletePct(cards)).toBe(50)
  })
})
