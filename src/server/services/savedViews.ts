import type { Ctx } from '../context'
import { rejectCredentialFields } from '../db/proposalSecrets'
import type { BoardDefaultView, SavedView, SavedViewFilter } from '../../shared/types'
import { badRequest, notFound } from '../util/errors'
import { newId } from '../util/ids'
import { requireBoardAccess } from './permissions'
import { enforceGate, maybeGateAgentWrite } from './approvals'
import type { Actor, SavedViewRow } from './rows'

const VALID_VIEWS = new Set<BoardDefaultView>(['board', 'table', 'timeline', 'gantt', 'calendar', 'workload'])

function savedViewDto(row: SavedViewRow): SavedView {
  let filter: SavedViewFilter = {}
  try {
    const parsed = JSON.parse(row.filter_json)
    if (parsed && typeof parsed === 'object') filter = parsed as SavedViewFilter
  } catch {
    filter = {}
  }
  return {
    id: row.id,
    boardId: row.board_id,
    name: row.name,
    viewType: (VALID_VIEWS.has(row.view_type as BoardDefaultView) ? row.view_type : 'board') as BoardDefaultView,
    filter,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
  }
}

export function listSavedViews(ctx: Ctx, actor: Actor, boardId: string): SavedView[] {
  requireBoardAccess(ctx, actor.member, boardId, 'view')
  return ctx.db
    .all<SavedViewRow>('SELECT * FROM saved_views WHERE board_id = ? ORDER BY created_at ASC, id ASC', [boardId])
    .map(savedViewDto)
}

export function createSavedView(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  input: { name: string; viewType: string; filter?: SavedViewFilter },
): SavedView {
  rejectCredentialFields(input.filter, 'filter')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: boardId,
      cardId: null,
      operation: 'agent_change',
      summary: 'Create saved view "' + String(input.name ?? '').slice(0, 120) + '"',
      payload: { kind: 'create_saved_view', boardId, input },
      before: null,
      after: { name: input.name },
    }),
  )
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  const name = (input.name ?? '').trim()
  if (!name) throw badRequest('View name is required')
  if (name.length > 80) throw badRequest('View name must be at most 80 characters')
  const viewType = VALID_VIEWS.has(input.viewType as BoardDefaultView) ? (input.viewType as BoardDefaultView) : 'board'
  const id = newId('sv')
  const now = ctx.now().toISOString()
  ctx.db.run(
    'INSERT INTO saved_views (id, board_id, name, view_type, filter_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, boardId, name, viewType, JSON.stringify(input.filter ?? {}), actor.member.id, now],
  )
  ctx.bus.publish({ type: 'board', boardId, clientId: actor.clientId })
  return savedViewDto(ctx.db.get<SavedViewRow>('SELECT * FROM saved_views WHERE id = ?', [id])!)
}

export function deleteSavedView(ctx: Ctx, actor: Actor, viewId: string): void {
  const row = ctx.db.get<SavedViewRow>('SELECT * FROM saved_views WHERE id = ?', [viewId])
  if (!row) throw notFound('Saved view not found')
  requireBoardAccess(ctx, actor.member, row.board_id, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: row.board_id,
      cardId: null,
      operation: 'agent_change',
      summary: 'Delete saved view',
      payload: { kind: 'delete_saved_view', viewId },
      before: { viewId },
      after: { viewId, deleted: true },
    }),
  )
  ctx.db.run('DELETE FROM saved_views WHERE id = ?', [viewId])
  ctx.bus.publish({ type: 'board', boardId: row.board_id, clientId: actor.clientId })
}
