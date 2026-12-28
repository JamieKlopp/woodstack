import type { Ctx } from '../context'
import { isReadOnlyRole, type Role } from '../../shared/types'
import { forbidden, notFound } from '../util/errors'
import type { Actor, BoardRow, MemberRow } from './rows'
import { assertTokenBoardAllowed, tokenAllowedBoardIds } from './tokenScope'

export interface BoardAccess {
  board: BoardRow
  boardRole: Role | null
  canView: boolean
  canEdit: boolean
  canAdmin: boolean
}

/**
 * Workspace admins can see and manage every board. Workspace-visible boards are open
 * to every workspace member. Private boards are limited to their board members.
 * Archived boards are read-only until restored. Viewers / observers (workspace or board) are read-only.
 */
export function accessFor(ctx: Ctx, member: MemberRow, board: BoardRow): BoardAccess {
  const access = accessForMember(ctx, member, board)
  // Board-limited tokens: boards outside the token's allowed list are invisible.
  if (access.canView && !tokenAllowsBoardSafe(board.id)) {
    return { board, boardRole: access.boardRole, canView: false, canEdit: false, canAdmin: false }
  }
  return access
}

function tokenAllowsBoardSafe(boardId: string): boolean {
  const ids = tokenAllowedBoardIds()
  return ids === null || ids.includes(boardId)
}

function accessForMember(ctx: Ctx, member: MemberRow, board: BoardRow): BoardAccess {
  const bm = ctx.db.get<{ role: Role }>('SELECT role FROM board_members WHERE board_id = ? AND member_id = ?', [
    board.id,
    member.id,
  ])
  const isWsAdmin = member.role === 'admin'
  const boardRole = bm?.role ?? null
  const canView = board.workspace_id === ctx.workspaceId && (isWsAdmin || !!bm || board.visibility === 'workspace')
  const canAdmin = canView && (isWsAdmin || boardRole === 'admin')
  // Viewers & observers are read-only: a read-only board role on that board, or a workspace viewer/observer
  // on every board where they have not been given an explicit board member or board admin role.
  const readOnly =
    isReadOnlyRole(boardRole) || (isReadOnlyRole(member.role) && boardRole !== 'admin' && boardRole !== 'member')
  const canEdit = canView && !board.archived_at && (canAdmin || !readOnly)
  return { board, boardRole, canView, canEdit, canAdmin }
}

export function requireWriteRole(actor: Actor, message = 'Read-only viewers cannot make changes'): void {
  if (isReadOnlyRole(actor.member.role)) throw forbidden(message)
}

export function requireAdminRole(actor: Actor, message = 'Only workspace admins can do that'): void {
  if (actor.member.role !== 'admin') throw forbidden(message)
}

export function getBoardRow(ctx: Ctx, boardId: string): BoardRow | undefined {
  return ctx.db.get<BoardRow>('SELECT * FROM boards WHERE id = ? AND workspace_id = ?', [boardId, ctx.workspaceId])
}

export function requireBoardAccess(
  ctx: Ctx,
  member: MemberRow,
  boardId: string,
  level: 'view' | 'edit' | 'admin',
): BoardAccess {
  assertTokenBoardAllowed(boardId)
  const board = getBoardRow(ctx, boardId)
  if (!board) throw notFound('Board')
  const access = accessFor(ctx, member, board)
  if (!access.canView) throw notFound('Board')
  if (level === 'edit' && !access.canEdit) {
    throw forbidden(board.archived_at ? 'This board is archived. Restore it to make changes.' : undefined)
  }
  if (level === 'admin' && !access.canAdmin) throw forbidden('Only board admins can do that')
  return access
}

/** SQL fragment restricting a `boards b` alias to boards the member can view. */
export function visibleBoardsSql(
  ctx: Ctx,
  member: MemberRow,
): { sql: string; params: Record<string, string | number> } {
  const allowed = tokenAllowedBoardIds()
  const limit = allowed === null ? '' : allowed.length ? ` AND b.id IN (${allowed.map((id) => "'" + id.replace(/'/g, "''") + "'").join(', ')})` : ' AND 0'
  if (member.role === 'admin') return { sql: 'b.workspace_id = $vb_ws' + limit, params: { vb_ws: ctx.workspaceId } }
  return {
    sql: `b.workspace_id = $vb_ws AND (b.visibility = 'workspace' OR EXISTS (
      SELECT 1 FROM board_members vbm WHERE vbm.board_id = b.id AND vbm.member_id = $vb_member))` + limit,
    params: { vb_ws: ctx.workspaceId, vb_member: member.id },
  }
}
