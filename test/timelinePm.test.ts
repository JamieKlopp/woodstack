import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import {
  buildTimelineTree,
  computeCriticalPath,
  computeSummaryRollups,
  dayKeyToIso,
  formatPredecessors,
  parsePredecessors,
} from '../src/shared/cpm'
import { localDay } from '../src/shared/schedule'
import type { CardDependency, CardSummary } from '../src/shared/types'

let current: TestApp | null = null
afterEach(() => {
  current?.cleanup()
  current = null
})

async function setupBoard() {
  const t = (current = makeApp())
  const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan')
  const board = await api(t.app, jordan, '/api/boards', json({ title: 'Launch Schedule', template: 'standard' }))
  const boardId = board.data.id as string
  return { t, jordan, boardId }
}

describe('Spreadsheet-style PM timeline', () => {
  it('migration 15 adds PM columns on cards and card_dependencies table', () => {
    const t = (current = makeApp())
    expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(29)
    const cardCols = t.ctx.db.all<{ name: string }>('PRAGMA table_info(cards)').map((c) => c.name)
    expect(cardCols).toEqual(expect.arrayContaining(['parent_card_id', 'percent_complete', 'is_milestone', 'timeline_order']))

    const depCols = t.ctx.db.all<{ name: string }>('PRAGMA table_info(card_dependencies)').map((c) => c.name)
    expect(depCols).toEqual(
      expect.arrayContaining(['id', 'board_id', 'predecessor_card_id', 'successor_card_id', 'dep_type', 'lag_days', 'created_at']),
    )
  })

  it('creates tasks and milestones from Timeline, supports insertAfter ordering, and nests/outdents with cycle rejection', async () => {
    const { t, jordan, boardId } = await setupBoard()

    // Create parent phase
    const p1 = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/timeline/tasks`,
      json({ title: 'Phase 1: Airframe', startAt: dayKeyToIso('2026-12-01', 9), dueAt: dayKeyToIso('2026-12-05', 17) }),
    )
    expect(p1.status).toBe(201)
    expect(p1.data.isMilestone).toBe(false)
    expect(p1.data.percentComplete).toBe(0)

    // Create child task nested under Phase 1
    const c1 = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/timeline/tasks`,
      json({
        title: 'Build Jig',
        parentCardId: p1.data.id,
        startAt: dayKeyToIso('2026-12-02', 9),
        durationDays: 3,
        percentComplete: 50,
      }),
    )
    expect(c1.status).toBe(201)
    expect(c1.data.parentCardId).toBe(p1.data.id)
    expect(c1.data.percentComplete).toBe(50)
    expect(localDay(c1.data.dueAt)).toBe('2026-12-04')

    // Create 0-day milestone inserted right after c1
    const m1 = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/timeline/tasks`,
      json({
        title: 'Design Freeze',
        isMilestone: true,
        startAt: dayKeyToIso('2026-12-10', 9),
        insertAfterCardId: c1.data.id,
      }),
    )
    expect(m1.status).toBe(201)
    expect(m1.data.isMilestone).toBe(true)
    expect(localDay(m1.data.startAt)).toBe('2026-12-10')
    expect(localDay(m1.data.dueAt)).toBe('2026-12-10')

    // Self-nesting rejected
    const selfNest = await api(
      t.app,
      jordan,
      `/api/cards/${p1.data.id}`,
      { ...json({ parentCardId: p1.data.id }), method: 'PATCH' },
    )
    expect(selfNest.status).toBe(400)

    // Ancestor cycle rejected (nesting p1 under its own child c1)
    const cycleNest = await api(
      t.app,
      jordan,
      `/api/cards/${p1.data.id}`,
      { ...json({ parentCardId: c1.data.id }), method: 'PATCH' },
    )
    expect(cycleNest.status).toBe(400)

    // Outdent c1 back to top level
    const outdent = await api(
      t.app,
      jordan,
      `/api/cards/${c1.data.id}`,
      { ...json({ parentCardId: null }), method: 'PATCH' },
    )
    expect(outdent.status).toBe(200)
    expect(outdent.data.parentCardId).toBeNull()
  })

  it('computes parent summary rollups (min start, max end, duration, and duration-weighted % complete)', async () => {
    const { t, jordan, boardId } = await setupBoard()

    const parent = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/timeline/tasks`,
      json({ title: 'Fuselage Assembly' }),
    )
    // Child A: 4 days (Dec 1..4), 100% complete
    await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/timeline/tasks`,
      json({
        title: 'Ribs',
        parentCardId: parent.data.id,
        startAt: dayKeyToIso('2026-12-01', 9),
        dueAt: dayKeyToIso('2026-12-04', 17),
        percentComplete: 100,
      }),
    )
    // Child B: 6 days (Dec 5..10), 0% complete -> weighted avg = (4*100 + 6*0)/10 = 40%
    await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/timeline/tasks`,
      json({
        title: 'Skins',
        parentCardId: parent.data.id,
        startAt: dayKeyToIso('2026-12-05', 9),
        dueAt: dayKeyToIso('2026-12-10', 17),
        percentComplete: 0,
      }),
    )

    const snap = await api(t.app, jordan, `/api/boards/${boardId}`)
    const tree = buildTimelineTree(snap.data.cards, snap.data.lists)
    const rollups = computeSummaryRollups(tree)
    const pInfo = rollups.get(parent.data.id)!

    expect(pInfo.isSummary).toBe(true)
    expect(pInfo.startDay).toBe('2026-12-01')
    expect(pInfo.endDay).toBe('2026-12-10')
    expect(pInfo.durationDays).toBe(10)
    expect(pInfo.percentComplete).toBe(40)
  })

  it('parses and formats spreadsheet / project-plan predecessor shorthand', () => {
    const rowToId = new Map<number, string>([
      [1, 'cd_1'],
      [2, 'cd_2'],
      [3, 'cd_3'],
      [4, 'cd_4'],
    ])
    const idToRow = new Map<string, number>([
      ['cd_1', 1],
      ['cd_2', 2],
      ['cd_3', 3],
      ['cd_4', 4],
    ])

    const parsed = parsePredecessors('1, 2FS+2d, 3SS-1d', rowToId, 'cd_4')
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.items).toEqual([
        { predecessorCardId: 'cd_1', rowNumber: 1, depType: 'FS', lagDays: 0 },
        { predecessorCardId: 'cd_2', rowNumber: 2, depType: 'FS', lagDays: 2 },
        { predecessorCardId: 'cd_3', rowNumber: 3, depType: 'SS', lagDays: -1 },
      ])
      expect(formatPredecessors(parsed.items, idToRow)).toBe('1, 2FS+2d, 3SS-1d')
    }

    expect(parsePredecessors('4FS', rowToId, 'cd_4').ok).toBe(false)
    expect(parsePredecessors('99FS', rowToId, 'cd_4').ok).toBe(false)
    expect(parsePredecessors('banana', rowToId, 'cd_4').ok).toBe(false)
  })

  it('creates/deletes dependencies, rejects cycles, and auto-schedules downstream chains', async () => {
    const { t, jordan, boardId } = await setupBoard()

    // Task A: Dec 1..3 (3 days)
    const a = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/timeline/tasks`,
      json({ title: 'Task A', startAt: dayKeyToIso('2026-12-01', 9), dueAt: dayKeyToIso('2026-12-03', 17) }),
    )
    // Task B: Dec 2..4 (3 days) - overlaps A initially
    const b = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/timeline/tasks`,
      json({ title: 'Task B', startAt: dayKeyToIso('2026-12-02', 9), dueAt: dayKeyToIso('2026-12-04', 17) }),
    )
    // Task C: Dec 3..4 (2 days)
    const c = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/timeline/tasks`,
      json({ title: 'Task C', startAt: dayKeyToIso('2026-12-03', 9), dueAt: dayKeyToIso('2026-12-04', 17) }),
    )

    // Link A -> B (FS + 1d): B should auto-shift to Dec 5..7 (preserving 3-day duration)
    const depAB = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/dependencies`,
      json({ predecessorCardId: a.data.id, successorCardId: b.data.id, depType: 'FS', lagDays: 1 }),
    )
    expect(depAB.status).toBe(201)
    const shiftedB = depAB.data.updatedCards.find((x: CardSummary) => x.id === b.data.id)
    expect(localDay(shiftedB.startAt)).toBe('2026-12-05')
    expect(localDay(shiftedB.dueAt)).toBe('2026-12-07')

    // Link B -> C (FS + 0d) via PUT /api/cards/:id/predecessors: C shifts to Dec 8..9 (preserving 2-day duration)
    const putC = await api(
      t.app,
      jordan,
      `/api/cards/${c.data.id}/predecessors`,
      { ...json({ predecessors: [{ predecessorCardId: b.data.id, depType: 'FS', lagDays: 0 }] }), method: 'PUT' },
    )
    expect(putC.status).toBe(200)
    const shiftedC = putC.data.updatedCards.find((x: CardSummary) => x.id === c.data.id)
    expect(localDay(shiftedC.startAt)).toBe('2026-12-08')
    expect(localDay(shiftedC.dueAt)).toBe('2026-12-09')

    // Circular dependency C -> A rejected with 400
    const cycle = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/dependencies`,
      json({ predecessorCardId: c.data.id, successorCardId: a.data.id, depType: 'FS', lagDays: 0 }),
    )
    expect(cycle.status).toBe(400)

    // Move Task A forward to Dec 10..12 -> B should cascade to Dec 14..16, C to Dec 17..18
    const moveA = await api(
      t.app,
      jordan,
      `/api/cards/${a.data.id}`,
      { ...json({ startAt: dayKeyToIso('2026-12-10', 9), dueAt: dayKeyToIso('2026-12-12', 17), autoSchedule: true }), method: 'PATCH' },
    )
    expect(moveA.status).toBe(200)

    const snap = await api(t.app, jordan, `/api/boards/${boardId}`)
    const cardB = snap.data.cards.find((x: CardSummary) => x.id === b.data.id)
    const cardC = snap.data.cards.find((x: CardSummary) => x.id === c.data.id)
    expect(localDay(cardB.startAt)).toBe('2026-12-14')
    expect(localDay(cardB.dueAt)).toBe('2026-12-16')
    expect(localDay(cardC.startAt)).toBe('2026-12-17')
    expect(localDay(cardC.dueAt)).toBe('2026-12-18')

    // Delete dependency A -> B
    const del = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/dependencies/${depAB.data.dependency.id}`,
      { method: 'DELETE' },
    )
    expect(del.status).toBe(200)
    const depsAfter = await api(t.app, jordan, `/api/boards/${boardId}/dependencies`)
    expect(depsAfter.data.dependencies).toHaveLength(1)
  })

  it('computes Critical Path (zero-float chain vs positive-slack branch)', async () => {
    const { t, jordan, boardId } = await setupBoard()

    // Critical chain: A (Dec 1..4, 4d) -> B (Dec 5..10, 6d) => total 10 days
    const a = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/timeline/tasks`,
      json({ title: 'Critical A', startAt: dayKeyToIso('2026-12-01', 9), dueAt: dayKeyToIso('2026-12-04', 17) }),
    )
    const b = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/timeline/tasks`,
      json({ title: 'Critical B', startAt: dayKeyToIso('2026-12-05', 9), dueAt: dayKeyToIso('2026-12-10', 17) }),
    )
    // Parallel shorter branch: C (Dec 1..3, 3d) => 7 days of float!
    const c = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/timeline/tasks`,
      json({ title: 'Slack C', startAt: dayKeyToIso('2026-12-01', 9), dueAt: dayKeyToIso('2026-12-03', 17) }),
    )

    const dep = await api(
      t.app,
      jordan,
      `/api/boards/${boardId}/dependencies`,
      json({ predecessorCardId: a.data.id, successorCardId: b.data.id, depType: 'FS', lagDays: 0 }),
    )
    expect(dep.status).toBe(201)

    const snap = await api(t.app, jordan, `/api/boards/${boardId}`)
    const tree = buildTimelineTree(snap.data.cards, snap.data.lists)
    const rollups = computeSummaryRollups(tree)
    const cpm = computeCriticalPath(tree, rollups, snap.data.dependencies as CardDependency[])

    expect(cpm.criticalTaskIds.has(a.data.id)).toBe(true)
    expect(cpm.criticalTaskIds.has(b.data.id)).toBe(true)
    expect(cpm.criticalTaskIds.has(c.data.id)).toBe(false)
    expect(cpm.tasks.get(a.data.id)?.totalFloat).toBe(0)
    expect(cpm.tasks.get(b.data.id)?.totalFloat).toBe(0)
    expect(cpm.tasks.get(c.data.id)?.totalFloat).toBe(7)
    expect(cpm.criticalDepIds.has(dep.data.dependency.id)).toBe(true)
  })
})
