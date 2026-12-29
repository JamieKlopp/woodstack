import type { Ctx } from '../context'
import { badRequest } from '../util/errors'
import { getMember } from './members'
import { accessFor, getBoardRow } from './permissions'
import type { MemberRow } from './rows'

/** Assigning a card never changes board membership or roles. */
export function canKeepAssignment(ctx: Ctx, boardId: string, memberId: string): boolean {
  const member = getMember(ctx, memberId)
  return !!member && canMemberView(ctx, member, boardId)
}

function canMemberView(ctx: Ctx, member: MemberRow, boardId: string): boolean {
  const board = getBoardRow(ctx, boardId)
  return !!board && member.workspace_id === board.workspace_id && accessFor(ctx, member, board).canView
}

export function canAssignMember(ctx: Ctx, boardId: string, memberId: string): boolean {
  const member = getMember(ctx, memberId)
  return !!member && !member.deactivated_at && canMemberView(ctx, member, boardId)
}

export function requireAssignableMember(ctx: Ctx, boardId: string, memberId: string): MemberRow {
  const member = getMember(ctx, memberId)
  if (!member || member.deactivated_at) throw badRequest('Unknown or deactivated member')
  const board = getBoardRow(ctx, boardId)
  if (!board || member.workspace_id !== board.workspace_id || !accessFor(ctx, member, board).canView) {
    if (board?.visibility === 'private') {
      throw badRequest(member.display_name + ' is not a member of this private board. Add them to the board first.')
    }
    throw badRequest(member.display_name + ' does not have access to this board. A board admin must give them access before they can be assigned.')
  }
  return member
}

/** Stored assignment whose person cannot currently view the board. */
export function assignmentIsInactive(ctx: Ctx, boardId: string, memberId: string): boolean {
  return !canKeepAssignment(ctx, boardId, memberId)
}
