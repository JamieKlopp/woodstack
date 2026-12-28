import { enforceGate, maybeGateAgentWrite } from './approvals'
import type { Ctx } from '../context'
import type { CardRelation } from '../../shared/types'
import { newId } from '../util/ids'
import { badRequest, notFound } from '../util/errors'
import { logActivity } from './activity'
import { cardRef, cardWithAccess, getCardDetail, getCardRow } from './cards'
import { requireBoardAccess } from './permissions'
import type { Actor } from './rows'

function publish(ctx: Ctx, actor: Actor, boardId: string, cardId: string) {
  ctx.bus.publish({ type: 'board', boardId, cardId, clientId: actor.clientId })
}

/** Accepts a card id or a Waypoint card URL such as /b/…/c/cd_…. */
export function cardIdFromRef(raw: string): string {
  const text = raw.trim()
  const fromPath = text.match(/\/c\/([^/?#]+)/)
  if (fromPath) {
    try {
      return decodeURIComponent(fromPath[1])
    } catch {
      return fromPath[1]
    }
  }
  return text
}

export function addCardLink(ctx: Ctx, actor: Actor, fromCardId: string, targetRef: string): CardRelation {
  const { card: from, access } = cardWithAccess(ctx, actor.member, fromCardId, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: from.board_id,
      cardId: from.id,
      operation: 'agent_change',
      summary: 'Link card "' + from.title + '"',
      payload: { kind: 'add_card_link', fromCardId, targetRef },
      before: { cardTitle: from.title },
      after: { cardTitle: from.title, targetRef },
    }),
  )
  const targetId = cardIdFromRef(targetRef)
  if (targetId === from.id) throw badRequest('A card cannot link to itself')
  const target = getCardRow(ctx, targetId)
  requireBoardAccess(ctx, actor.member, target.board_id, 'view')
  const existing = ctx.db.get<{ id: string }>('SELECT id FROM card_links WHERE from_card_id = ? AND to_card_id = ?', [
    from.id,
    target.id,
  ])
  if (existing) throw badRequest('Those cards are already linked')
  const at = ctx.now().toISOString()
  const id = newId('lk')
  ctx.db.tx(() => {
    ctx.db.run('INSERT INTO card_links (id, from_card_id, to_card_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)', [
      id,
      from.id,
      target.id,
      actor.member.id,
      at,
    ])
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [at, from.id])
    logActivity(ctx, {
      boardId: from.board_id,
      cardId: from.id,
      memberId: actor.member.id,
      type: 'card_linked',
      data: { card: cardRef(from), target: cardRef(target), board: access.board.title },
    })
  })
  publish(ctx, actor, from.board_id, from.id)
  if (target.board_id !== from.board_id) publish(ctx, actor, target.board_id, target.id)
  const detail = getCardDetail(ctx, actor.member, from.id)
  const link = detail.links.find((item) => item.id === id)
  if (!link) throw notFound('Link')
  return link
}

export function removeCardLink(ctx: Ctx, actor: Actor, linkId: string): void {
  const link = ctx.db.get<{ id: string; from_card_id: string; to_card_id: string }>('SELECT * FROM card_links WHERE id = ?', [
    linkId,
  ])
  if (!link) throw notFound('Link')
  const from = getCardRow(ctx, link.from_card_id)
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: from.board_id,
      cardId: from.id,
      operation: 'agent_change',
      summary: 'Remove card link',
      payload: { kind: 'remove_card_link', linkId },
      before: { linkId },
      after: { linkId, removed: true },
    }),
  )
  const target = getCardRow(ctx, link.to_card_id)
  let allowed = false
  try {
    cardWithAccess(ctx, actor.member, from.id, 'edit')
    allowed = true
  } catch {
    cardWithAccess(ctx, actor.member, target.id, 'edit')
    allowed = true
  }
  if (!allowed) throw notFound('Link')
  ctx.db.tx(() => {
    ctx.db.run('DELETE FROM card_links WHERE id = ?', [linkId])
    logActivity(ctx, {
      boardId: from.board_id,
      cardId: from.id,
      memberId: actor.member.id,
      type: 'card_unlinked',
      data: { card: cardRef(from), target: cardRef(target) },
    })
  })
  publish(ctx, actor, from.board_id, from.id)
  if (target.board_id !== from.board_id) publish(ctx, actor, target.board_id, target.id)
}
