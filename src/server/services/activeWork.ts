import type { Ctx } from '../context'
import type { ActiveWorkSession } from '../../shared/types'
import { badRequest, forbidden, notFound } from '../util/errors'
import { newId } from '../util/ids'
import { requireBoardAccess } from './permissions'
import type { ActiveWorkRow, Actor, CardRow, MemberRow } from './rows'

export const DEFAULT_ACTIVE_WORK_TTL_SECONDS = 300
export const MIN_ACTIVE_WORK_TTL_SECONDS = 1
export const MAX_ACTIVE_WORK_TTL_SECONDS = 3600

function toDto(row: ActiveWorkRow): ActiveWorkSession {
  return {
    id: row.id,
    boardId: row.board_id,
    cardId: row.card_id,
    actorMemberId: row.actor_member_id,
    actorName: row.actor_name,
    actorType: row.actor_type === 'agent' ? 'agent' : 'human',
    actionText: row.action_text,
    startedAt: row.started_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    expiresAt: row.expires_at,
  }
}

export function pruneExpiredActiveWork(ctx: Ctx, boardId?: string, nowIso = new Date().toISOString()): number {
  if (boardId) {
    return ctx.db.run('DELETE FROM card_active_work WHERE board_id = ? AND expires_at <= ?', [boardId, nowIso]).changes
  }
  return ctx.db.run('DELETE FROM card_active_work WHERE expires_at <= ?', [nowIso]).changes
}

/** Internal read for BoardSnapshot (caller already checked board read access). */
export function listBoardActiveWorkUnchecked(ctx: Ctx, boardId: string, nowIso = new Date().toISOString()): ActiveWorkSession[] {
  const rows = ctx.db.all<ActiveWorkRow>(
    `SELECT * FROM card_active_work
     WHERE board_id = ? AND expires_at > ?
     ORDER BY last_heartbeat_at DESC, started_at DESC`,
    [boardId, nowIso],
  )
  return rows.map(toDto)
}

export function listBoardActiveWork(ctx: Ctx, member: MemberRow, boardId: string, nowIso = new Date().toISOString()): ActiveWorkSession[] {
  requireBoardAccess(ctx, member, boardId, 'view')
  return listBoardActiveWorkUnchecked(ctx, boardId, nowIso)
}

export function upsertCardActiveWork(
  ctx: Ctx,
  actor: Actor,
  cardId: string,
  input: { actionText?: string | null; ttlSeconds?: number | null },
  nowMs = Date.now(),
): ActiveWorkSession {
  const card = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [cardId])
  if (!card) throw notFound('Card')
  requireBoardAccess(ctx, actor.member, card.board_id, 'edit')

  const actionText = typeof input.actionText === 'string' ? input.actionText.trim().slice(0, 240) : ''
  if (!actionText) throw badRequest('actionText is required')

  let ttlSeconds = DEFAULT_ACTIVE_WORK_TTL_SECONDS
  if (input.ttlSeconds !== undefined && input.ttlSeconds !== null) {
    const n = Number(input.ttlSeconds)
    if (!Number.isFinite(n) || n < MIN_ACTIVE_WORK_TTL_SECONDS || n > MAX_ACTIVE_WORK_TTL_SECONDS) {
      throw badRequest(`ttlSeconds must be between ${MIN_ACTIVE_WORK_TTL_SECONDS} and ${MAX_ACTIVE_WORK_TTL_SECONDS}`)
    }
    ttlSeconds = Math.round(n)
  }

  const nowIso = new Date(nowMs).toISOString()
  const expiresIso = new Date(nowMs + ttlSeconds * 1000).toISOString()
  const actorType: 'human' | 'agent' = actor.member.member_type === 'agent' ? 'agent' : 'human'
  const actorName = actor.member.display_name || actor.member.username || 'Member'

  pruneExpiredActiveWork(ctx, card.board_id, nowIso)

  const existing = ctx.db.get<ActiveWorkRow>(
    'SELECT * FROM card_active_work WHERE card_id = ? AND actor_member_id = ?',
    [card.id, actor.member.id],
  )

  let session: ActiveWorkSession
  if (existing && existing.expires_at > nowIso) {
    ctx.db.run(
      `UPDATE card_active_work
       SET actor_name = ?, actor_type = ?, action_text = ?, last_heartbeat_at = ?, expires_at = ?
       WHERE id = ?`,
      [actorName, actorType, actionText, nowIso, expiresIso, existing.id],
    )
    session = {
      id: existing.id,
      boardId: card.board_id,
      cardId: card.id,
      actorMemberId: actor.member.id,
      actorName,
      actorType,
      actionText,
      startedAt: existing.started_at,
      lastHeartbeatAt: nowIso,
      expiresAt: expiresIso,
    }
  } else {
    const id = newId('aw')
    ctx.db.run(
      `INSERT INTO card_active_work
         (id, workspace_id, board_id, card_id, actor_member_id, actor_name, actor_type, action_text, started_at, last_heartbeat_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(card_id, actor_member_id) DO UPDATE SET
         id = excluded.id,
         actor_name = excluded.actor_name,
         actor_type = excluded.actor_type,
         action_text = excluded.action_text,
         started_at = excluded.started_at,
         last_heartbeat_at = excluded.last_heartbeat_at,
         expires_at = excluded.expires_at`,
      [id, actor.member.workspace_id, card.board_id, card.id, actor.member.id, actorName, actorType, actionText, nowIso, nowIso, expiresIso],
    )
    session = {
      id,
      boardId: card.board_id,
      cardId: card.id,
      actorMemberId: actor.member.id,
      actorName,
      actorType,
      actionText,
      startedAt: nowIso,
      lastHeartbeatAt: nowIso,
      expiresAt: expiresIso,
    }
  }

  ctx.bus.publish({
    type: 'active_work',
    boardId: card.board_id,
    cardId: card.id,
    memberId: actor.member.id,
    clientId: actor.clientId,
    activeWork: session,
    activeWorkAction: 'upsert',
  })

  return session
}

export function stopCardActiveWork(
  ctx: Ctx,
  actor: Actor,
  cardId: string,
  targetActorMemberId?: string,
): { stopped: boolean; cardId: string; boardId: string; actorMemberId: string } {
  const card = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [cardId])
  if (!card) throw notFound('Card')
  const access = requireBoardAccess(ctx, actor.member, card.board_id, 'edit')

  const targetId = targetActorMemberId && targetActorMemberId.trim() ? targetActorMemberId.trim() : actor.member.id
  if (targetId !== actor.member.id) {
    const isAdmin = actor.member.role === 'admin' || access.canAdmin
    if (!isAdmin) throw forbidden('Only an admin can clear another member’s active work session')
  }

  const res = ctx.db.run(
    'DELETE FROM card_active_work WHERE card_id = ? AND actor_member_id = ?',
    [card.id, targetId],
  )

  ctx.bus.publish({
    type: 'active_work',
    boardId: card.board_id,
    cardId: card.id,
    memberId: targetId,
    clientId: actor.clientId,
    activeWorkAction: 'stop',
  })

  return {
    stopped: res.changes > 0,
    cardId: card.id,
    boardId: card.board_id,
    actorMemberId: targetId,
  }
}
