import { enforceGate, maybeGateAgentWrite } from './approvals'
import type { Ctx } from '../context'
import type { CardSummary, CardTemplateSummary } from '../../shared/types'
import { newId } from '../util/ids'
import { badRequest, notFound } from '../util/errors'
import { logActivity } from './activity'
import { cardWithAccess, createCard, getCardRow } from './cards'
import { createCheckItem, createChecklist } from './checklists'
import { addCardMember, setCardLabel } from './cards'
import { requireBoardAccess } from './permissions'
import type { Actor } from './rows'

interface TemplatePayload {
  description: string
  labelIds: string[]
  memberIds: string[]
  checklists: Array<{ title: string; items: string[] }>
}

function publish(ctx: Ctx, actor: Actor, boardId: string) {
  ctx.bus.publish({ type: 'board', boardId, clientId: actor.clientId })
}

export function saveCardTemplate(ctx: Ctx, actor: Actor, cardId: string): CardTemplateSummary {
  const { card } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  const labelIds = ctx.db.all<{ label_id: string }>('SELECT label_id FROM card_labels WHERE card_id = ?', [card.id]).map((r) => r.label_id)
  const memberIds = ctx.db
    .all<{ member_id: string }>('SELECT member_id FROM card_members WHERE card_id = ?', [card.id])
    .map((r) => r.member_id)
  const lists = ctx.db.all<{ id: string; title: string }>('SELECT id, title FROM checklists WHERE card_id = ? ORDER BY position', [card.id])
  const payload: TemplatePayload = {
    description: card.description,
    labelIds,
    memberIds,
    checklists: lists.map((list) => ({
      title: list.title,
      items: ctx.db
        .all<{ text: string }>('SELECT text FROM check_items WHERE checklist_id = ? ORDER BY position', [list.id])
        .map((item) => item.text),
    })),
  }
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Save card template "' + card.title + '"',
      payload: { kind: 'save_card_template', cardId: card.id },
      before: { cardTitle: card.title },
      after: { cardTitle: card.title, template: true },
    }),
  )
  const id = newId('tp')
  const at = ctx.now().toISOString()
  ctx.db.run(
    'INSERT INTO card_templates (id, board_id, title, description, payload, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, card.board_id, card.title, card.description, JSON.stringify(payload), actor.member.id, at],
  )
  logActivity(ctx, {
    boardId: card.board_id,
    cardId: card.id,
    memberId: actor.member.id,
    type: 'template_saved',
    data: { title: card.title },
  })
  publish(ctx, actor, card.board_id)
  return { id, boardId: card.board_id, title: card.title }
}

export function createCardFromTemplate(
  ctx: Ctx,
  actor: Actor,
  listId: string,
  templateId: string,
  title?: string,
): CardSummary {
  const template = ctx.db.get<{ id: string; board_id: string; title: string; payload: string }>(
    'SELECT * FROM card_templates WHERE id = ?',
    [templateId],
  )
  if (!template) throw notFound('Template')
  requireBoardAccess(ctx, actor.member, template.board_id, 'view')
  {
    const list = ctx.db.get<{ board_id: string; title: string }>('SELECT board_id, title FROM lists WHERE id = ?', [listId])
    if (list) {
  enforceGate(
      maybeGateAgentWrite(ctx, actor, {
        boardId: list.board_id,
        cardId: null,
        operation: 'agent_change',
        summary: 'Create card from template "' + template.title + '"',
        payload: { kind: 'create_card_from_template', listId, templateId, title },
        before: null,
        after: { title: title ?? template.title },
      }),
    )
    }
  }
  let payload: TemplatePayload
  try {
    payload = JSON.parse(template.payload) as TemplatePayload
  } catch {
    throw badRequest('That template is unreadable')
  }
  const card = createCard(ctx, actor, listId, {
    title: title?.trim() || template.title,
    description: payload.description || '',
  })
  const full = getCardRow(ctx, card.id)
  if (full.board_id === template.board_id) {
    for (const labelId of payload.labelIds ?? []) {
      const exists = ctx.db.get('SELECT 1 AS x FROM labels WHERE id = ? AND board_id = ?', [labelId, full.board_id])
      if (exists) setCardLabel(ctx, actor, card.id, labelId, true)
    }
  }
  for (const memberId of payload.memberIds ?? []) {
    const onBoard = ctx.db.get('SELECT 1 AS x FROM board_members WHERE board_id = ? AND member_id = ?', [full.board_id, memberId])
    if (onBoard) addCardMember(ctx, actor, card.id, memberId)
  }
  for (const list of payload.checklists ?? []) {
    const checklist = createChecklist(ctx, actor, card.id, { title: list.title })
    for (const text of list.items ?? []) createCheckItem(ctx, actor, checklist.id, { text })
  }
  return card
}
