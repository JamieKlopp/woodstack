import { evaluateBoardRules, evaluateDependencyUnblockedRules } from './rules'
import { dispatchBoardWebhookEvent } from './webhooks'
import type { Ctx } from '../context'
import type { CardDetail, CardRef, CardRelation, CardSummary, Checklist, Comment, JiraLink } from '../../shared/types'
import { newId } from '../util/ids'
import { badRequest, notFound } from '../util/errors'
import { evenPositions, positionAt } from '../util/positions'
import { parseHex } from '../../shared/color'
import { logActivity, cardActivity } from './activity'
import { enforceGate, maybeGateAgentWrite, maybeGateCardArchive, maybeGateCardDelete, maybeGateCardMove, maybeGateCardUpdate } from './approvals'
import { attachmentDto, buildCardSummaries } from './dto'
import { normalizeMiro, copyCardRows } from './boards'
import { getListRow } from './lists'
import { getMember } from './members'
import { notify, notifyMentions } from './notifications'
import { accessFor, getBoardRow, requireBoardAccess, type BoardAccess } from './permissions'
import type { Actor, AttachmentRow, BoardRow, CardRow, ChecklistRow, CheckItemRow, CommentRow, MemberRow } from './rows'
import { purgeOrphanFiles } from './files'
import { cascadeAutoSchedule, validateParentCard } from './timeline'

export function getCardRow(ctx: Ctx, cardId: string): CardRow {
  const c = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [cardId])
  if (!c) throw notFound('Card')
  return c
}

export function cardWithAccess(ctx: Ctx, member: MemberRow, cardId: string, level: 'view' | 'edit' | 'admin') {
  const card = getCardRow(ctx, cardId)
  const access = requireBoardAccess(ctx, member, card.board_id, level)
  return { card, access }
}

export function cardSummary(ctx: Ctx, cardId: string): CardSummary {
  return buildCardSummaries(ctx, [getCardRow(ctx, cardId)])[0]
}

export function cardRef(c: Pick<CardRow, 'id' | 'title' | 'number'>) {
  return { id: c.id, title: c.title, number: c.number }
}

function publish(ctx: Ctx, actor: Actor, boardId: string, cardId?: string) {
  ctx.bus.publish({ type: 'board', boardId, cardId, clientId: actor.clientId })
}

function cleanTitle(raw: string): string {
  const t = raw.replace(/\s+/g, ' ').trim().slice(0, 500)
  if (!t) throw badRequest('Card title is required')
  return t
}

export function normalizeDate(raw: string | null | undefined, field: string): string | null {
  if (raw === null || raw === undefined || raw === '') return null
  const t = Date.parse(raw)
  if (Number.isNaN(t)) throw badRequest(`${field} is not a valid date`)
  return new Date(t).toISOString()
}

function openCardPositions(ctx: Ctx, listId: string, excludeId?: string) {
  return ctx.db.all<{ id: string; position: number }>(
    `SELECT id, position FROM cards WHERE list_id = ? AND archived_at IS NULL ${excludeId ? 'AND id != ?' : ''}
     ORDER BY position`,
    excludeId ? [listId, excludeId] : [listId],
  )
}

/** Computes a position for `index` among open cards, renumbering the list when needed. */
export function cardPositionAt(ctx: Ctx, listId: string, index: number, excludeId?: string): number {
  let siblings = openCardPositions(ctx, listId, excludeId)
  let pos = positionAt(
    siblings.map((s) => s.position),
    index,
  )
  if (pos === null) {
    const all = ctx.db.all<{ id: string }>('SELECT id FROM cards WHERE list_id = ? ORDER BY position', [listId])
    const even = evenPositions(all.length)
    all.forEach((s, i) => ctx.db.run('UPDATE cards SET position = ? WHERE id = ?', [even[i], s.id]))
    siblings = openCardPositions(ctx, listId, excludeId)
    pos = positionAt(
      siblings.map((s) => s.position),
      index,
    )!
  }
  return pos
}

function takeCardNumber(ctx: Ctx, boardId: string): number {
  const b = ctx.db.get<{ next_card_number: number }>('SELECT next_card_number FROM boards WHERE id = ?', [boardId])!
  ctx.db.run('UPDATE boards SET next_card_number = next_card_number + 1 WHERE id = ?', [boardId])
  return b.next_card_number
}

export interface CreateCardInput {
  title: string
  index?: number
  description?: string
  startAt?: string | null
  dueAt?: string | null
  memberIds?: string[]
  /** Applied in the same step as creation (so a gated agent create keeps them when approved). */
  labelIds?: string[]
  percentComplete?: number
  isMilestone?: boolean
}

export function createCard(ctx: Ctx, actor: Actor, listId: string, input: CreateCardInput): CardSummary {
  const list = getListRow(ctx, listId)
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: list.board_id,
      operation: 'create_card',
      summary: 'Create card "' + String(input.title ?? '').trim().slice(0, 120) + '" in "' + list.title + '"',
      payload: { kind: 'create_card', listId, input, extra: { labelIds: input.labelIds, percentComplete: input.percentComplete, isMilestone: input.isMilestone } },
      before: { listId, listTitle: list.title },
      after: { title: input.title, listId, listTitle: list.title, description: input.description ?? '', startAt: input.startAt ?? null, dueAt: input.dueAt ?? null },
    }),
  )
  const access = requireBoardAccess(ctx, actor.member, list.board_id, 'edit')
  if (list.archived_at) throw badRequest('This list is archived')
  const title = cleanTitle(input.title)
  const at = ctx.now().toISOString()
  const card = ctx.db.tx(() => {
    const count = openCardPositions(ctx, listId).length
    const position = cardPositionAt(ctx, listId, input.index ?? count)
    const c: CardRow = {
      id: newId('cd'),
      board_id: list.board_id,
      list_id: listId,
      number: takeCardNumber(ctx, list.board_id),
      title,
      description: (input.description ?? '').slice(0, 50000),
      position,
      due_at: normalizeDate(input.dueAt, 'Due date'),
      due_complete: 0,
      start_at: normalizeDate(input.startAt, 'Start date'),
      cover_attachment_id: null,
      cover_cleared: 0,
      miro_url: null,
      source_id: null,
      source_short_link: null,
      created_by: actor.member.id,
      created_at: at,
      updated_at: at,
      archived_at: null,
      cover_size: 'banner',
      cover_color: null,
    }
    ctx.db.run(
      `INSERT INTO cards (id, board_id, list_id, number, title, description, position, due_at, due_complete, start_at,
         cover_attachment_id, cover_cleared, miro_url, created_by, created_at, updated_at)
       VALUES ($id, $board_id, $list_id, $number, $title, $description, $position, $due_at, $due_complete, $start_at,
         $cover_attachment_id, $cover_cleared, $miro_url, $created_by, $created_at, $updated_at)`,
      c as any,
    )
    logActivity(ctx, {
      boardId: list.board_id,
      cardId: c.id,
      memberId: actor.member.id,
      type: 'card_created',
      data: { card: cardRef(c), list: { id: list.id, title: list.title } },
    })
    for (const mid of input.memberIds ?? []) addMemberInTx(ctx, actor, c, access, mid)
    for (const lid of input.labelIds ?? []) {
      const label = ctx.db.get<{ board_id: string }>('SELECT board_id FROM labels WHERE id = ?', [lid])
      if (label && label.board_id === c.board_id) ctx.db.run('INSERT OR IGNORE INTO card_labels (card_id, label_id) VALUES (?, ?)', [c.id, lid])
    }
    if (input.percentComplete !== undefined && input.percentComplete !== null) {
      const pct = Math.max(0, Math.min(100, Math.round(input.percentComplete)))
      ctx.db.run('UPDATE cards SET percent_complete = ? WHERE id = ?', [pct, c.id])
    }
    if (input.isMilestone !== undefined) ctx.db.run('UPDATE cards SET is_milestone = ? WHERE id = ?', [input.isMilestone ? 1 : 0, c.id])
    if (c.description) notifyMentions(ctx, { text: c.description, actor: actor.member, card: c, boardTitle: access.board.title })
    return c
  })
  evaluateBoardRules(ctx, actor, list.board_id, 'card_created', card.id)
  if (card.due_at) evaluateBoardRules(ctx, actor, list.board_id, 'due_date_set', card.id)
  publish(ctx, actor, list.board_id, card.id)
  const createdSummary = cardSummary(ctx, card.id)
  dispatchBoardWebhookEvent(ctx, list.board_id, 'card.created', {
    cardId: createdSummary.id,
    cardNumber: createdSummary.number,
    title: createdSummary.title,
    listId: list.id,
    listTitle: list.title,
    actor: actor.member.display_name,
  })
  return createdSummary
}

export function getCardDetail(ctx: Ctx, member: MemberRow, cardId: string): CardDetail {
  const { card, access } = cardWithAccess(ctx, member, cardId, 'view')
  const summary = buildCardSummaries(ctx, [card])[0]
  const list = getListRow(ctx, card.list_id)
  const checklists = ctx.db.all<ChecklistRow>('SELECT * FROM checklists WHERE card_id = ? ORDER BY position', [cardId])
  const items = ctx.db.all<CheckItemRow>(
    `SELECT ci.* FROM check_items ci JOIN checklists cl ON cl.id = ci.checklist_id WHERE cl.card_id = ? ORDER BY ci.position`,
    [cardId],
  )
  const comments = ctx.db.all<CommentRow>('SELECT * FROM comments WHERE card_id = ? ORDER BY created_at DESC', [cardId])
  const attachments = ctx.db.all<AttachmentRow>(
    'SELECT * FROM attachments WHERE card_id = ? AND deleted_at IS NULL ORDER BY created_at DESC',
    [cardId],
  )
  return {
    ...summary,
    description: card.description,
    coverAttachmentId: card.cover_attachment_id,
    checklists: checklists.map(
      (cl): Checklist => ({
        id: cl.id,
        cardId: cl.card_id,
        title: cl.title,
        items: items
          .filter((i) => i.checklist_id === cl.id)
          .map((i) => ({
            id: i.id,
            checklistId: i.checklist_id,
            text: i.text,
            checked: !!i.checked,
            checkedAt: i.checked_at,
            checkedBy: i.checked_by,
            assigneeId: i.assignee_id,
            startAt: i.start_at ?? null,
            dueAt: i.due_at,
          })),
      }),
    ),
    comments: comments.map(commentDto),
    attachments: attachments.map(attachmentDto),
    links: cardRelations(ctx, cardId, 'out'),
    backlinks: cardRelations(ctx, cardId, 'in'),
    jiraLinks: jiraLinkDtos(ctx, cardId),
    activity: cardActivity(ctx, cardId),
    board: {
      id: access.board.id,
      title: access.board.title,
      color: access.board.color,
      canEdit: access.canEdit,
      canAdmin: access.canAdmin,
    },
    list: { id: list.id, title: list.title, archivedAt: list.archived_at },
  }
}

function cardRelations(ctx: Ctx, cardId: string, direction: 'out' | 'in'): CardRelation[] {
  const column = direction === 'out' ? 'from_card_id' : 'to_card_id'
  const other = direction === 'out' ? 'to_card_id' : 'from_card_id'
  const rows = ctx.db.all<{ id: string; other_id: string }>(
    `SELECT id, ${other} AS other_id FROM card_links WHERE ${column} = ? ORDER BY created_at`,
    [cardId],
  )
  return rows.flatMap((row) => {
    const ref = ctx.db.get<CardRef & { archived_at: string | null; list_archived: string | null }>(
      `SELECT c.id, c.board_id AS boardId, b.title AS boardTitle, l.title AS listTitle, c.number, c.title,
              c.archived_at, l.archived_at AS list_archived
       FROM cards c JOIN boards b ON b.id = c.board_id JOIN lists l ON l.id = c.list_id WHERE c.id = ?`,
      [row.other_id],
    )
    if (!ref) return []
    const card: CardRef = {
      id: ref.id,
      boardId: ref.boardId,
      boardTitle: ref.boardTitle,
      listTitle: ref.listTitle,
      number: ref.number,
      title: ref.title,
      archived: !!(ref.archived_at || ref.list_archived),
    }
    return [{ id: row.id, card }]
  })
}

function jiraLinkDtos(ctx: Ctx, cardId: string): JiraLink[] {
  return ctx.db
    .all<{
      id: string
      issue_key: string
      summary: string | null
      status_name: string | null
      status_category: string | null
      assignee_name: string | null
      due_at: string | null
      priority: string | null
      issue_url: string | null
      fetched_at: string | null
    }>('SELECT * FROM jira_links WHERE card_id = ? ORDER BY created_at', [cardId])
    .map((row) => ({
      id: row.id,
      issueKey: row.issue_key,
      summary: row.summary,
      status: row.status_name,
      statusCategory: row.status_category,
      assignee: row.assignee_name,
      dueAt: row.due_at,
      priority: row.priority,
      url: row.issue_url,
      fetchedAt: row.fetched_at,
    }))
}

export function commentDto(c: CommentRow): Comment {
  return {
    id: c.id,
    cardId: c.card_id,
    memberId: c.member_id,
    authorName: c.author_name,
    body: c.body,
    createdAt: c.created_at,
    editedAt: c.edited_at,
    parentCommentId: c.parent_comment_id ?? null,
  }
}

/** Short plain-text excerpt of a description, stored in activity details for before/after display. */
function excerpt(text: string | null): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > 280 ? clean.slice(0, 279) + '…' : clean
}

export interface UpdateCardInput {
  title?: string
  description?: string
  dueAt?: string | null
  dueComplete?: boolean
  startAt?: string | null
  miroUrl?: string | null
  coverAttachmentId?: string | null
  coverSize?: 'banner' | 'compact'
  coverColor?: string | null
  parentCardId?: string | null
  percentComplete?: number
  isMilestone?: boolean
  timelineOrder?: number | null
  autoSchedule?: boolean
}

export function updateCard(ctx: Ctx, actor: Actor, cardId: string, patch: UpdateCardInput): CardSummary {
  const { card, access } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  enforceGate(maybeGateCardUpdate(ctx, actor, cardId, patch))
  const next = { ...card }
  const events: Array<{ type: string; data: Record<string, unknown> }> = []
  if (patch.title !== undefined) {
    next.title = cleanTitle(patch.title)
    if (next.title !== card.title) events.push({ type: 'card_renamed', data: { from: card.title, to: next.title, before: card.title, after: next.title } })
  }
  if (patch.description !== undefined) {
    next.description = patch.description.slice(0, 50000)
    if (next.description !== card.description)
      events.push({ type: 'card_description', data: { before: excerpt(card.description), after: excerpt(next.description) } })
  }
  if (patch.dueAt !== undefined) {
    next.due_at = normalizeDate(patch.dueAt, 'Due date')
    if (next.due_at !== card.due_at) {
      events.push({ type: 'card_due', data: { from: card.due_at, to: next.due_at, before: card.due_at, after: next.due_at } })
      if (!next.due_at) next.due_complete = 0
    }
  }
  if (patch.dueComplete !== undefined) {
    next.due_complete = patch.dueComplete ? 1 : 0
    if (next.due_complete !== card.due_complete) events.push({ type: 'card_complete', data: { complete: !!next.due_complete, before: !next.due_complete, after: !!next.due_complete } })
  }
  if (patch.startAt !== undefined) {
    next.start_at = normalizeDate(patch.startAt, 'Start date')
    if (next.start_at !== card.start_at) events.push({ type: 'card_start', data: { from: card.start_at, to: next.start_at, before: card.start_at, after: next.start_at } })
  }
  if (patch.miroUrl !== undefined) {
    next.miro_url = normalizeMiro(patch.miroUrl)
    if (next.miro_url !== card.miro_url) events.push({ type: 'card_miro', data: { url: next.miro_url } })
  }
  if (patch.parentCardId !== undefined) {
    next.parent_card_id = validateParentCard(ctx, card.board_id, cardId, patch.parentCardId)
  }
  if (patch.isMilestone !== undefined) {
    next.is_milestone = patch.isMilestone ? 1 : 0
    if (next.is_milestone) {
      const anchor = next.due_at ?? next.start_at
      if (anchor) {
        next.start_at = anchor
        next.due_at = anchor
      }
    }
  }
  if (patch.percentComplete !== undefined) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(patch.percentComplete) || 0)))
    next.percent_complete = pct
    if (patch.dueComplete === undefined) {
      if (pct === 100) next.due_complete = 1
      else if (pct < 100 && next.due_complete) next.due_complete = 0
    }
  } else if (patch.dueComplete !== undefined) {
    if (patch.dueComplete && (next.percent_complete ?? 0) < 100) {
      next.percent_complete = 100
    } else if (!patch.dueComplete && (next.percent_complete ?? 0) === 100) {
      next.percent_complete = 0
    }
  }
  if (patch.timelineOrder !== undefined) {
    next.timeline_order = patch.timelineOrder === null ? null : Number(patch.timelineOrder)
  }
  if (next.start_at && next.due_at && Date.parse(next.start_at) > Date.parse(next.due_at)) {
    throw badRequest('The start date is after the due date')
  }
  if (patch.coverAttachmentId !== undefined) {
    if (patch.coverAttachmentId === null) {
      next.cover_attachment_id = null
      next.cover_cleared = 1
      if (card.cover_attachment_id) events.push({ type: 'card_cover', data: { removed: true } })
    } else {
      const a = ctx.db.get<AttachmentRow>('SELECT * FROM attachments WHERE id = ? AND card_id = ? AND deleted_at IS NULL', [
        patch.coverAttachmentId,
        cardId,
      ])
      if (!a || a.kind !== 'file' || !a.storage_key || !a.mime_type?.startsWith('image/')) {
        throw badRequest('Only an image attached to this card can be its cover')
      }
      next.cover_attachment_id = a.id
      next.cover_cleared = 0
      if (card.cover_attachment_id !== a.id) events.push({ type: 'card_cover', data: { attachment: a.name } })
    }
  }
  if (patch.coverSize !== undefined && patch.coverSize !== card.cover_size) {
    next.cover_size = patch.coverSize
    events.push({ type: 'card_cover', data: { size: patch.coverSize } })
  }
  if (patch.coverColor !== undefined) {
    const color = patch.coverColor === null || patch.coverColor === '' ? null : parseHex(patch.coverColor)
    if (patch.coverColor && !color) throw badRequest('Cover color must be a color like #fcbd56')
    next.cover_color = color
    if (color !== card.cover_color) events.push({ type: 'card_cover', data: { color } })
  }
  const at = ctx.now().toISOString()
  ctx.db.tx(() => {
    ctx.db.run(
      `UPDATE cards SET title = $title, description = $description, due_at = $due_at, due_complete = $due_complete,
         start_at = $start_at, miro_url = $miro_url, cover_attachment_id = $cover_attachment_id, cover_cleared = $cover_cleared,
         cover_size = $cover_size, cover_color = $cover_color,
         parent_card_id = $parent_card_id, percent_complete = $percent_complete,
         is_milestone = $is_milestone, timeline_order = $timeline_order,
         updated_at = $updated_at WHERE id = $id`,
      {
        id: cardId,
        title: next.title,
        description: next.description,
        due_at: next.due_at,
        due_complete: next.due_complete,
        start_at: next.start_at,
        miro_url: next.miro_url,
        cover_attachment_id: next.cover_attachment_id,
        cover_cleared: next.cover_cleared,
        cover_size: next.cover_size === 'compact' ? 'compact' : 'banner',
        cover_color: next.cover_color,
        parent_card_id: next.parent_card_id ?? null,
        percent_complete: next.percent_complete ?? 0,
        is_milestone: next.is_milestone ?? 0,
        timeline_order: next.timeline_order ?? null,
        updated_at: at,
      },
    )
    const datesChanged = next.start_at !== card.start_at || next.due_at !== card.due_at
    if (datesChanged && patch.autoSchedule !== false) {
      cascadeAutoSchedule(ctx, card.board_id, [cardId], at)
    }
    for (const e of events) {
      logActivity(ctx, {
        boardId: card.board_id,
        cardId,
        memberId: actor.member.id,
        type: e.type,
        data: { card: cardRef(next), ...e.data },
      })
    }
    if (patch.description !== undefined && next.description !== card.description) {
      notifyMentions(ctx, {
        text: next.description,
        previousText: card.description,
        actor: actor.member,
        card: next,
        boardTitle: access.board.title,
      })
    }
  })
  if (patch.dueAt !== undefined && next.due_at && next.due_at !== card.due_at) {
    evaluateBoardRules(ctx, actor, card.board_id, 'due_date_set', cardId)
  }
  if (patch.dueComplete === true && !card.due_complete) {
    evaluateDependencyUnblockedRules(ctx, actor, card.board_id, cardId)
  }
  publish(ctx, actor, card.board_id, cardId)
  const updatedSummary = cardSummary(ctx, cardId)
  dispatchBoardWebhookEvent(ctx, card.board_id, 'card.updated', {
    cardId: updatedSummary.id,
    cardNumber: updatedSummary.number,
    title: updatedSummary.title,
    listId: updatedSummary.listId,
    dueAt: updatedSummary.dueAt,
    dueComplete: updatedSummary.dueComplete,
    actor: actor.member.display_name,
  })
  if (patch.dueComplete === true && !card.due_complete) {
    dispatchBoardWebhookEvent(ctx, card.board_id, 'card.completed', {
      cardId: updatedSummary.id,
      cardNumber: updatedSummary.number,
      title: updatedSummary.title,
      listId: updatedSummary.listId,
      actor: actor.member.display_name,
    })
  }
  return updatedSummary
}

export interface MoveCardInput {
  listId: string
  index: number
}

export function moveCard(ctx: Ctx, actor: Actor, cardId: string, input: MoveCardInput): CardSummary {
  const { card, access } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  if (card.archived_at) throw badRequest('Restore the card before moving it')
  enforceGate(maybeGateCardMove(ctx, actor, cardId, input))
  const target = getListRow(ctx, input.listId)
  if (target.archived_at) throw badRequest('That list is archived')
  const targetAccess = target.board_id === card.board_id ? access : requireBoardAccess(ctx, actor.member, target.board_id, 'edit')
  const fromList = getListRow(ctx, card.list_id)
  const crossBoard = target.board_id !== card.board_id
  const at = ctx.now().toISOString()
  ctx.db.tx(() => {
    const position = cardPositionAt(ctx, target.id, Math.max(0, Math.floor(input.index)), cardId)
    if (crossBoard) {
      const number = takeCardNumber(ctx, target.board_id)
      ctx.db.run('UPDATE cards SET board_id = ?, list_id = ?, position = ?, number = ?, updated_at = ? WHERE id = ?', [
        target.board_id,
        target.id,
        position,
        number,
        at,
        cardId,
      ])
      remapLabelsForBoard(ctx, cardId, card.board_id, target.board_id)
      dropMembersWithoutAccess(ctx, cardId, targetAccess.board)
      logActivity(ctx, {
        boardId: card.board_id,
        cardId,
        memberId: actor.member.id,
        type: 'card_moved_out',
        data: { card: cardRef(card), toBoard: { id: target.board_id, title: targetAccess.board.title }, fromList: { id: fromList.id, title: fromList.title } },
      })
      logActivity(ctx, {
        boardId: target.board_id,
        cardId,
        memberId: actor.member.id,
        type: 'card_moved_in',
        data: {
          card: { ...cardRef(card), number },
          fromBoard: { id: card.board_id, title: access.board.title },
          toList: { id: target.id, title: target.title },
        },
      })
    } else {
      ctx.db.run('UPDATE cards SET list_id = ?, position = ?, updated_at = ? WHERE id = ?', [target.id, position, at, cardId])
      if (target.id !== card.list_id) {
        logActivity(ctx, {
          boardId: card.board_id,
          cardId,
          memberId: actor.member.id,
          type: 'card_moved',
          data: {
            card: cardRef(card),
            fromList: { id: fromList.id, title: fromList.title },
            toList: { id: target.id, title: target.title },
            before: fromList.title,
            after: target.title,
          },
        })
      }
    }
  })
  if (target.id !== card.list_id) {
    evaluateBoardRules(ctx, actor, target.board_id, 'card_moved', cardId)
  }
  publish(ctx, actor, card.board_id, cardId)
  if (crossBoard) {
    publish(ctx, actor, target.board_id, cardId)
    ctx.bus.publish({ type: 'boards', clientId: actor.clientId })
  }
  const movedSummary = cardSummary(ctx, cardId)
  if (target.id !== card.list_id) {
    const fromListRow = getListRow(ctx, card.list_id)
    dispatchBoardWebhookEvent(ctx, target.board_id, 'card.moved', {
      cardId: movedSummary.id,
      cardNumber: movedSummary.number,
      title: movedSummary.title,
      fromListId: card.list_id,
      fromList: fromListRow?.title ?? '',
      toListId: target.id,
      toList: target.title,
      actor: actor.member.display_name,
    })
  }
  return movedSummary
}

function remapLabelsForBoard(ctx: Ctx, cardId: string, fromBoard: string, toBoard: string) {
  const current = ctx.db.all<{ name: string; color: string; id: string }>(
    `SELECT l.id, l.name, l.color FROM card_labels cl JOIN labels l ON l.id = cl.label_id WHERE cl.card_id = ? AND l.board_id = ?`,
    [cardId, fromBoard],
  )
  ctx.db.run('DELETE FROM card_labels WHERE card_id = ?', [cardId])
  for (const l of current) {
    const match = ctx.db.get<{ id: string }>('SELECT id FROM labels WHERE board_id = ? AND name = ? AND color = ? LIMIT 1', [
      toBoard,
      l.name,
      l.color,
    ])
    if (match) ctx.db.run('INSERT OR IGNORE INTO card_labels (card_id, label_id) VALUES (?, ?)', [cardId, match.id])
  }
}

function dropMembersWithoutAccess(ctx: Ctx, cardId: string, board: BoardRow) {
  for (const r of ctx.db.all<{ member_id: string }>('SELECT member_id FROM card_members WHERE card_id = ?', [cardId])) {
    const m = getMember(ctx, r.member_id)
    if (!m || !accessFor(ctx, m, board).canView) {
      ctx.db.run('DELETE FROM card_members WHERE card_id = ? AND member_id = ?', [cardId, r.member_id])
    }
  }
}

export interface CopyCardInput {
  listId: string
  index?: number
  title?: string
  keepChecklists?: boolean
  keepAttachments?: boolean
  keepMembers?: boolean
  keepLabels?: boolean
}

export function copyCard(ctx: Ctx, actor: Actor, cardId: string, input: CopyCardInput): CardSummary {
  const { card, access } = cardWithAccess(ctx, actor.member, cardId, 'view')
  const target = getListRow(ctx, input.listId)
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: target.board_id,
      cardId: card.id,
      access: 'edit',
      operation: 'copy_card',
      summary: 'Copy card "' + card.title + '" to "' + target.title + '"',
      payload: { kind: 'copy_card', cardId, input },
      before: { cardTitle: card.title },
      after: { cardTitle: input.title ?? card.title, listId: target.id, listTitle: target.title },
    }),
  )
  requireBoardAccess(ctx, actor.member, target.board_id, 'edit')
  if (target.archived_at) throw badRequest('That list is archived')
  const targetAccess = requireBoardAccess(ctx, actor.member, target.board_id, 'edit')
  const at = ctx.now().toISOString()
  const newId_ = ctx.db.tx(() => {
    const count = openCardPositions(ctx, target.id).length
    const position = cardPositionAt(ctx, target.id, input.index ?? count)
    const sameBoard = target.board_id === card.board_id
    let labelMap: Map<string, string> | null = null
    if (input.keepLabels !== false) {
      labelMap = new Map()
      for (const l of ctx.db.all<{ id: string; name: string; color: string }>('SELECT id, name, color FROM labels WHERE board_id = ?', [
        card.board_id,
      ])) {
        if (sameBoard) labelMap.set(l.id, l.id)
        else {
          const match = ctx.db.get<{ id: string }>('SELECT id FROM labels WHERE board_id = ? AND name = ? AND color = ?', [
            target.board_id,
            l.name,
            l.color,
          ])
          if (match) labelMap.set(l.id, match.id)
        }
      }
    }
    let allowed: Set<string> | null = null
    if (input.keepMembers !== false) {
      allowed = new Set<string>()
      for (const r of ctx.db.all<{ member_id: string }>('SELECT member_id FROM card_members WHERE card_id = ?', [cardId])) {
        const m = getMember(ctx, r.member_id)
        if (m && accessFor(ctx, m, targetAccess.board).canView) allowed.add(m.id)
      }
    }
    const id = copyCardRows(ctx, actor, card, {
      boardId: target.board_id,
      listId: target.id,
      position,
      number: takeCardNumber(ctx, target.board_id),
      title: input.title ? cleanTitle(input.title) : card.title,
      at,
      labelMap,
      allowedMembers: allowed,
      keepChecklists: input.keepChecklists !== false,
      keepAttachments: input.keepAttachments !== false,
    })
    logActivity(ctx, {
      boardId: target.board_id,
      cardId: id,
      memberId: actor.member.id,
      type: 'card_copied',
      data: {
        card: { id, title: input.title ?? card.title },
        from: { id: card.id, title: card.title, boardId: card.board_id, boardTitle: access.board.title },
        list: { id: target.id, title: target.title },
      },
    })
    return id
  })
  publish(ctx, actor, target.board_id, newId_)
  return cardSummary(ctx, newId_)
}

export function setCardArchived(ctx: Ctx, actor: Actor, cardId: string, archived: boolean): CardSummary {
  const { card } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  if (!!card.archived_at === archived) return cardSummary(ctx, cardId)
  enforceGate(maybeGateCardArchive(ctx, actor, cardId, archived))
  const at = ctx.now().toISOString()
  ctx.db.tx(() => {
    if (archived) {
      ctx.db.run('UPDATE cards SET archived_at = ?, updated_at = ? WHERE id = ?', [at, at, cardId])
      logActivity(ctx, { boardId: card.board_id, cardId, memberId: actor.member.id, type: 'card_archived', data: { card: cardRef(card) } })
    } else {
      restoreInTx(ctx, actor, card, at)
    }
  })
  publish(ctx, actor, card.board_id, cardId)
  ctx.bus.publish({ type: 'boards', boardId: card.board_id, clientId: actor.clientId })
  return cardSummary(ctx, cardId)
}

function restoreInTx(ctx: Ctx, actor: Actor, card: CardRow, at: string) {
  const list = getListRow(ctx, card.list_id)
  let listId = card.list_id
  let movedTo: { id: string; title: string } | null = null
  if (list.archived_at) {
    const first = ctx.db.get<{ id: string; title: string }>(
      'SELECT id, title FROM lists WHERE board_id = ? AND archived_at IS NULL ORDER BY position LIMIT 1',
      [card.board_id],
    )
    if (!first) throw badRequest('This board has no open lists to restore the card into')
    listId = first.id
    movedTo = first
  }
  if (movedTo) {
    const count = openCardPositions(ctx, listId).length
    const position = cardPositionAt(ctx, listId, count)
    ctx.db.run('UPDATE cards SET archived_at = NULL, list_id = ?, position = ?, updated_at = ? WHERE id = ?', [listId, position, at, card.id])
  } else {
    ctx.db.run('UPDATE cards SET archived_at = NULL, updated_at = ? WHERE id = ?', [at, card.id])
  }
  logActivity(ctx, {
    boardId: card.board_id,
    cardId: card.id,
    memberId: actor.member.id,
    type: 'card_restored',
    data: { card: cardRef(card), ...(movedTo ? { toList: movedTo } : {}) },
  })
}

export function restoreCards(ctx: Ctx, actor: Actor, cardIds: string[]): CardSummary[] {
  if (cardIds.length) {
    const first = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [cardIds[0]])
    if (first) {
      enforceGate(
        maybeGateAgentWrite(ctx, actor, {
          boardId: first.board_id,
          cardId: first.id,
          operation: 'agent_change',
          summary: 'Restore ' + cardIds.length + ' archived card' + (cardIds.length === 1 ? '' : 's'),
          payload: { kind: 'restore_cards', cardIds },
          before: { cardIds, archived: true },
          after: { cardIds, archived: false },
        }),
      )
    }
  }
  const at = ctx.now().toISOString()
  const boards = new Set<string>()
  const restored: string[] = []
  ctx.db.tx(() => {
    for (const id of cardIds.slice(0, 1000)) {
      const card = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [id])
      if (!card || !card.archived_at) continue
      requireBoardAccess(ctx, actor.member, card.board_id, 'edit')
      restoreInTx(ctx, actor, card, at)
      boards.add(card.board_id)
      restored.push(id)
    }
  })
  for (const b of boards) {
    publish(ctx, actor, b)
    ctx.bus.publish({ type: 'boards', boardId: b, clientId: actor.clientId })
  }
  return buildCardSummaries(
    ctx,
    restored.map((id) => getCardRow(ctx, id)),
  )
}

export async function deleteCard(ctx: Ctx, actor: Actor, cardId: string): Promise<void> {
  enforceGate(maybeGateCardDelete(ctx, actor, cardId))
  const { card } = cardWithAccess(ctx, actor.member, cardId, 'admin')
  if (!card.archived_at) throw badRequest('Archive the card before deleting it permanently')
  const keys = ctx.db.all<{ storage_key: string | null; thumb_key: string | null }>(
    'SELECT storage_key, thumb_key FROM attachments WHERE card_id = ?',
    [cardId],
  )
  ctx.db.tx(() => {
    ctx.db.run('DELETE FROM notifications WHERE card_id = ?', [cardId])
    ctx.db.run('DELETE FROM cards WHERE id = ?', [cardId])
    logActivity(ctx, { boardId: card.board_id, cardId, memberId: actor.member.id, type: 'card_deleted', data: { card: cardRef(card) } })
  })
  await purgeOrphanFiles(ctx, keys.flatMap((k) => [k.storage_key, k.thumb_key]))
  publish(ctx, actor, card.board_id, cardId)
}

function addMemberInTx(ctx: Ctx, actor: Actor, card: CardRow, access: BoardAccess, memberId: string): boolean {
  const m = getMember(ctx, memberId)
  if (!m || m.deactivated_at) throw badRequest('Unknown or deactivated member')
  const onBoard = ctx.db.get('SELECT 1 AS x FROM board_members WHERE board_id = ? AND member_id = ?', [card.board_id, memberId])
  if (!onBoard) {
    if (access.board.visibility === 'private' && m.role !== 'admin') {
      throw badRequest(`${m.display_name} is not a member of this private board. Add them to the board first.`)
    }
    ctx.db.run('INSERT OR IGNORE INTO board_members (board_id, member_id, role, added_at) VALUES (?, ?, ?, ?)', [
      card.board_id,
      memberId,
      'member',
      ctx.now().toISOString(),
    ])
  }
  const r = ctx.db.run('INSERT OR IGNORE INTO card_members (card_id, member_id, added_at) VALUES (?, ?, ?)', [
    card.id,
    memberId,
    ctx.now().toISOString(),
  ])
  if (r.changes === 0) return false
  logActivity(ctx, {
    boardId: card.board_id,
    cardId: card.id,
    memberId: actor.member.id,
    type: 'card_member_added',
    data: { card: cardRef(card), member: { id: m.id, name: m.display_name } },
  })
  notify(ctx, {
    memberId: m.id,
    type: 'assigned',
    boardId: card.board_id,
    cardId: card.id,
    actorId: actor.member.id,
    data: { cardTitle: card.title, boardTitle: access.board.title },
  })
  return true
}

export function addCardMember(ctx: Ctx, actor: Actor, cardId: string, memberId: string): CardSummary {
  const { card, access } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Assign member to "' + card.title + '"',
      payload: { kind: 'add_card_member', cardId, memberId },
      before: { cardTitle: card.title, memberId, assigned: !!ctx.db.get('SELECT 1 FROM card_members WHERE card_id = ? AND member_id = ?', [cardId, memberId]) },
      after: { cardTitle: card.title, memberId, assigned: true },
    }),
  )
  const changed = ctx.db.tx(() => addMemberInTx(ctx, actor, card, access, memberId))
  if (changed) publish(ctx, actor, card.board_id, cardId)
  return cardSummary(ctx, cardId)
}

export function removeCardMember(ctx: Ctx, actor: Actor, cardId: string, memberId: string): CardSummary {
  const { card } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Remove assignee from "' + card.title + '"',
      payload: { kind: 'remove_card_member', cardId, memberId },
      before: { cardTitle: card.title, memberId, assigned: true },
      after: { cardTitle: card.title, memberId, assigned: false },
    }),
  )
  const m = getMember(ctx, memberId)
  ctx.db.tx(() => {
    const r = ctx.db.run('DELETE FROM card_members WHERE card_id = ? AND member_id = ?', [cardId, memberId])
    if (r.changes && m) {
      logActivity(ctx, {
        boardId: card.board_id,
        cardId,
        memberId: actor.member.id,
        type: 'card_member_removed',
        data: { card: cardRef(card), member: { id: m.id, name: m.display_name } },
      })
    }
  })
  publish(ctx, actor, card.board_id, cardId)
  return cardSummary(ctx, cardId)
}

export function setCardLabel(ctx: Ctx, actor: Actor, cardId: string, labelId: string, on: boolean): CardSummary {
  const { card } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  const label = ctx.db.get<{ id: string; board_id: string; name: string; color: string }>(
    'SELECT id, board_id, name, color FROM labels WHERE id = ?',
    [labelId],
  )
  if (!label || label.board_id !== card.board_id) throw notFound('Label')
  const had = !!ctx.db.get('SELECT 1 FROM card_labels WHERE card_id = ? AND label_id = ?', [cardId, labelId])
  if (had !== on) {
    enforceGate(
      maybeGateAgentWrite(ctx, actor, {
        boardId: card.board_id,
        cardId: card.id,
        operation: 'agent_change',
        summary: (on ? 'Add' : 'Remove') + ' label "' + (label.name || label.color) + '" ' + (on ? 'to' : 'from') + ' "' + card.title + '"',
        payload: { kind: 'set_card_label', cardId, labelId, on },
        before: { cardTitle: card.title, labelId, on: had },
        after: { cardTitle: card.title, labelId, on },
      }),
    )
  }
  ctx.db.tx(() => {
    if (on) ctx.db.run('INSERT OR IGNORE INTO card_labels (card_id, label_id) VALUES (?, ?)', [cardId, labelId])
    else ctx.db.run('DELETE FROM card_labels WHERE card_id = ? AND label_id = ?', [cardId, labelId])
    if (had !== on) {
      logActivity(ctx, {
        boardId: card.board_id,
        cardId,
        memberId: actor.member.id,
        type: on ? 'card_label_added' : 'card_label_removed',
        data: { card: cardRef(card), label: { id: label.id, name: label.name, color: label.color } },
      })
    }
  })
  publish(ctx, actor, card.board_id, cardId)
  return cardSummary(ctx, cardId)
}

export function resolveBoardOfCard(ctx: Ctx, cardId: string): BoardRow | undefined {
  const c = ctx.db.get<{ board_id: string }>('SELECT board_id FROM cards WHERE id = ?', [cardId])
  return c ? getBoardRow(ctx, c.board_id) : undefined
}
