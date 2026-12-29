import { assignmentIsInactive } from './assignments'
import type { Ctx } from '../context'
import type { CheckItem, Checklist } from '../../shared/types'
import { newId } from '../util/ids'
import { badRequest, conflict, notFound } from '../util/errors'
import { evenPositions, positionAt } from '../util/positions'
import { logActivity } from './activity'
import { cardRef, cardWithAccess, getCardRow, normalizeDate } from './cards'
import { notify } from './notifications'
import { accessFor } from './permissions'
import { enforceGate, maybeGateAgentWrite } from './approvals'
import { requireMember } from './members'
import type { Actor, CheckItemRow, ChecklistRow } from './rows'

function memberNameOf(ctx: Ctx, id: string): string | null {
  return ctx.db.get<{ display_name: string }>('SELECT display_name FROM members WHERE id = ?', [id])?.display_name ?? null
}

function publish(ctx: Ctx, actor: Actor, boardId: string, cardId: string) {
  ctx.bus.publish({ type: 'board', boardId, cardId, clientId: actor.clientId })
}

function cleanTitle(raw: string | undefined): string {
  const t = (raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
  return t || 'Checklist'
}

function cleanItem(raw: string): string {
  const t = raw.replace(/\s+/g, ' ').trim().slice(0, 1000)
  if (!t) throw badRequest('Check item text is required')
  return t
}

function checklistDto(ctx: Ctx, cl: ChecklistRow, items: CheckItemRow[]): Checklist {
  return {
    id: cl.id,
    cardId: cl.card_id,
    title: cl.title,
    items: items.map((item) => itemDto(ctx, item)),
  }
}

function itemDto(ctx: Ctx, i: CheckItemRow): CheckItem {
  const board = i.assignee_id
    ? ctx.db.get<{ board_id: string }>(
        'SELECT c.board_id FROM checklists cl JOIN cards c ON c.id = cl.card_id WHERE cl.id = ?',
        [i.checklist_id],
      )
    : null
  return {
    id: i.id,
    checklistId: i.checklist_id,
    text: i.text,
    checked: !!i.checked,
    checkedAt: i.checked_at,
    checkedBy: i.checked_by,
    assigneeId: i.assignee_id ?? null,
    ...(i.assignee_id && board && assignmentIsInactive(ctx, board.board_id, i.assignee_id) ? { assigneeInactive: true } : {}),
    startAt: i.start_at ?? null,
    dueAt: i.due_at ?? null,
  }
}

function getChecklist(ctx: Ctx, id: string): ChecklistRow {
  const cl = ctx.db.get<ChecklistRow>('SELECT * FROM checklists WHERE id = ?', [id])
  if (!cl) throw notFound('Checklist')
  return cl
}

function getItem(ctx: Ctx, id: string): CheckItemRow {
  const item = ctx.db.get<CheckItemRow>('SELECT * FROM check_items WHERE id = ?', [id])
  if (!item) throw notFound('Check item')
  return item
}

function positions(ctx: Ctx, table: 'checklists' | 'check_items', parentColumn: string, parentId: string, excludeId?: string) {
  return ctx.db.all<{ id: string; position: number }>(
    `SELECT id, position FROM ${table} WHERE ${parentColumn} = ? ${excludeId ? 'AND id != ?' : ''} ORDER BY position`,
    excludeId ? [parentId, excludeId] : [parentId],
  )
}

function place(ctx: Ctx, table: 'checklists' | 'check_items', parentColumn: string, parentId: string, index: number, excludeId?: string) {
  let rows = positions(ctx, table, parentColumn, parentId, excludeId)
  let pos = positionAt(
    rows.map((r) => r.position),
    index,
  )
  if (pos === null) {
    const even = evenPositions(rows.length)
    rows.forEach((r, i) => ctx.db.run(`UPDATE ${table} SET position = ? WHERE id = ?`, [even[i], r.id]))
    rows = positions(ctx, table, parentColumn, parentId, excludeId)
    pos = positionAt(
      rows.map((r) => r.position),
      index,
    )!
  }
  return pos
}

export function createChecklist(ctx: Ctx, actor: Actor, cardId: string, input: { title?: string; index?: number }): Checklist {
  const { card } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Add checklist to "' + card.title + '"',
      payload: { kind: 'create_checklist', cardId, input },
      before: { cardTitle: card.title },
      after: { cardTitle: card.title, checklist: input.title ?? 'Checklist' },
    }),
  )
  const title = cleanTitle(input.title)
  const at = ctx.now().toISOString()
  const row = ctx.db.tx(() => {
    const count = positions(ctx, 'checklists', 'card_id', cardId).length
    const position = place(ctx, 'checklists', 'card_id', cardId, input.index ?? count)
    const cl: ChecklistRow = { id: newId('cl'), card_id: cardId, title, position, source_id: null, created_at: at }
    ctx.db.run('INSERT INTO checklists (id, card_id, title, position, created_at) VALUES (?, ?, ?, ?, ?)', [
      cl.id,
      cardId,
      title,
      position,
      at,
    ])
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [at, cardId])
    logActivity(ctx, {
      boardId: card.board_id,
      cardId,
      memberId: actor.member.id,
      type: 'checklist_added',
      data: { card: cardRef(card), checklist: { id: cl.id, title }, before: null, after: title },
    })
    return cl
  })
  publish(ctx, actor, card.board_id, cardId)
  return checklistDto(ctx, row, [])
}

export function updateChecklist(ctx: Ctx, actor: Actor, checklistId: string, input: { title?: string; index?: number }): Checklist {
  const cl = getChecklist(ctx, checklistId)
  const { card } = cardWithAccess(ctx, actor.member, cl.card_id, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Update checklist "' + cl.title + '"',
      payload: { kind: 'update_checklist', checklistId, input },
      before: { cardTitle: card.title, checklistId, title: cl.title },
      after: { cardTitle: card.title, checklistId, title: input.title ?? cl.title },
    }),
  )
  const at = ctx.now().toISOString()
  ctx.db.tx(() => {
    if (input.title !== undefined) {
      const title = cleanTitle(input.title)
      if (title !== cl.title) {
        ctx.db.run('UPDATE checklists SET title = ? WHERE id = ?', [title, checklistId])
        logActivity(ctx, {
          boardId: card.board_id,
          cardId: card.id,
          memberId: actor.member.id,
          type: 'checklist_renamed',
          data: { card: cardRef(card), from: cl.title, to: title, before: cl.title, after: title },
        })
        cl.title = title
      }
    }
    if (input.index !== undefined) {
      const position = place(ctx, 'checklists', 'card_id', cl.card_id, input.index, checklistId)
      ctx.db.run('UPDATE checklists SET position = ? WHERE id = ?', [position, checklistId])
    }
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [at, card.id])
  })
  publish(ctx, actor, card.board_id, card.id)
  const items = ctx.db.all<CheckItemRow>('SELECT * FROM check_items WHERE checklist_id = ? ORDER BY position', [checklistId])
  return checklistDto(ctx, getChecklist(ctx, checklistId), items)
}

export interface CheckItemSnapshot {
  id: string
  checklistId: string
  text: string
  checked: boolean
  position: number
  checkedAt: string | null
  checkedBy: string | null
  sourceId: string | null
  createdAt: string
  assigneeId: string | null
  startAt: string | null
  dueAt: string | null
}

export interface ChecklistSnapshot {
  id: string
  cardId: string
  title: string
  position: number
  sourceId: string | null
  createdAt: string
  items: CheckItemSnapshot[]
}

function itemSnapshot(i: CheckItemRow): CheckItemSnapshot {
  return {
    id: i.id,
    checklistId: i.checklist_id,
    text: i.text,
    checked: !!i.checked,
    position: i.position,
    checkedAt: i.checked_at ?? null,
    checkedBy: i.checked_by ?? null,
    sourceId: i.source_id ?? null,
    createdAt: i.created_at,
    assigneeId: i.assignee_id ?? null,
    startAt: i.start_at ?? null,
    dueAt: i.due_at ?? null,
  }
}

function insertItemSnapshot(ctx: Ctx, checklistId: string, s: CheckItemSnapshot) {
  const checklistBoard = ctx.db.get<{ board_id: string }>(
    'SELECT c.board_id FROM checklists cl JOIN cards c ON c.id = cl.card_id WHERE cl.id = ?',
    [checklistId],
  )
  ctx.db.run(
    `INSERT INTO check_items (id, checklist_id, text, checked, position, checked_at, checked_by, source_id, created_at, assignee_id, start_at, due_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      s.id,
      checklistId,
      s.text,
      s.checked ? 1 : 0,
      s.position,
      s.checkedAt,
      memberExists(ctx, s.checkedBy) ? s.checkedBy : null,
      s.sourceId,
      s.createdAt,
      s.assigneeId && checklistBoard && memberExists(ctx, s.assigneeId) ? s.assigneeId : null,
      s.startAt,
      s.dueAt,
    ],
  )
}

function memberExists(ctx: Ctx, id: string | null): boolean {
  if (!id) return false
  return !!ctx.db.get('SELECT id FROM members WHERE id = ?', [id])
}

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/

function snapStr(v: unknown, max: number, what: string, required = false): string | null {
  if (v === undefined || v === null) {
    if (required) throw badRequest(`${what} is required`)
    return null
  }
  if (typeof v !== 'string') throw badRequest(`${what} must be text`)
  return v.slice(0, max)
}

function parseItemSnapshot(raw: unknown, checklistId: string): CheckItemSnapshot {
  if (!raw || typeof raw !== 'object') throw badRequest('Missing deleted item')
  const o = raw as Record<string, unknown>
  const id = snapStr(o.id, 80, 'Item id', true)!
  if (!ID_RE.test(id)) throw badRequest('Bad item id')
  const text = cleanItem(snapStr(o.text, 1000, 'Item text', true) ?? '')
  const position = typeof o.position === 'number' && Number.isFinite(o.position) ? o.position : 0
  return {
    id,
    checklistId,
    text,
    checked: o.checked === true,
    position,
    checkedAt: snapStr(o.checkedAt, 40, 'checkedAt'),
    checkedBy: snapStr(o.checkedBy, 80, 'checkedBy'),
    sourceId: snapStr(o.sourceId, 200, 'sourceId'),
    createdAt: snapStr(o.createdAt, 40, 'createdAt') ?? new Date().toISOString(),
    assigneeId: snapStr(o.assigneeId, 80, 'assigneeId'),
    startAt: snapStr(o.startAt, 40, 'startAt'),
    dueAt: snapStr(o.dueAt, 40, 'dueAt'),
  }
}

export function deleteChecklist(ctx: Ctx, actor: Actor, checklistId: string): ChecklistSnapshot {
  const cl = getChecklist(ctx, checklistId)
  const snapshotItems = ctx.db.all<CheckItemRow>('SELECT * FROM check_items WHERE checklist_id = ? ORDER BY position', [checklistId])
  const { card } = cardWithAccess(ctx, actor.member, cl.card_id, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Delete checklist "' + cl.title + '"',
      payload: { kind: 'delete_checklist', checklistId },
      before: { cardTitle: card.title, checklistId, title: cl.title },
      after: { cardTitle: card.title, checklistId, deleted: true },
    }),
  )
  ctx.db.tx(() => {
    ctx.db.run('DELETE FROM checklists WHERE id = ?', [checklistId])
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [ctx.now().toISOString(), card.id])
    logActivity(ctx, {
      boardId: card.board_id,
      cardId: card.id,
      memberId: actor.member.id,
      type: 'checklist_removed',
      data: { card: cardRef(card), checklist: { id: cl.id, title: cl.title }, before: cl.title, after: null },
    })
  })
  publish(ctx, actor, card.board_id, card.id)
  return {
    id: cl.id,
    cardId: cl.card_id,
    title: cl.title,
    position: cl.position,
    sourceId: cl.source_id ?? null,
    createdAt: cl.created_at,
    items: snapshotItems.map(itemSnapshot),
  }
}

/** Undo a checklist deletion: re-inserts the checklist and all of its items exactly as they were. */
export function restoreChecklist(ctx: Ctx, actor: Actor, cardId: string, raw: unknown): Checklist {
  const { card } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Restore checklist on "' + card.title + '"',
      payload: { kind: 'restore_checklist', cardId, raw },
      before: { cardTitle: card.title },
      after: { cardTitle: card.title, restored: true },
    }),
  )
  if (!raw || typeof raw !== 'object') throw badRequest('Missing deleted checklist')
  const o = raw as Record<string, unknown>
  const id = snapStr(o.id, 80, 'Checklist id', true)!
  if (!ID_RE.test(id)) throw badRequest('Bad checklist id')
  if (ctx.db.get('SELECT id FROM checklists WHERE id = ?', [id])) throw conflict('That checklist is already on the card')
  const title = cleanTitle(snapStr(o.title, 200, 'Checklist title') ?? undefined)
  const position = typeof o.position === 'number' && Number.isFinite(o.position) ? o.position : 0
  const sourceId = snapStr(o.sourceId, 200, 'sourceId')
  const createdAt = snapStr(o.createdAt, 40, 'createdAt') ?? ctx.now().toISOString()
  const rawItems = Array.isArray(o.items) ? o.items : []
  if (rawItems.length > 1000) throw badRequest('Too many items')
  const items = rawItems.map((it) => parseItemSnapshot(it, id))
  ctx.db.tx(() => {
    ctx.db.run('INSERT INTO checklists (id, card_id, title, position, source_id, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
      id,
      cardId,
      title,
      position,
      sourceId,
      createdAt,
    ])
    for (const it of items) {
      if (ctx.db.get('SELECT id FROM check_items WHERE id = ?', [it.id])) throw conflict('A checklist item with that id already exists')
      insertItemSnapshot(ctx, id, it)
    }
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [ctx.now().toISOString(), cardId])
    logActivity(ctx, {
      boardId: card.board_id,
      cardId,
      memberId: actor.member.id,
      type: 'checklist_added',
      data: { card: cardRef(card), checklist: { id, title }, restored: true, before: null, after: title },
    })
  })
  publish(ctx, actor, card.board_id, cardId)
  const rows = ctx.db.all<CheckItemRow>('SELECT * FROM check_items WHERE checklist_id = ? ORDER BY position', [id])
  return checklistDto(ctx, getChecklist(ctx, id), rows)
}

/** Undo a checklist item deletion: re-inserts the item with its original id, text, state, owner, dates and position. */
export function restoreCheckItem(ctx: Ctx, actor: Actor, checklistId: string, raw: unknown): CheckItem {
  const cl = getChecklist(ctx, checklistId)
  const { card } = cardWithAccess(ctx, actor.member, cl.card_id, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Restore checklist item on "' + card.title + '"',
      payload: { kind: 'restore_check_item', checklistId, raw },
      before: { cardTitle: card.title },
      after: { cardTitle: card.title, restored: true },
    }),
  )
  const snap = parseItemSnapshot(raw, checklistId)
  if (ctx.db.get('SELECT id FROM check_items WHERE id = ?', [snap.id])) throw conflict('That checklist item is already there')
  ctx.db.tx(() => {
    insertItemSnapshot(ctx, checklistId, snap)
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [ctx.now().toISOString(), card.id])
    logActivity(ctx, {
      boardId: card.board_id,
      cardId: card.id,
      memberId: actor.member.id,
      type: 'checkitem_added',
      data: { card: cardRef(card), checklist: cl.title, text: snap.text, restored: true, before: null, after: snap.text },
    })
  })
  publish(ctx, actor, card.board_id, card.id)
  return itemDto(ctx, getItem(ctx, snap.id))
}

export function createCheckItem(
  ctx: Ctx,
  actor: Actor,
  checklistId: string,
  input: { text: string; index?: number },
): CheckItem {
  const cl = getChecklist(ctx, checklistId)
  const { card } = cardWithAccess(ctx, actor.member, cl.card_id, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Add checklist item "' + String(input.text ?? '').slice(0, 120) + '"',
      payload: { kind: 'create_check_item', checklistId, input },
      before: { cardTitle: card.title, checklistId },
      after: { cardTitle: card.title, text: input.text },
    }),
  )
  const text = cleanItem(input.text)
  const at = ctx.now().toISOString()
  const row = ctx.db.tx(() => {
    const count = positions(ctx, 'check_items', 'checklist_id', checklistId).length
    const position = place(ctx, 'check_items', 'checklist_id', checklistId, input.index ?? count)
    const item: CheckItemRow = {
      id: newId('ci'),
      checklist_id: checklistId,
      text,
      checked: 0,
      position,
      checked_at: null,
      checked_by: null,
      source_id: null,
      created_at: at,
      assignee_id: null,
      due_at: null,
    }
    ctx.db.run(
      `INSERT INTO check_items (id, checklist_id, text, checked, position, created_at) VALUES (?, ?, ?, 0, ?, ?)`,
      [item.id, checklistId, text, position, at],
    )
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [at, card.id])
    logActivity(ctx, {
      boardId: card.board_id,
      cardId: card.id,
      memberId: actor.member.id,
      type: 'checkitem_added',
      data: { card: cardRef(card), checklist: cl.title, text, before: null, after: text },
    })
    return item
  })
  publish(ctx, actor, card.board_id, card.id)
  return itemDto(ctx, row)
}

export function updateCheckItem(
  ctx: Ctx,
  actor: Actor,
  itemId: string,
  input: { text?: string; checked?: boolean; index?: number; checklistId?: string; assigneeId?: string | null; startAt?: string | null; dueAt?: string | null },
): CheckItem {
  const item = getItem(ctx, itemId)
  const cl = getChecklist(ctx, item.checklist_id)
  const { card, access } = cardWithAccess(ctx, actor.member, cl.card_id, 'edit')
  const at = ctx.now().toISOString()
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Update checklist item "' + item.text.slice(0, 120) + '"',
      payload: { kind: 'update_check_item', itemId, input },
      before: { cardTitle: card.title, itemId, text: item.text, checked: Boolean(item.checked) },
      after: { cardTitle: card.title, itemId, text: input.text ?? item.text, checked: input.checked ?? Boolean(item.checked) },
    }),
  )
  ctx.db.tx(() => {
    let text = item.text
    if (input.text !== undefined) text = cleanItem(input.text)
    let checked = item.checked
    let checkedAt = item.checked_at
    let checkedBy = item.checked_by
    if (input.checked !== undefined && (input.checked ? 1 : 0) !== item.checked) {
      checked = input.checked ? 1 : 0
      checkedAt = input.checked ? at : null
      checkedBy = input.checked ? actor.member.id : null
      logActivity(ctx, {
        boardId: card.board_id,
        cardId: card.id,
        memberId: actor.member.id,
        type: input.checked ? 'checkitem_checked' : 'checkitem_unchecked',
        data: {
          card: cardRef(card),
          checklist: cl.title,
          text,
          before: input.checked ? 'unchecked' : 'checked',
          after: input.checked ? 'checked' : 'unchecked',
        },
      })
    }
    let checklistId = item.checklist_id
    if (input.checklistId && input.checklistId !== item.checklist_id) {
      const dest = getChecklist(ctx, input.checklistId)
      if (dest.card_id !== cl.card_id) throw badRequest('Move the item within the same card')
      checklistId = dest.id
    }
    let assigneeId = item.assignee_id
    if (input.assigneeId !== undefined) {
      if (input.assigneeId === null || input.assigneeId === '') assigneeId = null
      else if (input.assigneeId === item.assignee_id) {
        // Keeping the stored assignee, even while that assignment is inactive, must not fail the edit.
        assigneeId = item.assignee_id
      } else {
        const person = requireMember(ctx, input.assigneeId)
        if (person.deactivated_at) throw badRequest('That person is deactivated')
        if (!accessFor(ctx, person, access.board).canView) throw badRequest('That person cannot see this board')
        assigneeId = person.id
      }
      if (assigneeId !== item.assignee_id && assigneeId) {
        notify(ctx, {
          memberId: assigneeId,
          type: 'assigned',
          boardId: card.board_id,
          cardId: card.id,
          actorId: actor.member.id,
          data: { cardTitle: card.title, boardTitle: access.board.title, item: text },
        })
        logActivity(ctx, {
          boardId: card.board_id,
          cardId: card.id,
          memberId: actor.member.id,
          type: 'checkitem_assigned',
          data: {
          card: cardRef(card),
          checklist: cl.title,
          text,
          memberId: assigneeId,
          before: item.assignee_id ? memberNameOf(ctx, item.assignee_id) : null,
          after: assigneeId ? memberNameOf(ctx, assigneeId) : null,
        },
        })
      }
    }
    let startAt = item.start_at ?? null
    if (input.startAt !== undefined) {
      startAt = normalizeDate(input.startAt, 'Start date')
      if (startAt !== (item.start_at ?? null)) {
        logActivity(ctx, {
          boardId: card.board_id,
          cardId: card.id,
          memberId: actor.member.id,
          type: 'checkitem_start',
          data: { card: cardRef(card), checklist: cl.title, text, startAt },
        })
      }
    }
    let dueAt = item.due_at
    if (input.dueAt !== undefined) {
      dueAt = normalizeDate(input.dueAt, 'Due date')
      if (dueAt !== item.due_at) {
        logActivity(ctx, {
          boardId: card.board_id,
          cardId: card.id,
          memberId: actor.member.id,
          type: 'checkitem_due',
          data: { card: cardRef(card), checklist: cl.title, text, dueAt },
        })
      }
    }
    let position = item.position
    if (input.index !== undefined || checklistId !== item.checklist_id) {
      const count = positions(ctx, 'check_items', 'checklist_id', checklistId, item.id).length
      position = place(ctx, 'check_items', 'checklist_id', checklistId, input.index ?? count, item.id)
    }
    ctx.db.run(
      `UPDATE check_items SET text = ?, checked = ?, checked_at = ?, checked_by = ?, checklist_id = ?, position = ?, assignee_id = ?, start_at = ?, due_at = ? WHERE id = ?`,
      [text, checked, checkedAt, checkedBy, checklistId, position, assigneeId, startAt, dueAt, itemId],
    )
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [at, card.id])
  })
  publish(ctx, actor, card.board_id, card.id)
  return itemDto(ctx, getItem(ctx, itemId))
}

export function deleteCheckItem(ctx: Ctx, actor: Actor, itemId: string): CheckItemSnapshot {
  const item = getItem(ctx, itemId)
  const cl = getChecklist(ctx, item.checklist_id)
  const card = getCardRow(ctx, cl.card_id)
  cardWithAccess(ctx, actor.member, card.id, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Delete checklist item "' + item.text.slice(0, 120) + '"',
      payload: { kind: 'delete_check_item', itemId },
      before: { cardTitle: card.title, itemId, text: item.text },
      after: { cardTitle: card.title, itemId, deleted: true },
    }),
  )
  ctx.db.tx(() => {
    ctx.db.run('DELETE FROM check_items WHERE id = ?', [itemId])
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [ctx.now().toISOString(), card.id])
    logActivity(ctx, {
      boardId: card.board_id,
      cardId: card.id,
      memberId: actor.member.id,
      type: 'checkitem_removed',
      data: { card: cardRef(card), checklist: cl.title, text: item.text, before: item.text, after: null },
    })
  })
  publish(ctx, actor, card.board_id, card.id)
  return itemSnapshot(item)
}

/**
 * Adds a checklist item to a card, creating the card's first checklist when it has none.
 * Agents under default gates get ONE proposal covering both the new checklist and the item.
 */
export function addChecklistItemToCard(
  ctx: Ctx,
  actor: Actor,
  cardId: string,
  text: string,
  checklistId?: string,
): CheckItem {
  const { card } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  const existing = ctx.db.all<{ id: string }>('SELECT id FROM checklists WHERE card_id = ? ORDER BY position, id', [cardId])
  if (checklistId) {
    if (!existing.some((c) => c.id === checklistId)) throw badRequest('That checklist is not on this card')
    return createCheckItem(ctx, actor, checklistId, { text })
  }
  if (existing.length > 0) return createCheckItem(ctx, actor, existing[0].id, { text })
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Add checklist item "' + text.slice(0, 120) + '"',
      payload: { kind: 'add_checklist_item_new', cardId, text },
      before: { cardTitle: card.title },
      after: { cardTitle: card.title, text },
    }),
  )
  const exec: Actor = { ...actor, bypassApprovalGates: true }
  let item!: CheckItem
  ctx.db.tx(() => {
    const cl = createChecklist(ctx, exec, cardId, {})
    item = createCheckItem(ctx, exec, cl.id, { text })
  })
  return item
}
