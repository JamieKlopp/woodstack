import { canKeepAssignment } from './assignments'
import type { Ctx } from '../context'
import { badRequest } from '../util/errors'
import {
  addCardMember,
  copyCard,
  createCard,
  removeCardMember,
  restoreCards,
  setCardArchived,
  setCardLabel,
  type CopyCardInput,
  type CreateCardInput,
} from './cards'
import {
  createCheckItem,
  createChecklist,
  deleteCheckItem,
  deleteChecklist,
  restoreCheckItem,
  restoreChecklist,
  addChecklistItemToCard,
  updateCheckItem,
  updateChecklist,
} from './checklists'
import { createList, moveList, updateList } from './lists'
import { createLabel, deleteLabel, updateLabel, updateBoard, addBoardMember, updateBoardMember, copyBoard, createBoard, removeBoardMember } from './boards'
import { createCustomField, deleteCustomField, setCardCustomValue, updateCustomField } from './customFields'
import { createSavedView, deleteSavedView } from './savedViews'
import { createBaseline, deleteBaseline } from './baselines'
import { addFile, addLink, removeAttachment, restoreAttachment } from './attachments'
import { addCardLink, removeCardLink } from './links'
import { createCardFromTemplate, saveCardTemplate } from './templates'
import { upsertBoardIntakeForm } from './intakeForms'
import { deleteComment, editComment } from './comments'
import { createTimelineTask } from './timeline'
import { archiveBulkCopies, bulkCopyCards, bulkMoveCards, restoreBulkMovePositions, type BulkCardPosition } from './bulkCards'
import type { Actor } from './rows'

type Json = Record<string, unknown>

function execActor(actor: Actor): Actor {
  return { ...actor, bypassApprovalGates: true }
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/**
 * Applies an approved deferred agent write. Returns undo data stored on the proposal.
 */
export async function applyDeferredWrite(ctx: Ctx, actor: Actor, operation: string, payload: Json): Promise<Json> {
  const exec = execActor(actor)
  if (operation === 'create_card') {
    const card = createCard(ctx, exec, str(payload.listId), (payload.input ?? {}) as CreateCardInput)
    return { createdCardIds: [card.id] }
  }
  if (operation === 'copy_card') {
    const card = copyCard(ctx, exec, str(payload.cardId), (payload.input ?? {}) as CopyCardInput)
    return { createdCardIds: [card.id] }
  }
  if (operation === 'bulk_move_cards') {
    bulkMoveCards(ctx, exec, str(payload.boardId), {
      cardIds: Array.isArray(payload.cardIds) ? (payload.cardIds as string[]) : [],
      targetListId: str(payload.targetListId),
      index: typeof payload.index === 'number' ? payload.index : undefined,
    })
    return {}
  }
  if (operation === 'bulk_copy_cards') {
    const res = bulkCopyCards(ctx, exec, str(payload.boardId), {
      cardIds: Array.isArray(payload.cardIds) ? (payload.cardIds as string[]) : [],
      targetListId: str(payload.targetListId),
      index: typeof payload.index === 'number' ? payload.index : undefined,
      keepChecklists: typeof payload.keepChecklists === 'boolean' ? payload.keepChecklists : undefined,
      keepAttachments: typeof payload.keepAttachments === 'boolean' ? payload.keepAttachments : undefined,
      keepMembers: typeof payload.keepMembers === 'boolean' ? payload.keepMembers : undefined,
      keepLabels: typeof payload.keepLabels === 'boolean' ? payload.keepLabels : undefined,
    })
    return { createdCardIds: res.cards.map((c) => c.id) }
  }
  if (operation !== 'agent_change') throw badRequest('Unsupported proposal operation: ' + operation)
  const kind = str(payload.kind)
  switch (kind) {
    case 'add_card_member':
      addCardMember(ctx, exec, str(payload.cardId), str(payload.memberId))
      return {}
    case 'remove_card_member':
      removeCardMember(ctx, exec, str(payload.cardId), str(payload.memberId))
      return {}
    case 'set_card_label':
      setCardLabel(ctx, exec, str(payload.cardId), str(payload.labelId), Boolean(payload.on))
      return {}
    case 'create_checklist': {
      const cl = createChecklist(ctx, exec, str(payload.cardId), (payload.input ?? {}) as { title?: string; index?: number })
      return { createdChecklistId: cl.id }
    }
    case 'update_checklist': {
      const id = str(payload.checklistId)
      const prev = ctx.db.get<{ title: string; position: number }>('SELECT title, position FROM checklists WHERE id = ?', [id])
      updateChecklist(ctx, exec, id, (payload.input ?? {}) as { title?: string; index?: number })
      return { checklist: prev ?? null }
    }
    case 'delete_checklist': {
      const snap = deleteChecklist(ctx, exec, str(payload.checklistId))
      return { checklistSnapshot: snap, cardId: null }
    }
    case 'restore_checklist': {
      const cl = restoreChecklist(ctx, exec, str(payload.cardId), payload.raw)
      return { createdChecklistId: cl.id }
    }
    case 'restore_check_item': {
      const item = restoreCheckItem(ctx, exec, str(payload.checklistId), payload.raw)
      return { createdCheckItemId: item.id }
    }
    case 'add_checklist_item_new': {
      const item = addChecklistItemToCard(ctx, exec, str(payload.cardId), str(payload.text))
      const row = ctx.db.get<{ checklist_id: string }>('SELECT checklist_id FROM check_items WHERE id = ?', [item.id])
      return { createdChecklistId: row?.checklist_id ?? null }
    }
    case 'create_check_item': {
      const item = createCheckItem(ctx, exec, str(payload.checklistId), (payload.input ?? {}) as { text: string; index?: number })
      return { createdCheckItemId: item.id }
    }
    case 'update_check_item': {
      const id = str(payload.itemId)
      const prev = ctx.db.get<Json>('SELECT * FROM check_items WHERE id = ?', [id])
      updateCheckItem(ctx, exec, id, (payload.input ?? {}) as Parameters<typeof updateCheckItem>[3])
      return { checkItem: prev ?? null }
    }
    case 'delete_check_item': {
      const snap = deleteCheckItem(ctx, exec, str(payload.itemId))
      return { checkItemSnapshot: snap }
    }
    case 'create_list': {
      const list = createList(ctx, exec, str(payload.boardId), (payload.input ?? {}) as { title: string; index?: number })
      return { createdListId: list.id }
    }
    case 'update_list': {
      const id = str(payload.listId)
      const prev = ctx.db.get<Json>('SELECT * FROM lists WHERE id = ?', [id])
      updateList(ctx, exec, id, (payload.input ?? {}) as { title?: string; color?: string | null; collapsed?: boolean })
      return { list: prev ?? null }
    }
    case 'move_list': {
      const id = str(payload.listId)
      const list = ctx.db.get<{ board_id: string }>('SELECT board_id FROM lists WHERE id = ?', [id])
      const order = list
        ? ctx.db.all<{ id: string }>('SELECT id FROM lists WHERE board_id = ? AND archived_at IS NULL ORDER BY position, id', [list.board_id]).map((r) => r.id)
        : []
      moveList(ctx, exec, id, Number(payload.index ?? 0))
      return { listOrder: order }
    }
    case 'create_label': {
      const label = createLabel(ctx, exec, str(payload.boardId), (payload.input ?? {}) as { name?: string; color: string })
      return { createdLabelId: label.id }
    }
    case 'update_label': {
      const id = str(payload.labelId)
      const prev = ctx.db.get<Json>('SELECT * FROM labels WHERE id = ?', [id])
      updateLabel(ctx, exec, id, (payload.input ?? {}) as { name?: string; color?: string })
      return { label: prev ?? null }
    }
    case 'delete_label': {
      const id = str(payload.labelId)
      const prev = ctx.db.get<Json>('SELECT * FROM labels WHERE id = ?', [id])
      const links = ctx.db.all<{ card_id: string }>('SELECT card_id FROM card_labels WHERE label_id = ?', [id])
      deleteLabel(ctx, exec, id)
      return { label: prev ?? null, labelCardIds: links.map((l) => l.card_id) }
    }
    case 'create_custom_field': {
      const field = createCustomField(ctx, exec, str(payload.boardId), payload.input as Parameters<typeof createCustomField>[3])
      return { createdFieldId: field.id }
    }
    case 'update_custom_field': {
      const id = str(payload.fieldId)
      const prev = ctx.db.get<Json>('SELECT * FROM custom_field_defs WHERE id = ?', [id])
      updateCustomField(ctx, exec, id, payload.patch as Parameters<typeof updateCustomField>[3])
      return { field: prev ?? null }
    }
    case 'delete_custom_field': {
      const id = str(payload.fieldId)
      const prev = ctx.db.get<Json>('SELECT * FROM custom_field_defs WHERE id = ?', [id])
      const values = ctx.db.all<Json>('SELECT * FROM card_custom_values WHERE field_id = ?', [id])
      deleteCustomField(ctx, exec, id)
      return { field: prev ?? null, fieldValues: values }
    }
    case 'set_custom_value': {
      const prev = ctx.db.get<{ value_json?: string; value?: string }>(
        'SELECT * FROM card_custom_values WHERE card_id = ? AND field_id = ?',
        [str(payload.cardId), str(payload.fieldId)],
      )
      setCardCustomValue(ctx, exec, str(payload.cardId), str(payload.fieldId), payload.rawValue)
      return { previousValueRow: prev ?? null }
    }
    case 'create_saved_view': {
      const view = createSavedView(ctx, exec, str(payload.boardId), payload.input as Parameters<typeof createSavedView>[3])
      return { createdViewId: view.id }
    }
    case 'delete_saved_view': {
      const id = str(payload.viewId)
      const prev = ctx.db.get<Json>('SELECT * FROM saved_views WHERE id = ?', [id])
      deleteSavedView(ctx, exec, id)
      return { savedView: prev ?? null }
    }
    case 'create_baseline': {
      const baseline = createBaseline(ctx, exec, str(payload.boardId), typeof payload.name === 'string' ? payload.name : undefined)
      return { createdBaselineId: baseline.id }
    }
    case 'delete_baseline': {
      const id = str(payload.baselineId)
      const prev = ctx.db.get<Json>('SELECT * FROM board_baselines WHERE id = ?', [id])
      deleteBaseline(ctx, exec, id)
      return { baseline: prev ?? null }
    }
    case 'create_board': {
      const board = createBoard(ctx, exec, (payload.input ?? {}) as Parameters<typeof createBoard>[2])
      return { createdBoardId: board.id }
    }
    case 'create_timeline_task': {
      const card = createTimelineTask(ctx, exec, str(payload.boardId), (payload.input ?? {}) as Parameters<typeof createTimelineTask>[3])
      return { createdCardIds: [card.id] }
    }
    case 'remove_board_member': {
      const prev = ctx.db.get<{ role: string }>('SELECT role FROM board_members WHERE board_id = ? AND member_id = ?', [
        str(payload.boardId),
        str(payload.memberId),
      ])
      const cards = ctx.db.all<{ card_id: string }>(
        'SELECT card_id FROM card_members WHERE member_id = ? AND card_id IN (SELECT id FROM cards WHERE board_id = ?)',
        [str(payload.memberId), str(payload.boardId)],
      )
      removeBoardMember(ctx, exec, str(payload.boardId), str(payload.memberId))
      return { previousBoardRole: prev?.role ?? null, removedCardMemberIds: cards.map((c) => c.card_id) }
    }
    case 'save_card_template': {
      const tpl = saveCardTemplate(ctx, exec, str(payload.cardId))
      return { createdTemplateId: tpl.id }
    }
    case 'update_board': {
      const id = str(payload.boardId)
      const prev = ctx.db.get<Json>('SELECT * FROM boards WHERE id = ?', [id])
      updateBoard(ctx, exec, id, (payload.patch ?? {}) as Parameters<typeof updateBoard>[3])
      return { board: prev ?? null }
    }
    case 'copy_board': {
      const board = copyBoard(ctx, exec, str(payload.sourceId), (payload.opts ?? {}) as Parameters<typeof copyBoard>[3])
      return { createdBoardId: board.id }
    }
    case 'add_board_member': {
      const prev = ctx.db.get<{ role: string }>('SELECT role FROM board_members WHERE board_id = ? AND member_id = ?', [
        str(payload.boardId),
        str(payload.memberId),
      ])
      addBoardMember(ctx, exec, str(payload.boardId), str(payload.memberId), payload.role as Parameters<typeof addBoardMember>[4])
      return { previousBoardRole: prev?.role ?? null }
    }
    case 'update_board_member': {
      const prev = ctx.db.get<{ role: string }>('SELECT role FROM board_members WHERE board_id = ? AND member_id = ?', [
        str(payload.boardId),
        str(payload.memberId),
      ])
      updateBoardMember(ctx, exec, str(payload.boardId), str(payload.memberId), payload.role as Parameters<typeof updateBoardMember>[4])
      return { previousBoardRole: prev?.role ?? null }
    }
    case 'restore_cards':
      restoreCards(ctx, exec, Array.isArray(payload.cardIds) ? (payload.cardIds as string[]) : [])
      return {}
    case 'add_file': {
      const bytes = Uint8Array.from(Buffer.from(str(payload.bytesBase64), 'base64'))
      const att = await addFile(ctx, exec, str(payload.cardId), {
        name: str(payload.name),
        bytes,
        claimedType: typeof payload.claimedType === 'string' ? payload.claimedType : undefined,
      })
      return { createdAttachmentId: att.id }
    }
    case 'add_link': {
      const att = addLink(ctx, exec, str(payload.cardId), (payload.input ?? {}) as { url: string; name?: string })
      return { createdAttachmentId: att.id }
    }
    case 'remove_attachment':
      removeAttachment(ctx, exec, str(payload.attachmentId))
      return {}
    case 'restore_attachment':
      restoreAttachment(ctx, exec, str(payload.attachmentId))
      return {}
    case 'add_card_link': {
      const rel = addCardLink(ctx, exec, str(payload.fromCardId), str(payload.targetRef))
      return { createdLinkId: (rel as { id?: string }).id ?? null }
    }
    case 'remove_card_link': {
      const prev = ctx.db.get<Json>('SELECT * FROM card_links WHERE id = ?', [str(payload.linkId)])
      removeCardLink(ctx, exec, str(payload.linkId))
      return { cardLink: prev ?? null }
    }
    case 'create_card_from_template': {
      const card = createCardFromTemplate(
        ctx,
        exec,
        str(payload.listId),
        str(payload.templateId),
        typeof payload.title === 'string' ? payload.title : undefined,
      )
      return { createdCardIds: [card.id] }
    }
    case 'upsert_intake_form': {
      const prev = ctx.db.get<Json>('SELECT * FROM board_intake_forms WHERE board_id = ?', [str(payload.boardId)])
      upsertBoardIntakeForm(ctx, exec, str(payload.boardId), (payload.input ?? {}) as Parameters<typeof upsertBoardIntakeForm>[3])
      return { intakeForm: prev ?? null, hadIntakeForm: !!prev }
    }
    case 'edit_comment': {
      const prev = ctx.db.get<{ body: string }>('SELECT body FROM comments WHERE id = ?', [str(payload.commentId)])
      editComment(ctx, exec, str(payload.commentId), str(payload.body))
      return { commentBody: prev?.body ?? null }
    }
    case 'delete_comment': {
      const prev = ctx.db.get<Json>('SELECT * FROM comments WHERE id = ?', [str(payload.commentId)])
      deleteComment(ctx, exec, str(payload.commentId))
      return { comment: prev ?? null }
    }
    default:
      throw badRequest('Unsupported deferred agent write: ' + kind)
  }
}

function archiveCards(ctx: Ctx, actor: Actor, ids: unknown): void {
  const exec = execActor(actor)
  if (!Array.isArray(ids)) return
  for (const id of ids) {
    if (typeof id !== 'string') continue
    const card = ctx.db.get<{ archived_at: string | null }>('SELECT archived_at FROM cards WHERE id = ?', [id])
    if (card && !card.archived_at) setCardArchived(ctx, exec, id, true)
  }
}

function insertRow(ctx: Ctx, table: string, row: Json | null | undefined): void {
  if (!row) return
  const cols = Object.keys(row)
  if (!cols.length) return
  ctx.db.run(
    'INSERT OR REPLACE INTO ' + table + ' (' + cols.join(', ') + ') VALUES (' + cols.map(() => '?').join(', ') + ')',
    cols.map((c) => row[c] as string | number | null),
  )
}

/** Reverts an approved deferred agent write using the undo data captured at approval time. */
export function undoDeferredWrite(ctx: Ctx, actor: Actor, operation: string, payload: Json, undo: Json, before: Json | null): void {
  const exec = execActor(actor)
  if (operation === 'create_card' || operation === 'copy_card') {
    archiveCards(ctx, actor, undo.createdCardIds)
    return
  }
  if (operation === 'bulk_move_cards') {
    const items = Array.isArray(before?.items) ? (before!.items as BulkCardPosition[]) : []
    restoreBulkMovePositions(ctx, actor, items)
    return
  }
  if (operation === 'bulk_copy_cards') {
    archiveBulkCopies(ctx, actor, Array.isArray(undo.createdCardIds) ? (undo.createdCardIds as string[]) : [])
    return
  }
  if (operation !== 'agent_change') throw badRequest('Unsupported proposal operation: ' + operation)
  const kind = str(payload.kind)
  switch (kind) {
    case 'add_card_member':
      if (before?.assigned !== true) removeCardMember(ctx, exec, str(payload.cardId), str(payload.memberId))
      return
    case 'remove_card_member':
      addCardMember(ctx, exec, str(payload.cardId), str(payload.memberId))
      return
    case 'set_card_label':
      setCardLabel(ctx, exec, str(payload.cardId), str(payload.labelId), !payload.on)
      return
    case 'create_checklist':
    case 'restore_checklist':
      if (typeof undo.createdChecklistId === 'string') deleteChecklist(ctx, exec, undo.createdChecklistId)
      return
    case 'update_checklist': {
      const prev = undo.checklist as { title?: string } | null
      if (prev?.title !== undefined) updateChecklist(ctx, exec, str(payload.checklistId), { title: prev.title })
      return
    }
    case 'delete_checklist': {
      const snap = undo.checklistSnapshot as { cardId?: string; card_id?: string } | undefined
      const cardId = snap?.cardId ?? snap?.card_id ?? str(payload.cardId)
      if (snap) restoreChecklist(ctx, exec, cardId, snap)
      return
    }
    case 'add_checklist_item_new':
      if (typeof undo.createdChecklistId === 'string') deleteChecklist(ctx, exec, undo.createdChecklistId)
      return
    case 'create_check_item':
    case 'restore_check_item':
      if (typeof undo.createdCheckItemId === 'string') deleteCheckItem(ctx, exec, undo.createdCheckItemId)
      return
    case 'update_check_item': {
      const prev = undo.checkItem as Json | null
      if (prev) {
        updateCheckItem(ctx, exec, str(payload.itemId), {
          text: typeof prev.text === 'string' ? prev.text : undefined,
          checked: Boolean(prev.checked),
        })
      }
      return
    }
    case 'delete_check_item': {
      const snap = undo.checkItemSnapshot as { checklistId?: string; checklist_id?: string } | undefined
      const checklistId = snap?.checklistId ?? snap?.checklist_id
      if (snap && checklistId) restoreCheckItem(ctx, exec, checklistId, snap)
      return
    }
    case 'create_list':
      if (typeof undo.createdListId === 'string') {
        ctx.db.run('UPDATE lists SET archived_at = ? WHERE id = ?', [new Date().toISOString(), undo.createdListId])
      }
      return
    case 'update_list': {
      const prev = undo.list as Json | null
      if (prev) updateList(ctx, exec, str(payload.listId), { title: String(prev.title ?? ''), color: (prev.color as string | null) ?? null })
      return
    }
    case 'move_list': {
      const order = Array.isArray(undo.listOrder) ? (undo.listOrder as string[]) : []
      const idx = order.indexOf(str(payload.listId))
      if (idx >= 0) moveList(ctx, exec, str(payload.listId), idx)
      return
    }
    case 'create_label':
      if (typeof undo.createdLabelId === 'string') deleteLabel(ctx, exec, undo.createdLabelId)
      return
    case 'update_label': {
      const prev = undo.label as Json | null
      if (prev) updateLabel(ctx, exec, str(payload.labelId), { name: String(prev.name ?? ''), color: String(prev.color ?? '') })
      return
    }
    case 'delete_label': {
      const prev = undo.label as Json | null
      insertRow(ctx, 'labels', prev)
      for (const cardId of Array.isArray(undo.labelCardIds) ? (undo.labelCardIds as string[]) : []) {
        ctx.db.run('INSERT OR IGNORE INTO card_labels (card_id, label_id) VALUES (?, ?)', [cardId, str(prev?.id)])
      }
      return
    }
    case 'create_custom_field':
      if (typeof undo.createdFieldId === 'string') deleteCustomField(ctx, exec, undo.createdFieldId)
      return
    case 'update_custom_field':
      insertRow(ctx, 'custom_field_defs', undo.field as Json | null)
      return
    case 'delete_custom_field':
      insertRow(ctx, 'custom_field_defs', undo.field as Json | null)
      for (const v of Array.isArray(undo.fieldValues) ? (undo.fieldValues as Json[]) : []) insertRow(ctx, 'card_custom_values', v)
      return
    case 'set_custom_value': {
      const prev = undo.previousValueRow as Json | null
      if (prev) insertRow(ctx, 'card_custom_values', prev)
      else ctx.db.run('DELETE FROM card_custom_values WHERE card_id = ? AND field_id = ?', [str(payload.cardId), str(payload.fieldId)])
      return
    }
    case 'create_saved_view':
      if (typeof undo.createdViewId === 'string') deleteSavedView(ctx, exec, undo.createdViewId)
      return
    case 'delete_saved_view':
      insertRow(ctx, 'saved_views', undo.savedView as Json | null)
      return
    case 'create_baseline':
      if (typeof undo.createdBaselineId === 'string') deleteBaseline(ctx, exec, undo.createdBaselineId)
      return
    case 'delete_baseline':
      insertRow(ctx, 'board_baselines', undo.baseline as Json | null)
      return
    case 'create_board':
      if (typeof undo.createdBoardId === 'string') {
        ctx.db.run('UPDATE boards SET archived_at = COALESCE(archived_at, ?) WHERE id = ?', [new Date().toISOString(), undo.createdBoardId])
      }
      return
    case 'create_timeline_task':
      archiveCards(ctx, actor, undo.createdCardIds)
      return
    case 'remove_board_member':
      if (typeof undo.previousBoardRole === 'string') {
        ctx.db.run(
          'INSERT OR IGNORE INTO board_members (board_id, member_id, role, added_at) VALUES (?, ?, ?, ?)',
          [str(payload.boardId), str(payload.memberId), undo.previousBoardRole, new Date().toISOString()],
        )
        const ids = Array.isArray(undo.removedCardMemberIds) ? (undo.removedCardMemberIds as string[]) : []
        for (const cardId of ids) {
          const restoredCard = ctx.db.get<{ board_id: string }>('SELECT board_id FROM cards WHERE id = ?', [cardId])
          if (restoredCard && canKeepAssignment(ctx, restoredCard.board_id, str(payload.memberId))) {
            ctx.db.run('INSERT OR IGNORE INTO card_members (card_id, member_id, added_at) VALUES (?, ?, ?)', [cardId, str(payload.memberId), new Date().toISOString()])
          }
        }
      }
      return
    case 'save_card_template':
      if (typeof undo.createdTemplateId === 'string') ctx.db.run('DELETE FROM card_templates WHERE id = ?', [undo.createdTemplateId])
      return
    case 'update_board': {
      const prev = undo.board as Json | null
      if (prev) {
        updateBoard(ctx, exec, str(payload.boardId), {
          title: typeof prev.title === 'string' ? prev.title : undefined,
          description: typeof prev.description === 'string' ? prev.description : undefined,
        } as Parameters<typeof updateBoard>[3])
      }
      return
    }
    case 'copy_board':
      if (typeof undo.createdBoardId === 'string') ctx.db.run('UPDATE boards SET archived_at = ? WHERE id = ?', [new Date().toISOString(), undo.createdBoardId])
      return
    case 'add_board_member':
      if (undo.previousBoardRole == null) {
        ctx.db.run('DELETE FROM board_members WHERE board_id = ? AND member_id = ?', [str(payload.boardId), str(payload.memberId)])
      } else {
        ctx.db.run('UPDATE board_members SET role = ? WHERE board_id = ? AND member_id = ?', [
          String(undo.previousBoardRole),
          str(payload.boardId),
          str(payload.memberId),
        ])
      }
      return
    case 'update_board_member':
      if (undo.previousBoardRole != null) {
        ctx.db.run('UPDATE board_members SET role = ? WHERE board_id = ? AND member_id = ?', [
          String(undo.previousBoardRole),
          str(payload.boardId),
          str(payload.memberId),
        ])
      }
      return
    case 'restore_cards': {
      const ids = Array.isArray(payload.cardIds) ? (payload.cardIds as string[]) : []
      for (const id of ids) setCardArchived(ctx, exec, id, true)
      return
    }
    case 'add_file':
    case 'add_link':
      if (typeof undo.createdAttachmentId === 'string') removeAttachment(ctx, exec, undo.createdAttachmentId)
      return
    case 'remove_attachment':
      restoreAttachment(ctx, exec, str(payload.attachmentId))
      return
    case 'restore_attachment':
      removeAttachment(ctx, exec, str(payload.attachmentId))
      return
    case 'add_card_link':
      if (typeof undo.createdLinkId === 'string') removeCardLink(ctx, exec, undo.createdLinkId)
      return
    case 'remove_card_link':
      insertRow(ctx, 'card_links', undo.cardLink as Json | null)
      return
    case 'create_card_from_template':
      archiveCards(ctx, actor, undo.createdCardIds)
      return
    case 'upsert_intake_form':
      if (undo.hadIntakeForm) insertRow(ctx, 'board_intake_forms', undo.intakeForm as Json | null)
      else ctx.db.run('DELETE FROM board_intake_forms WHERE board_id = ?', [str(payload.boardId)])
      return
    case 'edit_comment':
      if (typeof undo.commentBody === 'string') editComment(ctx, exec, str(payload.commentId), undo.commentBody)
      return
    case 'delete_comment':
      insertRow(ctx, 'comments', undo.comment as Json | null)
      return
    default:
      throw badRequest('Unsupported deferred agent write: ' + kind)
  }
}
