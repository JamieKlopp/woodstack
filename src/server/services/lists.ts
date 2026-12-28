import type { Ctx } from '../context'
import type { List } from '../../shared/types'
import { parseHex } from '../../shared/color'
import { newId } from '../util/ids'
import { badRequest, notFound } from '../util/errors'
import { evenPositions, positionAt } from '../util/positions'
import { logActivity } from './activity'
import { enforceGate, maybeGateAgentWrite, maybeGateArchiveListCards, maybeGateListArchive, maybeGateListDelete } from './approvals'
import { listDto } from './dto'
import { requireBoardAccess } from './permissions'
import type { Actor, ListRow } from './rows'
import { purgeOrphanFiles } from './files'

export function getListRow(ctx: Ctx, listId: string): ListRow {
  const l = ctx.db.get<ListRow>('SELECT * FROM lists WHERE id = ?', [listId])
  if (!l) throw notFound('List')
  return l
}

function publish(ctx: Ctx, actor: Actor, boardId: string) {
  ctx.bus.publish({ type: 'board', boardId, clientId: actor.clientId })
  ctx.bus.publish({ type: 'boards', boardId, clientId: actor.clientId })
}

function cleanTitle(raw: string): string {
  const t = raw.replace(/\s+/g, ' ').trim().slice(0, 120)
  if (!t) throw badRequest('List title is required')
  return t
}

function activeListPositions(ctx: Ctx, boardId: string, excludeId?: string) {
  return ctx.db.all<{ id: string; position: number }>(
    `SELECT id, position FROM lists WHERE board_id = ? AND archived_at IS NULL ${excludeId ? 'AND id != ?' : ''}
     ORDER BY position`,
    excludeId ? [boardId, excludeId] : [boardId],
  )
}

function placeAt(ctx: Ctx, boardId: string, index: number, excludeId?: string): number {
  let siblings = activeListPositions(ctx, boardId, excludeId)
  let pos = positionAt(
    siblings.map((s) => s.position),
    index,
  )
  if (pos === null) {
    const even = evenPositions(siblings.length)
    siblings.forEach((s, i) => ctx.db.run('UPDATE lists SET position = ? WHERE id = ?', [even[i], s.id]))
    siblings = activeListPositions(ctx, boardId, excludeId)
    pos = positionAt(
      siblings.map((s) => s.position),
      index,
    )!
  }
  return pos
}

export function createList(ctx: Ctx, actor: Actor, boardId: string, input: { title: string; index?: number }): List {
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: boardId,
      cardId: null,
      operation: 'agent_change',
      summary: 'Create list "' + String(input.title ?? '').slice(0, 120) + '"',
      payload: { kind: 'create_list', boardId, input },
      before: null,
      after: { title: input.title },
    }),
  )
  const title = cleanTitle(input.title)
  const at = ctx.now().toISOString()
  const row = ctx.db.tx(() => {
    const count = activeListPositions(ctx, boardId).length
    const position = placeAt(ctx, boardId, input.index ?? count)
    const l: ListRow = {
      id: newId('ls'),
      board_id: boardId,
      title,
      position,
      source_id: null,
      created_at: at,
      updated_at: at,
      archived_at: null,
      color: null,
      collapsed: 0,
    }
    ctx.db.run(
      'INSERT INTO lists (id, board_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [l.id, l.board_id, l.title, l.position, at, at],
    )
    logActivity(ctx, { boardId, memberId: actor.member.id, type: 'list_created', data: { list: { id: l.id, title } } })
    return l
  })
  publish(ctx, actor, boardId)
  return listDto(row)
}

export function renameList(ctx: Ctx, actor: Actor, listId: string, title: string): List {
  return updateList(ctx, actor, listId, { title })
}

export function updateList(
  ctx: Ctx,
  actor: Actor,
  listId: string,
  input: { title?: string; color?: string | null; collapsed?: boolean },
): List {
  const l = getListRow(ctx, listId)
  requireBoardAccess(ctx, actor.member, l.board_id, 'edit')
  const title = input.title !== undefined ? cleanTitle(input.title) : l.title
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: l.board_id,
      cardId: null,
      operation: 'agent_change',
      summary: 'Update list "' + l.title + '"',
      payload: { kind: 'update_list', listId, input },
      before: { listId, title: l.title },
      after: { listId, title: input.title ?? l.title },
    }),
  )
  let color = l.color
  if (input.color !== undefined) {
    if (input.color === null || input.color === '') color = null
    else {
      const hex = parseHex(input.color)
      if (!hex) throw badRequest('List color must be a color like #fcbd56')
      color = hex
    }
  }
  const collapsed = input.collapsed !== undefined ? (input.collapsed ? 1 : 0) : l.collapsed
  const at = ctx.now().toISOString()
  ctx.db.tx(() => {
    ctx.db.run('UPDATE lists SET title = ?, color = ?, collapsed = ?, updated_at = ? WHERE id = ?', [
      title,
      color,
      collapsed,
      at,
      listId,
    ])
    if (title !== l.title) {
      logActivity(ctx, {
        boardId: l.board_id,
        memberId: actor.member.id,
        type: 'list_renamed',
        data: { list: { id: listId, title }, from: l.title },
      })
    }
  })
  publish(ctx, actor, l.board_id)
  return listDto(getListRow(ctx, listId))
}

export function moveList(ctx: Ctx, actor: Actor, listId: string, index: number): List {
  const l = getListRow(ctx, listId)
  requireBoardAccess(ctx, actor.member, l.board_id, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: l.board_id,
      cardId: null,
      operation: 'agent_change',
      summary: 'Move list "' + l.title + '"',
      payload: { kind: 'move_list', listId, index },
      before: { listId, title: l.title },
      after: { listId, index },
    }),
  )
  if (l.archived_at) throw badRequest('Restore the list before moving it')
  const before = activeListPositions(ctx, l.board_id).findIndex((s) => s.id === listId)
  const at = ctx.now().toISOString()
  ctx.db.tx(() => {
    const position = placeAt(ctx, l.board_id, index, listId)
    ctx.db.run('UPDATE lists SET position = ?, updated_at = ? WHERE id = ?', [position, at, listId])
    if (before !== index) {
      logActivity(ctx, {
        boardId: l.board_id,
        memberId: actor.member.id,
        type: 'list_moved',
        data: { list: { id: listId, title: l.title }, from: before, to: index },
      })
    }
  })
  publish(ctx, actor, l.board_id)
  return listDto(getListRow(ctx, listId))
}

export function setListArchived(ctx: Ctx, actor: Actor, listId: string, archived: boolean): List {
  const l = getListRow(ctx, listId)
  requireBoardAccess(ctx, actor.member, l.board_id, 'edit')
  if (!!l.archived_at === archived) return listDto(l)
  enforceGate(maybeGateListArchive(ctx, actor, listId, archived))
  const at = ctx.now().toISOString()
  ctx.db.tx(() => {
    if (archived) {
      ctx.db.run('UPDATE lists SET archived_at = ?, updated_at = ? WHERE id = ?', [at, at, listId])
    } else {
      // Restore at the end of the board so it does not jump into the middle unexpectedly.
      const count = activeListPositions(ctx, l.board_id).length
      const position = placeAt(ctx, l.board_id, count)
      ctx.db.run('UPDATE lists SET archived_at = NULL, position = ?, updated_at = ? WHERE id = ?', [position, at, listId])
    }
    logActivity(ctx, {
      boardId: l.board_id,
      memberId: actor.member.id,
      type: archived ? 'list_archived' : 'list_restored',
      data: { list: { id: listId, title: l.title } },
    })
  })
  publish(ctx, actor, l.board_id)
  return listDto(getListRow(ctx, listId))
}

/** Archives every open card in a list; returns their ids so the client can undo. */
export function archiveAllCards(ctx: Ctx, actor: Actor, listId: string): string[] {
  const l = getListRow(ctx, listId)
  requireBoardAccess(ctx, actor.member, l.board_id, 'edit')
  enforceGate(maybeGateArchiveListCards(ctx, actor, listId))
  const ids = ctx.db
    .all<{ id: string }>('SELECT id FROM cards WHERE list_id = ? AND archived_at IS NULL ORDER BY position', [listId])
    .map((r) => r.id)
  if (ids.length === 0) return []
  const at = ctx.now().toISOString()
  ctx.db.tx(() => {
    ctx.db.run('UPDATE cards SET archived_at = ?, updated_at = ? WHERE list_id = ? AND archived_at IS NULL', [at, at, listId])
    logActivity(ctx, {
      boardId: l.board_id,
      memberId: actor.member.id,
      type: 'list_cards_archived',
      data: { list: { id: listId, title: l.title }, count: ids.length },
    })
  })
  publish(ctx, actor, l.board_id)
  return ids
}

/** Permanently deletes an archived list and every card in it. Board admins only. */
export async function deleteList(ctx: Ctx, actor: Actor, listId: string): Promise<void> {
  const l = getListRow(ctx, listId)
  requireBoardAccess(ctx, actor.member, l.board_id, 'admin')
  enforceGate(maybeGateListDelete(ctx, actor, listId))
  if (!l.archived_at) throw badRequest('Archive the list before deleting it permanently')
  const keys = ctx.db.all<{ storage_key: string | null; thumb_key: string | null }>(
    'SELECT a.storage_key, a.thumb_key FROM attachments a JOIN cards c ON c.id = a.card_id WHERE c.list_id = ?',
    [listId],
  )
  const cardCount = ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cards WHERE list_id = ?', [listId])!.n
  ctx.db.tx(() => {
    ctx.db.run('DELETE FROM notifications WHERE card_id IN (SELECT id FROM cards WHERE list_id = ?)', [listId])
    ctx.db.run('DELETE FROM lists WHERE id = ?', [listId])
    logActivity(ctx, {
      boardId: l.board_id,
      memberId: actor.member.id,
      type: 'list_deleted',
      data: { list: { id: listId, title: l.title }, cards: cardCount },
    })
  })
  await purgeOrphanFiles(ctx, keys.flatMap((k) => [k.storage_key, k.thumb_key]))
  publish(ctx, actor, l.board_id)
}
