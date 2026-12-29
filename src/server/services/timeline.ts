import { recordAssignmentChange } from './assignmentWebhooks'
import { requireAssignableMember } from './assignments'
import type { Ctx } from '../context'
import type { CardDependency, CardSummary, DependencyType } from '../../shared/types'
import { addDays, localDay } from '../../shared/schedule'
import {
  buildTimelineTree,
  computeConstrainedDates,
  computeSummaryRollups,
  dayKeyToIso,
  hasDependencyCycle,
} from '../../shared/cpm'
import { newId } from '../util/ids'
import { badRequest, notFound } from '../util/errors'
import { logActivity } from './activity'
import { buildCardSummaries } from './dto'
import { requireBoardAccess } from './permissions'
import { enforceGate, maybeGateAgentWrite, maybeGateCreateDependency, maybeGateDeleteDependency, maybeGateReplacePredecessors } from './approvals'
import type { Actor, CardDependencyRow, CardRow, ListRow, MemberRow } from './rows'
import { cardPositionAt, cardRef, cardSummary, cardWithAccess, normalizeDate } from './cards'

const VALID_DEP_TYPES = new Set<DependencyType>(['FS', 'SS', 'FF', 'SF'])

export function dependencyDto(row: CardDependencyRow): CardDependency {
  return {
    id: row.id,
    boardId: row.board_id,
    predecessorCardId: row.predecessor_card_id,
    successorCardId: row.successor_card_id,
    depType: row.dep_type,
    lagDays: row.lag_days,
    createdAt: row.created_at,
  }
}

export function validateDepType(raw: unknown): DependencyType {
  if (raw === undefined || raw === null || raw === '') return 'FS'
  const s = String(raw).toUpperCase() as DependencyType
  if (!VALID_DEP_TYPES.has(s)) throw badRequest('Dependency type must be FS, SS, FF, or SF')
  return s
}

export function validateLagDays(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 0
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < -3650 || n > 3650) {
    throw badRequest('Lag days must be a whole number between -3650 and 3650')
  }
  return n
}

export function validateParentCard(ctx: Ctx, boardId: string, cardId: string | null, parentCardId: string | null): string | null {
  if (parentCardId === null || parentCardId === '') return null
  if (cardId && parentCardId === cardId) {
    throw badRequest('A task cannot be nested inside itself')
  }
  const parent = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ? AND archived_at IS NULL', [parentCardId])
  if (!parent) throw notFound('Parent task')
  if (parent.board_id !== boardId) {
    throw badRequest('Parent task must be on the same board')
  }
  if (cardId) {
    // Walk up the ancestor chain to prevent parent cycles.
    const seen = new Set<string>([cardId])
    let cur: string | null = parent.parent_card_id ?? null
    while (cur) {
      if (seen.has(cur)) {
        throw badRequest('Cannot nest a task inside one of its own subtasks')
      }
      seen.add(cur)
      const row = ctx.db.get<{ parent_card_id: string | null }>('SELECT parent_card_id FROM cards WHERE id = ?', [cur])
      cur = row?.parent_card_id ?? null
    }
  }
  return parent.id
}

export function listDependencies(ctx: Ctx, member: MemberRow, boardId: string): CardDependency[] {
  requireBoardAccess(ctx, member, boardId, 'view')
  return ctx.db
    .all<CardDependencyRow>('SELECT * FROM card_dependencies WHERE board_id = ? ORDER BY created_at, id', [boardId])
    .map(dependencyDto)
}

/**
 * Cascades schedule updates downstream along card_dependencies on a board.
 * Only leaf tasks (non-summary) are directly shifted; parent summary tasks roll up automatically.
 * Returns the IDs of all cards whose dates were updated.
 */
export function cascadeAutoSchedule(ctx: Ctx, boardId: string, seedCardIds: string[], atIso: string): string[] {
  const deps = ctx.db
    .all<CardDependencyRow>('SELECT * FROM card_dependencies WHERE board_id = ?', [boardId])
    .map(dependencyDto)
  if (deps.length === 0) return []

  const cardRows = ctx.db.all<CardRow>(
    `SELECT c.* FROM cards c JOIN lists l ON l.id = c.list_id
     WHERE c.board_id = ? AND c.archived_at IS NULL AND l.archived_at IS NULL`,
    [boardId],
  )
  const lists = ctx.db.all<ListRow>(
    'SELECT * FROM lists WHERE board_id = ? AND archived_at IS NULL ORDER BY position',
    [boardId],
  )
  const summaries = buildCardSummaries(ctx, cardRows)
  const tree = buildTimelineTree(
    summaries,
    lists.map((l) => ({
      id: l.id,
      boardId: l.board_id,
      title: l.title,
      archivedAt: l.archived_at,
      stage: null,
      color: l.color ?? null,
      collapsed: !!l.collapsed,
    })),
  )
  const rollups = computeSummaryRollups(tree)

  const summaryIds = new Set(tree.filter((r) => r.isSummary).map((r) => r.card.id))
  const spanById = new Map<string, { startDay: string | null; endDay: string | null; isMilestone: boolean }>()
  for (const r of tree) {
    const info = rollups.get(r.card.id)
    spanById.set(r.card.id, {
      startDay: info?.startDay ?? null,
      endDay: info?.endDay ?? null,
      isMilestone: info?.isMilestone ?? false,
    })
  }

  const outByPred = new Map<string, CardDependency[]>()
  for (const d of deps) {
    const arr = outByPred.get(d.predecessorCardId) ?? []
    arr.push(d)
    outByPred.set(d.predecessorCardId, arr)
  }

  const queue: string[] = [...new Set(seedCardIds)]
  const updatedIds = new Set<string>()
  const maxSteps = Math.max(200, cardRows.length * 10)
  let steps = 0

  while (queue.length > 0 && steps < maxSteps) {
    steps++
    const predId = queue.shift()!
    const predSpan = spanById.get(predId)
    if (!predSpan || !predSpan.startDay || !predSpan.endDay) continue

    for (const dep of outByPred.get(predId) ?? []) {
      const succId = dep.successorCardId
      if (summaryIds.has(succId)) continue
      const succSpan = spanById.get(succId)
      if (!succSpan) continue

      const next = computeConstrainedDates(predSpan, succSpan, dep.depType, dep.lagDays)
      if (next && next.shifted) {
        spanById.set(succId, {
          startDay: next.startDay,
          endDay: next.endDay,
          isMilestone: succSpan.isMilestone,
        })
        const nextStartIso = dayKeyToIso(next.startDay, 9)
        const nextDueIso = dayKeyToIso(next.endDay, 17)
        ctx.db.run('UPDATE cards SET start_at = ?, due_at = ?, updated_at = ? WHERE id = ?', [
          nextStartIso,
          nextDueIso,
          atIso,
          succId,
        ])
        updatedIds.add(succId)
        queue.push(succId)
      }
    }
  }

  return [...updatedIds]
}

export interface CreateTimelineTaskInput {
  title: string
  listId?: string
  parentCardId?: string | null
  startAt?: string | null
  dueAt?: string | null
  durationDays?: number
  percentComplete?: number
  isMilestone?: boolean
  insertAfterCardId?: string | null
  memberIds?: string[]
}

export function createTimelineTask(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  input: CreateTimelineTaskInput,
): CardSummary {
  const access = requireBoardAccess(ctx, actor.member, boardId, 'edit')
  const title = (input.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)
  if (!title) throw badRequest('Task title is required')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId,
      cardId: null,
      operation: 'agent_change',
      summary: 'Create timeline task "' + title + '"',
      payload: { kind: 'create_timeline_task', boardId, input: { ...input, title } },
      before: null,
      after: { title, boardId },
    }),
  )

  const parentCardId = validateParentCard(ctx, boardId, null, input.parentCardId ?? null)

  // Resolve target list: explicit listId -> parent's list -> first open list on board
  let targetList: ListRow | undefined
  if (input.listId) {
    targetList = ctx.db.get<ListRow>('SELECT * FROM lists WHERE id = ? AND board_id = ? AND archived_at IS NULL', [
      input.listId,
      boardId,
    ])
    if (!targetList) throw badRequest('Target list not found on this board')
  } else if (parentCardId) {
    const parent = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [parentCardId])
    if (parent) {
      targetList = ctx.db.get<ListRow>('SELECT * FROM lists WHERE id = ? AND archived_at IS NULL', [parent.list_id])
    }
  }
  if (!targetList) {
    targetList = ctx.db.get<ListRow>(
      'SELECT * FROM lists WHERE board_id = ? AND archived_at IS NULL ORDER BY position LIMIT 1',
      [boardId],
    )
  }
  if (!targetList) throw badRequest('Board has no open lists')

  const isMilestone = !!input.isMilestone
  let startAt = normalizeDate(input.startAt, 'Start date')
  let dueAt = normalizeDate(input.dueAt, 'Due date')

  if (isMilestone) {
    const anchor = dueAt ?? startAt
    startAt = anchor
    dueAt = anchor
  } else if (startAt && !dueAt && input.durationDays !== undefined) {
    const dur = Math.max(1, Math.round(Number(input.durationDays) || 1))
    const sDay = localDay(startAt)!
    dueAt = dayKeyToIso(addDays(sDay, dur - 1), 17)
  }
  if (startAt && dueAt && Date.parse(startAt) > Date.parse(dueAt)) {
    throw badRequest('The start date is after the due date')
  }

  const pct = Math.max(0, Math.min(100, Math.round(Number(input.percentComplete ?? 0) || 0)))
  const dueComplete = pct === 100 && !!dueAt ? 1 : 0

  const at = ctx.now().toISOString()
  const card = ctx.db.tx(() => {
    // Compute timeline_order cleanly
    const existing = ctx.db.all<{ id: string; timeline_order: number | null; parent_card_id: string | null }>(
      `SELECT c.id, c.timeline_order, c.parent_card_id FROM cards c JOIN lists l ON l.id = c.list_id
       WHERE c.board_id = ? AND c.archived_at IS NULL AND l.archived_at IS NULL
       ORDER BY COALESCE(c.timeline_order, 1e12), l.position, c.position`,
      [boardId],
    )

    // Ensure existing cards have numeric timeline_order if inserting after a specific card
    let timelineOrder: number
    if (input.insertAfterCardId) {
      const idx = existing.findIndex((r) => r.id === input.insertAfterCardId)
      if (idx >= 0) {
        // Assign clean spaced orders to any unnumbered cards first so ordering is deterministic
        let needsRenumber = existing.some((r) => r.timeline_order === null)
        if (needsRenumber) {
          existing.forEach((r, i) => {
            const ord = (i + 1) * 1000
            r.timeline_order = ord
            ctx.db.run('UPDATE cards SET timeline_order = ? WHERE id = ?', [ord, r.id])
          })
        }
        const curOrd = existing[idx].timeline_order!
        const nextOrd = idx + 1 < existing.length ? existing[idx + 1].timeline_order! : curOrd + 1000
        timelineOrder = nextOrd > curOrd + 0.001 ? (curOrd + nextOrd) / 2 : curOrd + 1
      } else {
        const maxOrd = existing.reduce((m, r) => Math.max(m, r.timeline_order ?? 0), 0)
        timelineOrder = maxOrd + 1000
      }
    } else {
      const maxOrd = existing.reduce((m, r) => Math.max(m, r.timeline_order ?? 0), 0)
      timelineOrder = maxOrd > 0 ? maxOrd + 1000 : (existing.length + 1) * 1000
    }

    const b = ctx.db.get<{ next_card_number: number }>('SELECT next_card_number FROM boards WHERE id = ?', [boardId])!
    const num = b.next_card_number
    ctx.db.run('UPDATE boards SET next_card_number = ? WHERE id = ?', [num + 1, boardId])

    const position = cardPositionAt(ctx, targetList!.id, 1e9)
    const id = newId('cd')
    ctx.db.run(
      `INSERT INTO cards (
         id, board_id, list_id, number, title, description, position, due_at, due_complete, start_at,
         cover_attachment_id, cover_cleared, miro_url, created_by, created_at, updated_at,
         parent_card_id, percent_complete, is_milestone, timeline_order
       ) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        boardId,
        targetList!.id,
        num,
        title,
        position,
        dueAt,
        dueComplete,
        startAt,
        actor.member.id,
        at,
        at,
        parentCardId,
        pct,
        isMilestone ? 1 : 0,
        timelineOrder,
      ],
    )

    if (input.memberIds?.length) {
      for (const mid of input.memberIds) {
        requireAssignableMember(ctx, access.board.id, mid)
        const inserted = ctx.db.run('INSERT OR IGNORE INTO card_members (card_id, member_id, added_at) VALUES (?, ?, ?)', [id, mid, at])
        if (inserted.changes) recordAssignmentChange(ctx, actor, id, mid, 'card.assigned')
      }
    }

    logActivity(ctx, {
      boardId,
      cardId: id,
      memberId: actor.member.id,
      type: 'card_created',
      data: { card: cardRef({ id, title, number: num }), list: { id: targetList!.id, title: targetList!.title } },
    })
    return id
  })

  ctx.bus.publish({ type: 'board', boardId, cardId: card, clientId: actor.clientId })
  return cardSummary(ctx, card)
}

export interface CreateDependencyInput {
  predecessorCardId: string
  successorCardId: string
  depType?: DependencyType
  lagDays?: number
  autoSchedule?: boolean
}

export function createDependency(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  input: CreateDependencyInput,
): { dependency: CardDependency; updatedCards: CardSummary[] } {
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  enforceGate(maybeGateCreateDependency(ctx, actor, boardId, input))
  const predId = String(input.predecessorCardId ?? '').trim()
  const succId = String(input.successorCardId ?? '').trim()
  if (!predId || !succId) throw badRequest('Predecessor and successor cards are required')
  if (predId === succId) throw badRequest('A task cannot depend on itself')

  const pred = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ? AND board_id = ? AND archived_at IS NULL', [predId, boardId])
  const succ = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ? AND board_id = ? AND archived_at IS NULL', [succId, boardId])
  if (!pred || !succ) throw badRequest('Both tasks must exist on this board')

  const depType = validateDepType(input.depType)
  const lagDays = validateLagDays(input.lagDays)

  const existing = ctx.db.all<CardDependencyRow>('SELECT * FROM card_dependencies WHERE board_id = ?', [boardId])
  if (existing.some((d) => d.predecessor_card_id === predId && d.successor_card_id === succId)) {
    throw badRequest('That dependency already exists')
  }

  const edges = [
    ...existing.map((d) => ({ predecessorCardId: d.predecessor_card_id, successorCardId: d.successor_card_id })),
    { predecessorCardId: predId, successorCardId: succId },
  ]
  if (hasDependencyCycle(edges)) {
    throw badRequest('Circular dependency detected — tasks cannot depend on each other in a loop')
  }

  const at = ctx.now().toISOString()
  const id = newId('dp')
  let updatedIds: string[] = []

  ctx.db.tx(() => {
    ctx.db.run(
      `INSERT INTO card_dependencies (id, board_id, predecessor_card_id, successor_card_id, dep_type, lag_days, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, boardId, predId, succId, depType, lagDays, at],
    )
    if (input.autoSchedule !== false) {
      updatedIds = cascadeAutoSchedule(ctx, boardId, [predId], at)
    }
  })

  const depRow = ctx.db.get<CardDependencyRow>('SELECT * FROM card_dependencies WHERE id = ?', [id])!
  const updatedCards = updatedIds.length
    ? buildCardSummaries(
        ctx,
        ctx.db.all<CardRow>(
          `SELECT * FROM cards WHERE id IN (SELECT value FROM json_each(?))`,
          [JSON.stringify(updatedIds)],
        ),
      )
    : []

  ctx.bus.publish({ type: 'board', boardId, clientId: actor.clientId })
  return { dependency: dependencyDto(depRow), updatedCards }
}

export function deleteDependency(ctx: Ctx, actor: Actor, boardId: string, depId: string): { ok: true } {
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  enforceGate(maybeGateDeleteDependency(ctx, actor, boardId, depId))
  const existing = ctx.db.get<CardDependencyRow>('SELECT * FROM card_dependencies WHERE id = ? AND board_id = ?', [depId, boardId])
  if (!existing) throw notFound('Dependency')
  ctx.db.run('DELETE FROM card_dependencies WHERE id = ?', [depId])
  ctx.bus.publish({ type: 'board', boardId, clientId: actor.clientId })
  return { ok: true }
}

export interface ReplacePredecessorsInput {
  predecessors: Array<{ predecessorCardId: string; depType?: DependencyType; lagDays?: number }>
  autoSchedule?: boolean
}

export function replaceCardPredecessors(
  ctx: Ctx,
  actor: Actor,
  cardId: string,
  input: ReplacePredecessorsInput,
): { dependencies: CardDependency[]; updatedCards: CardSummary[] } {
  enforceGate(maybeGateReplacePredecessors(ctx, actor, cardId, input))
  const { card } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  const boardId = card.board_id
  const incoming = Array.isArray(input.predecessors) ? input.predecessors : []

  const normalized: Array<{ predecessorCardId: string; depType: DependencyType; lagDays: number }> = []
  const seen = new Set<string>()
  for (const item of incoming) {
    const pid = String(item.predecessorCardId ?? '').trim()
    if (!pid) throw badRequest('Predecessor card id is required')
    if (pid === cardId) throw badRequest('A task cannot depend on itself')
    if (seen.has(pid)) throw badRequest('Duplicate predecessor task')
    seen.add(pid)
    const pRow = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ? AND board_id = ? AND archived_at IS NULL', [pid, boardId])
    if (!pRow) throw badRequest('All predecessor tasks must exist on this board')
    normalized.push({
      predecessorCardId: pid,
      depType: validateDepType(item.depType),
      lagDays: validateLagDays(item.lagDays),
    })
  }

  const otherDeps = ctx.db.all<CardDependencyRow>(
    'SELECT * FROM card_dependencies WHERE board_id = ? AND successor_card_id != ?',
    [boardId, cardId],
  )
  const edges = [
    ...otherDeps.map((d) => ({ predecessorCardId: d.predecessor_card_id, successorCardId: d.successor_card_id })),
    ...normalized.map((n) => ({ predecessorCardId: n.predecessorCardId, successorCardId: cardId })),
  ]
  if (hasDependencyCycle(edges)) {
    throw badRequest('Circular dependency detected — tasks cannot depend on each other in a loop')
  }

  const at = ctx.now().toISOString()
  let updatedIds: string[] = []

  ctx.db.tx(() => {
    ctx.db.run('DELETE FROM card_dependencies WHERE successor_card_id = ?', [cardId])
    for (const item of normalized) {
      ctx.db.run(
        `INSERT INTO card_dependencies (id, board_id, predecessor_card_id, successor_card_id, dep_type, lag_days, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [newId('dp'), boardId, item.predecessorCardId, cardId, item.depType, item.lagDays, at],
      )
    }
    if (input.autoSchedule !== false && normalized.length > 0) {
      updatedIds = cascadeAutoSchedule(
        ctx,
        boardId,
        normalized.map((n) => n.predecessorCardId),
        at,
      )
    }
  })

  const allBoardDeps = ctx.db
    .all<CardDependencyRow>('SELECT * FROM card_dependencies WHERE board_id = ? ORDER BY created_at, id', [boardId])
    .map(dependencyDto)

  const updatedCards = updatedIds.length
    ? buildCardSummaries(
        ctx,
        ctx.db.all<CardRow>(
          `SELECT * FROM cards WHERE id IN (SELECT value FROM json_each(?))`,
          [JSON.stringify(updatedIds)],
        ),
      )
    : []

  ctx.bus.publish({ type: 'board', boardId, cardId, clientId: actor.clientId })
  return { dependencies: allBoardDeps, updatedCards }
}
