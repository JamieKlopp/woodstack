import type { Ctx } from '../context'
import { badRequest, notFound } from '../util/errors'
import { recordAudit } from './auditLog'
import {
  copyCard,
  getCardRow,
  moveCard,
  setCardArchived,
  type CopyCardInput,
} from './cards'
import { getListRow } from './lists'
import { requireBoardAccess } from './permissions'
import type { Actor, CardRow } from './rows'
import type { CardSummary } from '../../shared/types'
import { bulkMaxCards } from './rateLimit'
import { enforceGate, maybeGateBulkCards } from './approvals'

export interface BulkMoveCardsInput {
  cardIds: string[]
  targetListId: string
  /** Optional zero-based index of the first moved card in the target list; following cards keep their order after it. */
  index?: number
}

export interface BulkCopyCardsInput {
  cardIds: string[]
  targetListId: string
  index?: number
  keepChecklists?: boolean
  keepAttachments?: boolean
  keepMembers?: boolean
  keepLabels?: boolean
}

export interface BulkCardsResult {
  boardId: string
  targetListId: string
  targetListTitle: string
  count: number
  cards: CardSummary[]
}

/** Default bulk cap; the effective cap is WOODSTACK_RATE_BULK_MAX_CARDS / admin override (default 100). */
export const MAX_BULK = 100

export function normalizeCardIds(raw: unknown, max: number = MAX_BULK): string[] {
  if (!Array.isArray(raw) || raw.length === 0) throw badRequest('cardIds must be a non-empty list of card ids')
  if (raw.length > max) throw badRequest('You can move or copy up to ' + max + ' cards at a time')
  const out: string[] = []
  for (const v of raw) {
    if (typeof v !== 'string' || !v.trim()) throw badRequest('cardIds must be a list of card ids')
    if (!out.includes(v.trim())) out.push(v.trim())
  }
  return out
}

function cardIndex(ctx: Ctx, card: CardRow): number {
  const siblings = ctx.db.all<{ id: string }>(
    'SELECT id FROM cards WHERE list_id = ? AND archived_at IS NULL ORDER BY position, id',
    [card.list_id],
  )
  return Math.max(0, siblings.findIndex((s) => s.id === card.id))
}

export interface BulkCardPosition {
  cardId: string
  listId: string
  index: number
  title: string
}

export function bulkCardPositions(ctx: Ctx, boardId: string, cardIds: string[]): BulkCardPosition[] {
  return cardIds.map((id) => {
    const card = getCardRow(ctx, id)
    if (card.board_id !== boardId) throw badRequest('All cards in a bulk operation must belong to this board')
    return { cardId: card.id, listId: card.list_id, index: cardIndex(ctx, card), title: card.title }
  })
}

function bypass(actor: Actor): Actor {
  return { ...actor, bypassApprovalGates: true }
}

/** Moves several cards to one list in a single transaction. Agents pause for approval under default gates. */
export function bulkMoveCards(ctx: Ctx, actor: Actor, boardId: string, input: BulkMoveCardsInput): BulkCardsResult {
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  const cardIds = normalizeCardIds(input.cardIds, bulkMaxCards(ctx))
  const target = getListRow(ctx, input.targetListId)
  if (target.archived_at) throw badRequest('That list is archived')
  requireBoardAccess(ctx, actor.member, target.board_id, 'edit')
  const before = bulkCardPositions(ctx, boardId, cardIds)
  for (const id of cardIds) {
    if (getCardRow(ctx, id).archived_at) throw badRequest('Restore archived cards before moving them')
  }
  enforceGate(maybeGateBulkCards(ctx, actor, boardId, 'bulk_move_cards', { cardIds, targetListId: target.id, index: input.index }, before, target.title))

  const exec = bypass(actor)
  const moved: CardSummary[] = []
  ctx.db.tx(() => {
    cardIds.forEach((id, i) => {
      const index = input.index === undefined ? Number.MAX_SAFE_INTEGER : input.index + i
      moved.push(moveCard(ctx, exec, id, { listId: target.id, index }))
    })
    recordAudit(ctx, {
      actor,
      boardId,
      actionType: 'cards.bulk_moved',
      summary: actor.member.display_name + ' moved ' + cardIds.length + ' card' + (cardIds.length === 1 ? '' : 's') + ' to "' + target.title + '"',
      before: { items: before },
      after: { targetListId: target.id, targetListTitle: target.title, cardIds },
    })
  })
  ctx.bus.publish({ type: 'board', boardId, clientId: actor.clientId })
  if (target.board_id !== boardId) ctx.bus.publish({ type: 'board', boardId: target.board_id, clientId: actor.clientId })
  return { boardId, targetListId: target.id, targetListTitle: target.title, count: moved.length, cards: moved }
}

/** Copies several cards into one list in a single transaction. Agents pause for approval under default gates. */
export function bulkCopyCards(ctx: Ctx, actor: Actor, boardId: string, input: BulkCopyCardsInput): BulkCardsResult {
  requireBoardAccess(ctx, actor.member, boardId, 'view')
  const cardIds = normalizeCardIds(input.cardIds, bulkMaxCards(ctx))
  const target = getListRow(ctx, input.targetListId)
  if (target.archived_at) throw badRequest('That list is archived')
  requireBoardAccess(ctx, actor.member, target.board_id, 'edit')
  const before = bulkCardPositions(ctx, boardId, cardIds)
  enforceGate(
    maybeGateBulkCards(
      ctx,
      actor,
      boardId,
      'bulk_copy_cards',
      {
        cardIds,
        targetListId: target.id,
        index: input.index,
        keepChecklists: input.keepChecklists,
        keepAttachments: input.keepAttachments,
        keepMembers: input.keepMembers,
        keepLabels: input.keepLabels,
      },
      before,
      target.title,
    ),
  )
  const exec = bypass(actor)
  const copies: CardSummary[] = []
  ctx.db.tx(() => {
    cardIds.forEach((id, i) => {
      const opts: CopyCardInput = {
        listId: target.id,
        index: input.index === undefined ? undefined : input.index + i,
        keepChecklists: input.keepChecklists,
        keepAttachments: input.keepAttachments,
        keepMembers: input.keepMembers,
        keepLabels: input.keepLabels,
      }
      copies.push(copyCard(ctx, exec, id, opts))
    })
    recordAudit(ctx, {
      actor,
      boardId: target.board_id,
      actionType: 'cards.bulk_copied',
      summary: actor.member.display_name + ' copied ' + cardIds.length + ' card' + (cardIds.length === 1 ? '' : 's') + ' to "' + target.title + '"',
      before: { items: before },
      after: { targetListId: target.id, targetListTitle: target.title, copiedCardIds: copies.map((c) => c.id) },
    })
  })
  ctx.bus.publish({ type: 'board', boardId: target.board_id, clientId: actor.clientId })
  return { boardId, targetListId: target.id, targetListTitle: target.title, count: copies.length, cards: copies }
}

/** Undo support: put moved cards back where they were. */
export function restoreBulkMovePositions(ctx: Ctx, actor: Actor, positions: BulkCardPosition[]): void {
  const exec = bypass(actor)
  ctx.db.tx(() => {
    for (const p of positions) {
      if (!ctx.db.get('SELECT id FROM cards WHERE id = ?', [p.cardId])) continue
      if (!ctx.db.get('SELECT id FROM lists WHERE id = ?', [p.listId])) throw notFound('List')
      moveCard(ctx, exec, p.cardId, { listId: p.listId, index: p.index })
    }
  })
}

/** Undo support: archive the copies created by an approved bulk copy. */
export function archiveBulkCopies(ctx: Ctx, actor: Actor, cardIds: string[]): void {
  const exec = bypass(actor)
  for (const id of cardIds) {
    const card = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [id])
    if (card && !card.archived_at) setCardArchived(ctx, exec, id, true)
  }
}
