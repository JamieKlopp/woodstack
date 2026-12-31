import type { Ctx } from '../context'
import { nowIso } from '../context'
import type { AgentMeta, Member, MemberStatus, Role } from '../../shared/types'
import { AVATAR_COLORS } from '../../shared/palette'
import { initialsFor, normalizeUsername } from '../../shared/mentions'
import { newId } from '../util/ids'
import { badRequest, conflict, notFound } from '../util/errors'
import { audit, requireWorkspaceAdmin, roleValue, statusValue } from './admin'
import {
  createApiTokenForMember,
  listApiTokensForMember,
  revokeApiToken,
  type ApiTokenInfo,
} from './apiTokens'
import { findMemberByUsername, getMember, memberDto, uniqueDefaultHandle } from './members'
import type { Actor, MemberRow } from './rows'

export interface AgentOwnerSummary {
  id: string
  displayName: string
  username: string
}

export interface AgentMemberView {
  member: Member
  owner: AgentOwnerSummary | null
  tokens: ApiTokenInfo[]
  assignedCards: number
}

export function normalizeAgentMeta(input: unknown, ctx?: Ctx): AgentMeta | null {
  if (input === null || input === undefined) return null
  if (typeof input !== 'object' || Array.isArray(input)) throw badRequest('agentMeta must be an object')
  const raw = input as Record<string, unknown>
  const meta: AgentMeta = {}
  if (typeof raw.provider === 'string' && raw.provider.trim()) meta.provider = raw.provider.trim().slice(0, 80)
  if (typeof raw.model === 'string' && raw.model.trim()) meta.model = raw.model.trim().slice(0, 120)
  if (typeof raw.description === 'string' && raw.description.trim()) meta.description = raw.description.trim().slice(0, 500)
  if (typeof raw.ownerMemberId === 'string' && raw.ownerMemberId.trim()) {
    const ownerId = raw.ownerMemberId.trim().slice(0, 80)
    if (ctx) {
      const owner = getMember(ctx, ownerId)
      if (!owner) throw badRequest('ownerMemberId does not match a workspace member')
      if (owner.member_type === 'agent') throw badRequest('An AI agent cannot be owned by another AI agent')
    }
    meta.ownerMemberId = ownerId
  }
  if (Array.isArray(raw.capabilities)) {
    meta.capabilities = raw.capabilities
      .filter((c): c is string => typeof c === 'string' && !!c.trim())
      .map((c) => c.trim().slice(0, 60))
      .slice(0, 20)
  }
  if (raw.approvalPolicy !== undefined && raw.approvalPolicy !== null) {
    if (typeof raw.approvalPolicy !== 'object' || Array.isArray(raw.approvalPolicy)) {
      throw badRequest('approvalPolicy must be an object')
    }
    const ap = raw.approvalPolicy as Record<string, unknown>
    const mode = ap.mode
    if (mode !== 'inherit' && mode !== 'custom' && mode !== 'all_writes' && mode !== 'trusted') {
      throw badRequest('approvalPolicy.mode must be inherit, custom, all_writes, or trusted')
    }
    const override: NonNullable<AgentMeta['approvalPolicy']> = { mode }
    if (mode === 'custom' && ap.gates && typeof ap.gates === 'object' && !Array.isArray(ap.gates)) {
      const g = ap.gates as Record<string, unknown>
      const cleanGates: NonNullable<NonNullable<AgentMeta['approvalPolicy']>['gates']> = {}
      if (typeof g.schedule_shift === 'boolean') cleanGates.schedule_shift = g.schedule_shift
      if (typeof g.move_done_blocked === 'boolean') cleanGates.move_done_blocked = g.move_done_blocked
      if (typeof g.delete_card === 'boolean') cleanGates.delete_card = g.delete_card
      if (typeof g.bulk_update === 'boolean') cleanGates.bulk_update = g.bulk_update
      override.gates = cleanGates
    }
    meta.approvalPolicy = override
  }
  return Object.keys(meta).length ? meta : null
}

function buildAgentView(ctx: Ctx, row: MemberRow): AgentMemberView {
  const member = memberDto(row)
  let owner: AgentOwnerSummary | null = null
  if (member.agentMeta?.ownerMemberId) {
    const o = getMember(ctx, member.agentMeta.ownerMemberId)
    if (o) owner = { id: o.id, displayName: o.display_name, username: o.username }
  }
  const assignedCards =
    ctx.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM card_members cm
       JOIN cards c ON c.id = cm.card_id
       WHERE cm.member_id = ? AND c.archived_at IS NULL`,
      [row.id],
    )?.n ?? 0
  return {
    member,
    owner,
    tokens: listApiTokensForMember(ctx, row.id),
    assignedCards,
  }
}

export function listAgentMembers(ctx: Ctx, opts: { includeDeactivated?: boolean } = {}): AgentMemberView[] {
  const rows = ctx.db.all<MemberRow>(
    `SELECT * FROM members WHERE workspace_id = ? AND member_type = 'agent' ${opts.includeDeactivated ? '' : 'AND deactivated_at IS NULL'}
     ORDER BY display_name COLLATE NOCASE`,
    [ctx.workspaceId],
  )
  return rows.map((r) => buildAgentView(ctx, r))
}

export function requireAgentMember(ctx: Ctx, id: string): MemberRow {
  const m = getMember(ctx, id)
  if (!m || m.member_type !== 'agent') throw notFound('Agent member')
  return m
}

export function createAgentMember(
  ctx: Ctx,
  actor: Actor,
  input: {
    name?: string
    username?: string
    role?: Role | string
    color?: string
    agentMeta?: unknown
    mintToken?: boolean
    tokenName?: string
    tokenScopes?: unknown
    tokenExpiresInDays?: unknown
    boardIds?: string[]
    scopeTokenToBoards?: boolean
  },
): { agent: AgentMemberView; token?: string; tokenInfo?: ApiTokenInfo; addedBoards: Array<{ id: string; title: string }> } {
  requireWorkspaceAdmin(actor)
  const displayName = (input.name ?? '').trim().slice(0, 80)
  if (!displayName) throw badRequest('Agent name is required')
  const role: Role = input.role !== undefined ? roleValue(input.role) : 'member'

  let username: string
  if (input.username && input.username.trim()) {
    username = normalizeUsername(input.username)
    if (!username) throw badRequest('Username must use letters, numbers, dots, hyphens or underscores')
    if (findMemberByUsername(ctx, username)) throw conflict(`The handle @${username} is already taken`)
  } else {
    username = uniqueDefaultHandle(ctx, displayName)
  }

  const meta = normalizeAgentMeta(input.agentMeta, ctx)
  const existingCount = ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM members WHERE workspace_id = ?', [ctx.workspaceId])!.n
  const color = input.color && /^#[0-9a-f]{6}$/i.test(input.color) ? input.color : AVATAR_COLORS[existingCount % AVATAR_COLORS.length]
  const id = newId('ag')
  const now = nowIso(ctx)

  ctx.db.run(
    `INSERT INTO members (id, workspace_id, username, display_name, initials, email, color, role, status, member_type, agent_meta_json, created_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'active', 'agent', ?, ?)`,
    [id, ctx.workspaceId, username, displayName, initialsFor(displayName), color, role, meta ? JSON.stringify(meta) : null, now],
  )

  const addedBoards: Array<{ id: string; title: string }> = []
  const requestedBoardIds = Array.isArray(input.boardIds)
    ? [...new Set(input.boardIds.filter((b): b is string => typeof b === 'string' && !!b.trim()).map((b) => b.trim()))]
    : []
  for (const boardId of requestedBoardIds) {
    const board = ctx.db.get<{ id: string; title: string }>(
      'SELECT id, title FROM boards WHERE id = ? AND workspace_id = ? AND archived_at IS NULL',
      [boardId, ctx.workspaceId],
    )
    if (!board) continue
    ctx.db.run(
      'INSERT OR IGNORE INTO board_members (board_id, member_id, role, added_at) VALUES (?, ?, ?, ?)',
      [board.id, id, role, now],
    )
    addedBoards.push(board)
  }

  let minted: { token: string; info: ApiTokenInfo } | undefined
  if (input.mintToken) {
    const scopedBoardIds = input.scopeTokenToBoards && addedBoards.length > 0 ? addedBoards.map((b) => b.id) : undefined
    minted = createApiTokenForMember(ctx, id, {
      name: input.tokenName?.trim() || `${displayName} token`,
      scopes: input.tokenScopes ?? (role === 'viewer' || role === 'observer' ? ['read'] : ['read', 'write']),
      expiresInDays: input.tokenExpiresInDays,
      ...(scopedBoardIds ? { allowedBoardIds: scopedBoardIds, workspaceScope: 'boards' } : {}),
    })
  }

  const row = requireAgentMember(ctx, id)
  audit(ctx, actor, 'agent.create', { id: row.id, name: row.display_name }, `Created AI agent ${row.display_name} (@${row.username}) as ${role}`, {
    role,
    provider: meta?.provider ?? null,
    model: meta?.model ?? null,
    mintedToken: !!minted,
    addedBoardIds: addedBoards.map((b) => b.id),
  })
  ctx.bus.publish({ type: 'members', clientId: actor.clientId })
  for (const b of addedBoards) {
    ctx.bus.publish({ type: 'board', boardId: b.id, clientId: actor.clientId })
  }
  return {
    agent: buildAgentView(ctx, row),
    ...(minted ? { token: minted.token, tokenInfo: minted.info } : {}),
    addedBoards,
  }
}

export function updateAgentMember(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
  patch: {
    name?: string
    role?: Role | string
    agentMeta?: unknown
    active?: boolean
    status?: MemberStatus | string
  },
): AgentMemberView {
  requireWorkspaceAdmin(actor)
  const current = requireAgentMember(ctx, agentId)
  const sets: string[] = []
  const params: (string | number | null)[] = []
  const changes: Record<string, unknown> = {}

  if (patch.name !== undefined) {
    const displayName = patch.name.trim().slice(0, 80)
    if (!displayName) throw badRequest('Agent name cannot be empty')
    sets.push('display_name = ?', 'initials = ?')
    params.push(displayName, initialsFor(displayName))
    changes.name = displayName
  }
  if (patch.role !== undefined) {
    const role = roleValue(patch.role)
    sets.push('role = ?')
    params.push(role)
    changes.role = role
  }
  if (patch.agentMeta !== undefined) {
    const meta = normalizeAgentMeta(patch.agentMeta, ctx)
    sets.push('agent_meta_json = ?')
    params.push(meta ? JSON.stringify(meta) : null)
    changes.agentMeta = meta
  }
  const desiredStatus =
    patch.status !== undefined
      ? statusValue(patch.status)
      : patch.active !== undefined
        ? patch.active
          ? 'active'
          : 'suspended'
        : undefined
  if (desiredStatus !== undefined) {
    const now = nowIso(ctx)
    sets.push('status = ?', 'deactivated_at = ?')
    params.push(desiredStatus, desiredStatus === 'suspended' ? now : null)
    changes.status = desiredStatus
  }

  if (sets.length > 0) {
    sets.push('updated_at = ?')
    params.push(nowIso(ctx), current.id)
    ctx.db.run(`UPDATE members SET ${sets.join(', ')} WHERE id = ?`, params)
    const updated = requireAgentMember(ctx, current.id)
    audit(ctx, actor, 'agent.update', { id: updated.id, name: updated.display_name }, `Updated AI agent ${updated.display_name}`, changes)
    return buildAgentView(ctx, updated)
  }
  return buildAgentView(ctx, current)
}

export function mintAgentToken(
  ctx: Ctx,
  actor: Actor,
  agentId: string,
  input: {
    name?: string
    scopes?: unknown
    expiresInDays?: unknown
    allowedBoardIds?: unknown
    boardIds?: unknown
    workspaceScope?: unknown
  },
): { token: string; info: ApiTokenInfo } {
  requireWorkspaceAdmin(actor)
  const agent = requireAgentMember(ctx, agentId)
  if (agent.deactivated_at || agent.status === 'suspended') {
    throw badRequest('Cannot mint a token for a deactivated AI agent')
  }
  const created = createApiTokenForMember(ctx, agent.id, {
    name: input.name?.trim() || `${agent.display_name} token`,
    scopes: input.scopes ?? (agent.role === 'viewer' || agent.role === 'observer' ? ['read'] : ['read', 'write']),
    expiresInDays: input.expiresInDays,
    allowedBoardIds: input.allowedBoardIds,
    boardIds: input.boardIds,
    workspaceScope: input.workspaceScope,
  })
  audit(ctx, actor, 'agent.token.mint', { id: agent.id, name: agent.display_name }, `Minted scoped token "${created.info.name}" for AI agent ${agent.display_name}`, {
    tokenId: created.info.id,
    scopes: created.info.scopes,
    allowedBoardIds: created.info.allowedBoardIds,
    workspaceScope: created.info.workspaceScope,
  })
  return created
}

export function revokeAgentToken(ctx: Ctx, actor: Actor, agentId: string, tokenId: string): ApiTokenInfo {
  requireWorkspaceAdmin(actor)
  const agent = requireAgentMember(ctx, agentId)
  const row = ctx.db.get<{ id: string; member_id: string }>('SELECT id, member_id FROM api_tokens WHERE id = ?', [tokenId])
  if (!row || row.member_id !== agent.id) throw notFound('Token')
  const revoked = revokeApiToken(ctx, actor, tokenId)
  audit(ctx, actor, 'agent.token.revoke', { id: agent.id, name: agent.display_name }, `Revoked token "${revoked.name}" for AI agent ${agent.display_name}`, {
    tokenId: revoked.id,
  })
  return revoked
}
