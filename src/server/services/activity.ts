import { AsyncLocalStorage } from 'node:async_hooks'
import type { Ctx } from '../context'
import type { ActivityEntry } from '../../shared/types'
import { recordAudit } from './auditLog'

export interface ApprovalAttributionContext {
  agentMemberId: string
  agentName: string
  approverMemberId: string
  approverName: string
  proposalId: string
}

const approvalAttributionStorage = new AsyncLocalStorage<ApprovalAttributionContext>()

export function runWithApprovalAttribution<T>(
  context: ApprovalAttributionContext,
  fn: () => Promise<T> | T,
): Promise<T> | T {
  return approvalAttributionStorage.run(context, fn)
}

export interface LogInput {
  boardId: string
  cardId?: string | null
  memberId?: string | null
  actorName?: string | null
  type: string
  data?: Record<string, unknown>
  at?: string
}

export function logActivity(ctx: Ctx, input: LogInput): number {
  const at = input.at ?? ctx.now().toISOString()
  const approval = approvalAttributionStorage.getStore()
  const effectiveMemberId = approval ? approval.agentMemberId : (input.memberId ?? null)
  const effectiveActorName = approval
    ? `${approval.agentName} (approved by ${approval.approverName})`
    : (input.actorName ?? null)
  const effectiveData: Record<string, unknown> = approval
    ? {
        ...(input.data ?? {}),
        approvedBy: { id: approval.approverMemberId, name: approval.approverName },
        proposalId: approval.proposalId,
      }
    : (input.data ?? {})

  const r = ctx.db.run(
    `INSERT INTO activity (board_id, card_id, member_id, actor_name, type, data, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      input.boardId,
      input.cardId ?? null,
      effectiveMemberId,
      effectiveActorName,
      input.type,
      JSON.stringify(effectiveData),
      at,
    ],
  )
  ctx.db.run('UPDATE boards SET activity_at = MAX(activity_at, ?) WHERE id = ?', [at, input.boardId])
  try {
    const memberRow = effectiveMemberId
      ? ctx.db.get<{ display_name: string; member_type?: 'human' | 'agent' }>(
          'SELECT display_name, member_type FROM members WHERE id = ?',
          [effectiveMemberId],
        )
      : undefined
    const actorType = approval ? 'agent' : memberRow ? (memberRow.member_type === 'agent' ? 'agent' : 'human') : 'system'
    const actorName = approval ? approval.agentName : (memberRow?.display_name ?? input.actorName ?? 'System')
    const cardTitle =
      typeof effectiveData.title === 'string'
        ? effectiveData.title
        : typeof (effectiveData.card as { title?: unknown } | undefined)?.title === 'string'
          ? String((effectiveData.card as { title: string }).title)
          : null
    const summary = formatActivitySummary(input.type, actorName, cardTitle, effectiveData)
    recordAudit(ctx, {
      actorMemberId: effectiveMemberId,
      actorType,
      actorName,
      approverMemberId: approval?.approverMemberId ?? null,
      approverName: approval?.approverName ?? null,
      boardId: input.boardId,
      cardId: input.cardId ?? null,
      proposalId: approval?.proposalId ?? null,
      actionType: input.type,
      summary,
      after: Object.keys(effectiveData).length > 0 ? effectiveData : null,
    })
  } catch {
    /* audit mirror must never break primary write */
  }
  return r.lastId
}

interface ActivityRow {
  id: number
  board_id: string
  card_id: string | null
  member_id: string | null
  actor_name: string | null
  type: string
  data: string
  created_at: string
}

export function activityDto(r: ActivityRow): ActivityEntry {
  let data: Record<string, unknown> = {}
  try {
    data = JSON.parse(r.data)
  } catch {
    /* keep empty */
  }
  return {
    id: r.id,
    boardId: r.board_id,
    cardId: r.card_id,
    memberId: r.member_id,
    actorName: r.actor_name,
    type: r.type,
    data,
    createdAt: r.created_at,
  }
}

export function boardActivity(ctx: Ctx, boardId: string, opts: { before?: number; limit?: number } = {}): ActivityEntry[] {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
  const rows = ctx.db.all<ActivityRow>(
    `SELECT * FROM activity WHERE board_id = ? ${opts.before ? 'AND id < ?' : ''}
     ORDER BY created_at DESC, id DESC LIMIT ?`,
    opts.before ? [boardId, opts.before, limit] : [boardId, limit],
  )
  return rows.map(activityDto)
}

export function cardActivity(ctx: Ctx, cardId: string, limit = 100): ActivityEntry[] {
  return ctx.db
    .all<ActivityRow>(
      `SELECT * FROM activity WHERE card_id = ? AND type != 'comment_added' ORDER BY created_at DESC, id DESC LIMIT ?`,
      [cardId, limit],
    )
    .map(activityDto)
}

function formatActivitySummary(type: string, actorName: string, cardTitle: string | null, data: Record<string, unknown>): string {
  const ref = cardTitle ? `"${cardTitle}"` : 'a card'
  switch (type) {
    case 'card_created': return `${actorName} created ${ref}`
    case 'card_updated': return `${actorName} updated ${ref}`
    case 'card_moved': {
      const to = typeof data.toList === 'string' ? data.toList : typeof data.to === 'string' ? data.to : null
      return to ? `${actorName} moved ${ref} to "${to}"` : `${actorName} moved ${ref}`
    }
    case 'card_archived': return `${actorName} archived ${ref}`
    case 'card_restored': return `${actorName} restored ${ref}`
    case 'card_deleted': return `${actorName} deleted ${ref}`
    case 'comment_added': return `${actorName} commented on ${ref}`
    case 'dependency_created': return `${actorName} added a task dependency`
    case 'dependency_deleted': return `${actorName} removed a task dependency`
    case 'schedule_applied': return `${actorName} applied schedule changes`
    default: return `${actorName}: ${type.replace(/_/g, ' ')}${cardTitle ? ` (${ref})` : ''}`
  }
}
