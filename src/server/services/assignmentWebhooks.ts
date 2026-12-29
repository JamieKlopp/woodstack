import type { Ctx } from '../context'
import { accessFor, getBoardRow } from './permissions'
import type { Actor, CardRow, MemberRow } from './rows'
import { dispatchBoardWebhookEvent } from './webhooks'

export function activeAssignmentMember(ctx: Ctx, boardId: string, memberId: string): MemberRow | null {
  const board = getBoardRow(ctx, boardId)
  if (!board) return null
  const member = ctx.db.get<MemberRow>('SELECT * FROM members WHERE id = ? AND workspace_id = ?', [memberId, board.workspace_id])
  if (!member || member.deactivated_at || member.status === 'suspended') return null
  return accessFor(ctx, member, board).canView ? member : null
}

function person(m: MemberRow) {
  return { id: m.id, name: m.display_name, isAgent: m.member_type === 'agent' }
}

/** Queue one event for an actual assignment change. Rolled-back transactions discard it. */
export function recordAssignmentChange(
  ctx: Ctx,
  actor: Actor,
  cardId: string,
  memberId: string,
  event: 'card.assigned' | 'card.unassigned',
): void {
  try {
    const card = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [cardId])
    if (!card) return
    const boardId = card.board_id
    // Inactive assignments (lost access, deactivated or suspended) do not wake anyone.
    if (!activeAssignmentMember(ctx, boardId, memberId)) return
    const actorData = person(actor.member)
    ctx.db.afterCommit(() => {
      // Capture the committed card before later changes can alter it.
      let snapshot: Record<string, unknown> | null = null
      try {
        const committed = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [cardId])
        const member = activeAssignmentMember(ctx, boardId, memberId)
        if (!committed || committed.board_id !== boardId || !member) return
        snapshot = {
          cardId: committed.id,
          cardNumber: committed.number,
          title: committed.title,
          listId: committed.list_id,
          card: { id: committed.id, number: committed.number, title: committed.title, boardId, listId: committed.list_id },
          assignee: person(member),
          actor: actorData,
        }
      } catch {
        return
      }
      // Let the synchronous caller dispatch card.created before assignment events.
      queueMicrotask(() => {
        try {
          if (!snapshot) return
          const current = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [cardId])
          if (!current || current.board_id !== boardId) return
          if (!activeAssignmentMember(ctx, boardId, memberId)) return
          dispatchBoardWebhookEvent(ctx, boardId, event, snapshot)
        } catch {
          // Never fail a committed card change because a webhook could not be prepared.
        }
      })
    })
  } catch {
    // Never fail a card change because a webhook could not be prepared.
  }
}
