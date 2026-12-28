import { tokenAllowedBoardIds } from './tokenScope'
import type { Ctx } from '../context'
import { nowIso } from '../context'
import type { AuditActorType, AuditLogEntry } from '../../shared/types'
import { requireBoardAccess } from './permissions'
import type { Actor } from './rows'

interface AuditLogRow {
  id: number
  workspace_id: string
  actor_member_id: string | null
  actor_type: AuditActorType
  actor_name: string
  approver_member_id: string | null
  approver_name: string | null
  board_id: string | null
  board_title?: string | null
  card_id: string | null
  proposal_id: string | null
  action_type: string
  summary: string
  before_json: string | null
  after_json: string | null
  created_at: string
}

export interface RecordAuditInput {
  actor?: Actor | null
  actorMemberId?: string | null
  actorType?: AuditActorType
  actorName?: string
  approverMemberId?: string | null
  approverName?: string | null
  boardId?: string | null
  cardId?: string | null
  proposalId?: string | null
  actionType: string
  summary: string
  before?: Record<string, unknown> | null
  after?: Record<string, unknown> | null
}

function parseJsonObj(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function rowToDto(row: AuditLogRow): AuditLogEntry {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    actorMemberId: row.actor_member_id,
    actorType: row.actor_type,
    actorName: row.actor_name,
    approverMemberId: row.approver_member_id,
    approverName: row.approver_name,
    boardId: row.board_id,
    boardTitle: row.board_title ?? null,
    cardId: row.card_id,
    proposalId: row.proposal_id,
    actionType: row.action_type,
    summary: row.summary,
    before: parseJsonObj(row.before_json),
    after: parseJsonObj(row.after_json),
    createdAt: row.created_at,
  }
}

export function recordAudit(ctx: Ctx, input: RecordAuditInput): AuditLogEntry {
  const actorMemberId = input.actorMemberId !== undefined ? input.actorMemberId : (input.actor?.member.id ?? null)
  const actorType: AuditActorType =
    input.actorType ?? (input.actor ? (input.actor.member.member_type === 'agent' ? 'agent' : 'human') : 'system')
  const actorName = input.actorName ?? input.actor?.member.display_name ?? 'System'
  const createdAt = nowIso(ctx)
  const beforeJson = input.before !== undefined && input.before !== null ? JSON.stringify(input.before) : null
  const afterJson = input.after !== undefined && input.after !== null ? JSON.stringify(input.after) : null

  const res = ctx.db.run(
    `INSERT INTO audit_log
      (workspace_id, actor_member_id, actor_type, actor_name, approver_member_id, approver_name,
       board_id, card_id, proposal_id, action_type, summary, before_json, after_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      ctx.workspaceId,
      actorMemberId,
      actorType,
      actorName,
      input.approverMemberId ?? null,
      input.approverName ?? null,
      input.boardId ?? null,
      input.cardId ?? null,
      input.proposalId ?? null,
      input.actionType,
      input.summary,
      beforeJson,
      afterJson,
      createdAt,
    ],
  )

  const boardTitle = input.boardId
    ? (ctx.db.get<{ title: string }>('SELECT title FROM boards WHERE id = ?', [input.boardId])?.title ?? null)
    : null
  const entry: AuditLogEntry = {
    id: res.lastId,
    workspaceId: ctx.workspaceId,
    actorMemberId,
    actorType,
    actorName,
    approverMemberId: input.approverMemberId ?? null,
    approverName: input.approverName ?? null,
    boardId: input.boardId ?? null,
    boardTitle,
    cardId: input.cardId ?? null,
    proposalId: input.proposalId ?? null,
    actionType: input.actionType,
    summary: input.summary,
    before: input.before ?? null,
    after: input.after ?? null,
    createdAt,
  }
  if (
    entry.actionType.startsWith('comms.') ||
    entry.actionType.startsWith('proposal.') ||
    entry.actionType.startsWith('agent.')
  ) {
    ctx.bus.publish({
      type: 'audit',
      boardId: entry.boardId ?? undefined,
      cardId: entry.cardId ?? undefined,
      clientId: input.actor?.clientId ?? null,
      auditEntry: entry,
    })
  }
  return entry
}

export interface AuditLogQuery {
  actorType?: 'all' | AuditActorType
  memberId?: string
  actionType?: string
  boardId?: string
  q?: string
  limit?: number
  offset?: number
}

export interface AuditLogQueryResult {
  entries: AuditLogEntry[]
  total: number
  actionTypes: string[]
}

export function queryAuditLog(ctx: Ctx, actor: Actor, query: AuditLogQuery = {}): AuditLogQueryResult {
  const isWsAdmin = actor.member.role === 'admin' && !actor.member.deactivated_at && actor.member.status !== 'suspended'
  if (query.boardId) {
    requireBoardAccess(ctx, actor.member, query.boardId, 'view')
  }

  const where: string[] = ['a.workspace_id = ?']
  const params: (string | number | null)[] = [ctx.workspaceId]

  if (query.boardId) {
    where.push('a.board_id = ?')
    params.push(query.boardId)
  } else if (!isWsAdmin) {
    // Non-admins see audit entries for boards they can access, plus their own actions
    where.push(
      `(a.board_id IN (
          SELECT b.id FROM boards b
          LEFT JOIN board_members bm ON bm.board_id = b.id AND bm.member_id = ?
          WHERE b.workspace_id = ? AND (b.visibility = 'workspace' OR bm.member_id IS NOT NULL)
        ) OR a.actor_member_id = ? OR a.approver_member_id = ?)`,
    )
    params.push(actor.member.id, ctx.workspaceId, actor.member.id, actor.member.id)
  }

  const tokenBoards = tokenAllowedBoardIds()
  if (tokenBoards !== null) {
    where.push(tokenBoards.length ? `a.board_id IN (${tokenBoards.map(() => '?').join(', ')})` : '0')
    params.push(...tokenBoards)
  }
  if (query.actorType && query.actorType !== 'all') {
    where.push('a.actor_type = ?')
    params.push(query.actorType)
  }
  if (query.memberId) {
    where.push('(a.actor_member_id = ? OR a.approver_member_id = ?)')
    params.push(query.memberId, query.memberId)
  }
  if (query.actionType) {
    where.push('a.action_type = ?')
    params.push(query.actionType)
  }
  if (query.q && query.q.trim()) {
    const like = `%${query.q.trim().toLowerCase()}%`
    where.push('(lower(a.summary) LIKE ? OR lower(a.actor_name) LIKE ? OR lower(COALESCE(a.approver_name, \'\')) LIKE ? OR lower(a.action_type) LIKE ?)')
    params.push(like, like, like, like)
  }

  const whereSql = where.join(' AND ')
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 200)
  const offset = Math.max(query.offset ?? 0, 0)

  const total = ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_log a WHERE ${whereSql}`, params)?.n ?? 0
  const rows = ctx.db.all<AuditLogRow>(
    `SELECT a.*, b.title AS board_title
     FROM audit_log a
     LEFT JOIN boards b ON b.id = a.board_id
     WHERE ${whereSql}
     ORDER BY a.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  )

  const typeScopeWhere = query.boardId ? 'workspace_id = ? AND board_id = ?' : 'workspace_id = ?'
  const typeScopeParams = query.boardId ? [ctx.workspaceId, query.boardId] : [ctx.workspaceId]
  const actionTypes = ctx.db
    .all<{ action_type: string }>(`SELECT DISTINCT action_type FROM audit_log WHERE ${typeScopeWhere} ORDER BY action_type`, typeScopeParams)
    .map((r) => r.action_type)

  return {
    entries: rows.map(rowToDto),
    total,
    actionTypes,
  }
}
