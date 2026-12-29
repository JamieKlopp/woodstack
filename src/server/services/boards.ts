import { canKeepAssignment } from './assignments'
import type { Ctx } from '../context'
import type { BoardJiraSettings, BoardSnapshot, BoardSummary, CardSummary, List, Role, Visibility } from '../../shared/types'
import { themeFallbackCanvas } from '../../shared/branding'
import { BOARD_COLOR_KEYS, BOARD_THEME_KEYS, BOARD_THEMES, LABEL_COLOR_KEYS, THEME_CANVAS_COLORS, boardTheme, isImageTheme } from '../../shared/palette'
import { isAccentTheme } from '../../shared/accents'
import { OPTIONAL_STAGES, STANDARD_STAGES } from '../../shared/stages'
import { parseMiroUrl } from '../../shared/miro'
import { parseHex } from '../../shared/color'
import { jiraConfigured } from '../config'
import { toJpeg } from '../images'
import { newId } from '../util/ids'
import { badRequest, forbidden, notFound } from '../util/errors'
import { evenPositions } from '../util/positions'
import { logActivity } from './activity'
import { enforceGate, maybeGateAgentWrite, maybeGateBoardArchive, maybeGateBoardDelete, maybeGateWorkspaceWrite } from './approvals'
import { assertTokenWorkspaceWideAllowed } from './tokenScope'
import { buildBoardSummaries, buildCardSummaries, listDto } from './dto'
import { requireMember } from './members'
import { getBoardRow, requireBoardAccess, visibleBoardsSql } from './permissions'
import type { Actor, AttachmentRow, BoardRow, CardDependencyRow, CardRow, ChecklistRow, CheckItemRow, ListRow, MemberRow } from './rows'
import { purgeOrphanFiles } from './files'
import { purgeBoardThumbnail } from './boardThumbnails'
import { customThemeCanvas, isCustomThemeCanvas, listCustomThemes } from './customThemes'
import { listCustomFieldsForBoard } from './customFields'
import { listBoardActiveWorkUnchecked } from './activeWork'
import { isBoardDefaultView, isBoardViewPreset } from '../../shared/viewPresets'
import type { BoardDefaultView, BoardViewPreset } from '../../shared/types'
import { isCustomThemeKey } from '../../shared/customTheme'

export function normalizeMiro(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null || raw.trim() === '') return null
  const parsed = parseMiroUrl(raw)
  if (!parsed) throw badRequest('That does not look like a Miro board link (https://miro.com/app/board/…)')
  return parsed.boardUrl
}

function publishBoard(ctx: Ctx, actor: Actor | null, boardId: string, alsoList = false) {
  ctx.bus.publish({ type: 'board', boardId, clientId: actor?.clientId ?? null })
  if (alsoList) ctx.bus.publish({ type: 'boards', boardId, clientId: actor?.clientId ?? null })
}

export function listVisibleBoards(
  ctx: Ctx,
  member: MemberRow,
  opts: { archived?: 'exclude' | 'only' | 'include'; templates?: 'exclude' | 'only' | 'include' } = {},
): BoardSummary[] {
  const vis = visibleBoardsSql(ctx, member)
  const archived = opts.archived ?? 'exclude'
  const templates = opts.templates ?? 'include'
  const where = [vis.sql]
  if (archived === 'exclude') where.push('b.archived_at IS NULL')
  if (archived === 'only') where.push('b.archived_at IS NOT NULL')
  if (templates === 'exclude') where.push('b.is_template = 0')
  if (templates === 'only') where.push('b.is_template = 1')
  const rows = ctx.db.all<BoardRow>(
    `SELECT b.* FROM boards b WHERE ${where.join(' AND ')} ORDER BY b.title COLLATE NOCASE`,
    vis.params,
  )
  return buildBoardSummaries(ctx, member, rows)
}

export function boardSummary(ctx: Ctx, member: MemberRow, boardId: string): BoardSummary {
  const access = requireBoardAccess(ctx, member, boardId, 'view')
  return buildBoardSummaries(ctx, member, [access.board])[0]
}

export function getSnapshot(ctx: Ctx, member: MemberRow, boardId: string): BoardSnapshot {
  const access = requireBoardAccess(ctx, member, boardId, 'view')
  const lists = ctx.db.all<ListRow>(
    'SELECT * FROM lists WHERE board_id = ? AND archived_at IS NULL ORDER BY position',
    [boardId],
  )
  const cards = ctx.db.all<CardRow>(
    `SELECT c.* FROM cards c JOIN lists l ON l.id = c.list_id
     WHERE c.board_id = ? AND c.archived_at IS NULL AND l.archived_at IS NULL
     ORDER BY l.position, c.position`,
    [boardId],
  )
  const members = ctx.db.all<{ member_id: string; role: Role }>(
    `SELECT bm.member_id, bm.role FROM board_members bm JOIN members m ON m.id = bm.member_id
     WHERE bm.board_id = ? AND m.deactivated_at IS NULL ORDER BY bm.added_at`,
    [boardId],
  )
  const labels = ctx.db.all<{ id: string; board_id: string; name: string; color: string }>(
    'SELECT id, board_id, name, color FROM labels WHERE board_id = ? ORDER BY created_at',
    [boardId],
  )
  const checks = ctx.db.all<{
    id: string
    cardId: string
    cardTitle: string
    cardNumber: number
    checklistTitle: string
    text: string
    startAt: string | null
    dueAt: string | null
    assigneeId: string | null
    checked: number
  }>(
    `SELECT ci.id, cl.card_id AS cardId, c.title AS cardTitle, c.number AS cardNumber, cl.title AS checklistTitle, ci.text,
            ci.start_at AS startAt, ci.due_at AS dueAt, ci.assignee_id AS assigneeId, ci.checked
     FROM check_items ci
     JOIN checklists cl ON cl.id = ci.checklist_id
     JOIN cards c ON c.id = cl.card_id
     JOIN lists l ON l.id = c.list_id
     WHERE c.board_id = ? AND (ci.due_at IS NOT NULL OR ci.start_at IS NOT NULL) AND c.archived_at IS NULL AND l.archived_at IS NULL
     ORDER BY COALESCE(ci.start_at, ci.due_at), ci.due_at`,
    [boardId],
  )
  const templates = ctx.db.all<{ id: string; title: string }>(
    'SELECT id, title FROM card_templates WHERE board_id = ? ORDER BY created_at',
    [boardId],
  )
  return {
    board: buildBoardSummaries(ctx, member, [access.board])[0],
    lists: lists.map(listDto),
    cards: buildCardSummaries(ctx, cards),
    members: members.map((m) => ({ memberId: m.member_id, role: m.role })),
    labels: labels.map((l) => ({ id: l.id, boardId: l.board_id, name: l.name, color: l.color })),
    checks: checks.map((row) => ({ ...row, checked: !!row.checked })),
    templates: templates.map((row) => ({ id: row.id, boardId, title: row.title })),
    jira: boardJiraSettings(ctx, boardId),
    dependencies: ctx.db
      .all<CardDependencyRow>('SELECT * FROM card_dependencies WHERE board_id = ? ORDER BY created_at, id', [boardId])
      .map((d) => ({
        id: d.id,
        boardId: d.board_id,
        predecessorCardId: d.predecessor_card_id,
        successorCardId: d.successor_card_id,
        depType: d.dep_type,
        lagDays: d.lag_days,
        createdAt: d.created_at,
      })),
    customThemes: listCustomThemes(ctx),
    customFields: listCustomFieldsForBoard(ctx, boardId),
    activeWork: listBoardActiveWorkUnchecked(ctx, boardId),
  }
}

function boardJiraSettings(ctx: Ctx, boardId: string): BoardJiraSettings | null {
  if (!jiraConfigured(ctx.config)) return null
  const row = ctx.db.get<{ project_key: string | null; jql: string | null; sync_enabled: number; status_map: string }>(
    'SELECT project_key, jql, sync_enabled, status_map FROM board_jira WHERE board_id = ?',
    [boardId],
  )
  let statusMap: Record<string, string> = {}
  if (row?.status_map) {
    try {
      const parsed = JSON.parse(row.status_map) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === 'string') statusMap[key] = value
        }
      }
    } catch {
      statusMap = {}
    }
  }
  return {
    projectKey: row?.project_key ?? null,
    jql: row?.jql ?? null,
    syncEnabled: !!row?.sync_enabled,
    statusMap,
  }
}

export interface CreateBoardInput {
  title: string
  description?: string
  visibility?: Visibility
  color?: string
  miroUrl?: string | null
  /** 'standard' (default stage lists), 'blank', or the id of a template board. */
  template?: string
  includeSidelined?: boolean
  isTemplate?: boolean
  /** Board theme picked in the New board dialog. */
  theme?: string
}

function insertBoard(
  ctx: Ctx,
  actor: Actor,
  fields: {
    title: string
    description: string
    visibility: Visibility
    color: string
    miroUrl: string | null
    isTemplate: boolean
    at?: string
    source?: { id: string | null; shortLink: string | null; url: string | null }
  },
): BoardRow {
  const at = fields.at ?? ctx.now().toISOString()
  const row: BoardRow = {
    id: newId('bd'),
    workspace_id: ctx.workspaceId,
    title: fields.title,
    description: fields.description,
    visibility: fields.visibility,
    color: fields.color,
    miro_url: fields.miroUrl,
    is_template: fields.isTemplate ? 1 : 0,
    next_card_number: 1,
    source_id: fields.source?.id ?? null,
    source_short_link: fields.source?.shortLink ?? null,
    source_url: fields.source?.url ?? null,
    created_by: actor.member.id,
    created_at: at,
    updated_at: at,
    activity_at: at,
    archived_at: null,
    background_color: null,
    background_key: null,
    background_fit: 'cover',
  }
  ctx.db.run(
    `INSERT INTO boards (id, workspace_id, title, description, visibility, color, miro_url, is_template, next_card_number,
       source_id, source_short_link, source_url, created_by, created_at, updated_at, activity_at, archived_at)
     VALUES ($id, $workspace_id, $title, $description, $visibility, $color, $miro_url, $is_template, $next_card_number,
       $source_id, $source_short_link, $source_url, $created_by, $created_at, $updated_at, $activity_at, $archived_at)`,
    row as any,
  )
  ctx.db.run('INSERT INTO board_members (board_id, member_id, role, added_at) VALUES (?, ?, ?, ?)', [
    row.id,
    actor.member.id,
    'admin',
    at,
  ])
  return row
}

export { insertBoard as _insertBoard }

function cleanTitle(raw: string, what = 'Board'): string {
  const t = raw.replace(/\s+/g, ' ').trim().slice(0, 200)
  if (!t) throw badRequest(`${what} title is required`)
  return t
}

function cleanColor(color: string | undefined, fallback = 'teal'): string {
  return color && BOARD_COLOR_KEYS.includes(color) ? color : fallback
}

export function createBoard(ctx: Ctx, actor: Actor, input: CreateBoardInput): BoardSummary {
  assertTokenWorkspaceWideAllowed('create boards')
  if (actor.member.role === 'observer' || actor.member.role === 'viewer') throw forbidden('Read-only viewers can view boards but not create them')
  const title = cleanTitle(input.title)
  const template = input.template ?? 'standard'
  enforceGate(
    maybeGateWorkspaceWrite(ctx, actor, {
      operation: 'agent_change',
      summary: 'Create board "' + title + '"',
      payload: { kind: 'create_board', input: { ...input, title } },
      before: null,
      after: { title, template, visibility: input.visibility ?? 'workspace' },
    }),
  )
  if (template !== 'standard' && template !== 'blank') {
    const src = requireBoardAccess(ctx, actor.member, template, 'view')
    if (input.theme !== undefined && input.theme !== 'default' && !(BOARD_THEME_KEYS.includes(input.theme) || input.theme === 'coral-rose') && !isImageTheme(input.theme)) {
      customThemeCanvas(ctx, input.theme)
      if (!isCustomThemeKey(input.theme)) throw badRequest(`Theme must be one of: ${BOARD_THEME_KEYS.join(', ')}`)
    }
    const copied = copyBoard(ctx, { ...actor, bypassApprovalGates: true }, src.board.id, {
      title,
      includeCards: true,
      visibility: input.visibility ?? 'workspace',
      color: input.color ?? src.board.color,
      asTemplate: !!input.isTemplate,
      keepMembers: false,
      miroUrl: input.miroUrl,
      fromTemplate: true,
    })
    if (input.theme && input.theme !== 'default' && input.theme !== 'coral-rose' && input.theme !== copied.theme) {
      const canvas = isCustomThemeKey(input.theme) || isImageTheme(input.theme)
        ? customThemeCanvas(ctx, input.theme) ?? null
        : BOARD_THEMES[input.theme]?.canvas ?? themeFallbackCanvas(input.theme)
      if (isImageTheme(input.theme) || isAccentTheme(input.theme)) {
        // Accent themes use the default neutral canvas; drop a canvas the template's theme painted.
        // 'Match thumbnail' paints its own board background; drop a canvas the template's theme painted.
        const prev = ctx.db.get<{ background_color: string | null }>('SELECT background_color FROM boards WHERE id = ?', [copied.id])?.background_color ?? null
        const painted = !!prev && (THEME_CANVAS_COLORS.includes(prev.toLowerCase()) || isCustomThemeCanvas(ctx, copied.theme, prev))
        ctx.db.run('UPDATE boards SET theme = ?, background_color = ?, background_key = NULL WHERE id = ?', [input.theme, painted ? null : prev, copied.id])
      } else
      ctx.db.run('UPDATE boards SET theme = ?, background_color = COALESCE(?, background_color), background_key = NULL WHERE id = ?', [
        input.theme,
        canvas,
        copied.id,
      ])
      return boardSummary(ctx, actor.member, copied.id)
    }
    return copied
  }
  const board = ctx.db.tx(() => {
    const b = insertBoard(ctx, actor, {
      title,
      description: (input.description ?? '').slice(0, 5000),
      visibility: input.visibility ?? 'workspace',
      color: cleanColor(input.color),
      miroUrl: normalizeMiro(input.miroUrl),
      isTemplate: !!input.isTemplate,
    })
    const titles =
      template === 'standard' ? [...STANDARD_STAGES, ...(input.includeSidelined ? OPTIONAL_STAGES : [])] : []
    const positions = evenPositions(titles.length)
    titles.forEach((t, i) => {
      ctx.db.run(
        'INSERT INTO lists (id, board_id, title, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [newId('ls'), b.id, t, positions[i], b.created_at, b.created_at],
      )
    })
    logActivity(ctx, {
      boardId: b.id,
      memberId: actor.member.id,
      type: 'board_created',
      data: { title: b.title, template },
    })
    return b
  })
  publishBoard(ctx, actor, board.id, true)
  const theme = input.theme && input.theme !== 'default' && input.theme !== 'coral-rose' ? input.theme : null
  if (theme) {
    if (!(BOARD_THEME_KEYS.includes(theme) || theme === 'coral-rose') && !isCustomThemeKey(theme) && !isImageTheme(theme)) throw badRequest(`Theme must be one of: ${BOARD_THEME_KEYS.join(', ')}`)
    const canvas = isCustomThemeKey(theme) || isImageTheme(theme)
      ? customThemeCanvas(ctx, theme) ?? null
      : BOARD_THEMES[theme]?.canvas ?? themeFallbackCanvas(theme)
    ctx.db.run('UPDATE boards SET theme = ?, background_color = COALESCE(?, background_color) WHERE id = ?', [theme, canvas, board.id])
  }
  return buildBoardSummaries(ctx, actor.member, [getBoardRow(ctx, board.id)!])[0]
}

export interface UpdateBoardInput {
  title?: string
  description?: string
  visibility?: Visibility
  color?: string
  miroUrl?: string | null
  isTemplate?: boolean
  defaultView?: BoardDefaultView | null
  viewPreset?: BoardViewPreset | null
}

export function updateBoard(ctx: Ctx, actor: Actor, boardId: string, patch: UpdateBoardInput): BoardSummary {
  // Editing a board (title, description, visibility, Miro link, template flag) is a board admin power.
  const access = requireBoardAccess(ctx, actor.member, boardId, 'admin')
  if (access.board.archived_at) throw forbidden('Restore the board before changing its settings')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: boardId,
      cardId: null,
      access: 'admin',
      operation: 'agent_change',
      summary: 'Update board settings for "' + access.board.title + '"',
      payload: { kind: 'update_board', boardId, patch },
      before: { boardId, title: access.board.title },
      after: { boardId, title: patch.title ?? access.board.title },
    }),
  )
  const b = access.board
  const next = { ...b }
  const changes: Record<string, unknown> = {}
  if (patch.title !== undefined) {
    next.title = cleanTitle(patch.title)
    if (next.title !== b.title) changes.title = { from: b.title, to: next.title }
  }
  if (patch.description !== undefined) {
    next.description = patch.description.slice(0, 5000)
    if (next.description !== b.description) changes.description = true
  }
  if (patch.visibility !== undefined && patch.visibility !== b.visibility) {
    next.visibility = patch.visibility
    changes.visibility = { from: b.visibility, to: patch.visibility }
  }
  if (patch.color !== undefined) next.color = cleanColor(patch.color, b.color)
  if (patch.miroUrl !== undefined) {
    next.miro_url = normalizeMiro(patch.miroUrl)
    if (next.miro_url !== b.miro_url) changes.miro = next.miro_url ? 'set' : 'removed'
  }
  if (patch.isTemplate !== undefined && (patch.isTemplate ? 1 : 0) !== b.is_template) {
    next.is_template = patch.isTemplate ? 1 : 0
    changes.template = !!patch.isTemplate
  }
  if (patch.defaultView !== undefined) {
    if (patch.defaultView !== null && !isBoardDefaultView(patch.defaultView)) throw badRequest('Invalid defaultView')
    next.default_view = patch.defaultView
    if (next.default_view !== (b.default_view ?? null)) changes.defaultView = next.default_view
  }
  if (patch.viewPreset !== undefined) {
    if (patch.viewPreset !== null && !isBoardViewPreset(patch.viewPreset)) throw badRequest('Invalid viewPreset')
    next.view_preset = patch.viewPreset
    if (next.view_preset !== (b.view_preset ?? null)) changes.viewPreset = next.view_preset
  }
  const at = ctx.now().toISOString()
  ctx.db.tx(() => {
    ctx.db.run(
      `UPDATE boards SET title = ?, description = ?, visibility = ?, color = ?, miro_url = ?, is_template = ?, default_view = ?, view_preset = ?, updated_at = ?
       WHERE id = ?`,
      [next.title, next.description, next.visibility, next.color, next.miro_url, next.is_template, next.default_view ?? null, next.view_preset ?? null, at, boardId],
    )
    if (changes.visibility && next.visibility === 'private') {
      const assigned = ctx.db.all<{ card_id: string; member_id: string }>(
        'SELECT cm.card_id, cm.member_id FROM card_members cm JOIN cards c ON c.id = cm.card_id WHERE c.board_id = ?',
        [boardId],
      )
      for (const row of assigned) {
        if (!canKeepAssignment(ctx, boardId, row.member_id)) {
          ctx.db.run('DELETE FROM card_members WHERE card_id = ? AND member_id = ?', [row.card_id, row.member_id])
        }
      }
      const items = ctx.db.all<{ id: string; assignee_id: string }>(
        'SELECT ci.id, ci.assignee_id FROM check_items ci JOIN checklists cl ON cl.id = ci.checklist_id JOIN cards c ON c.id = cl.card_id WHERE c.board_id = ? AND ci.assignee_id IS NOT NULL',
        [boardId],
      )
      for (const item of items) {
        if (!canKeepAssignment(ctx, boardId, item.assignee_id)) {
          ctx.db.run('UPDATE check_items SET assignee_id = NULL WHERE id = ?', [item.id])
        }
      }
    }
    if (Object.keys(changes).length) {
      logActivity(ctx, { boardId, memberId: actor.member.id, type: 'board_updated', data: changes })
    }
  })
  publishBoard(ctx, actor, boardId, true)
  return boardSummary(ctx, actor.member, boardId)
}

export function setBoardArchived(ctx: Ctx, actor: Actor, boardId: string, archived: boolean): BoardSummary {
  const access = requireBoardAccess(ctx, actor.member, boardId, 'admin')
  if (!!access.board.archived_at === archived) return boardSummary(ctx, actor.member, boardId)
  enforceGate(maybeGateBoardArchive(ctx, actor, boardId, archived))
  const at = ctx.now().toISOString()
  ctx.db.tx(() => {
    ctx.db.run('UPDATE boards SET archived_at = ?, updated_at = ? WHERE id = ?', [archived ? at : null, at, boardId])
    logActivity(ctx, {
      boardId,
      memberId: actor.member.id,
      type: archived ? 'board_archived' : 'board_restored',
      data: { title: access.board.title },
    })
  })
  publishBoard(ctx, actor, boardId, true)
  return boardSummary(ctx, actor.member, boardId)
}

export async function deleteBoard(ctx: Ctx, actor: Actor, boardId: string): Promise<void> {
  const access = requireBoardAccess(ctx, actor.member, boardId, 'admin')
  enforceGate(maybeGateBoardDelete(ctx, actor, boardId))
  if (!access.board.archived_at) throw badRequest('Archive the board before deleting it permanently')
  const keys = ctx.db.all<{ storage_key: string | null; thumb_key: string | null }>(
    `SELECT a.storage_key, a.thumb_key FROM attachments a JOIN cards c ON c.id = a.card_id WHERE c.board_id = ?`,
    [boardId],
  )
  const backgroundKey = access.board.background_key
  const thumbnailKey = access.board.thumbnail_key ?? null
  ctx.db.tx(() => {
    ctx.db.run('DELETE FROM notifications WHERE board_id = ?', [boardId])
    ctx.db.run('DELETE FROM boards WHERE id = ?', [boardId])
  })
  await purgeOrphanFiles(ctx, [...keys.flatMap((k) => [k.storage_key, k.thumb_key]), backgroundKey])
  await purgeBoardThumbnail(ctx, thumbnailKey)
  ctx.bus.publish({ type: 'boards', boardId, clientId: actor.clientId })
}

export function setStar(ctx: Ctx, actor: Actor, boardId: string, starred: boolean): void {
  requireBoardAccess(ctx, actor.member, boardId, 'view')
  if (starred) {
    ctx.db.run('INSERT OR IGNORE INTO board_stars (board_id, member_id, created_at) VALUES (?, ?, ?)', [
      boardId,
      actor.member.id,
      ctx.now().toISOString(),
    ])
  } else {
    ctx.db.run('DELETE FROM board_stars WHERE board_id = ? AND member_id = ?', [boardId, actor.member.id])
  }
}

export function boardAdminCount(ctx: Ctx, boardId: string): number {
  return ctx.db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM board_members bm JOIN members m ON m.id = bm.member_id
     WHERE bm.board_id = ? AND bm.role = 'admin' AND m.deactivated_at IS NULL`,
    [boardId],
  )!.n
}

export function addBoardMember(ctx: Ctx, actor: Actor, boardId: string, memberId: string, role: Role = 'member') {
  // Managing who is on the board, and their roles, is a board admin power.
  const access = requireBoardAccess(ctx, actor.member, boardId, 'admin')
  const member = requireMember(ctx, memberId)
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: boardId,
      cardId: null,
      access: 'admin',
      operation: 'agent_change',
      summary: 'Add board member',
      payload: { kind: 'add_board_member', boardId, memberId, role },
      before: null,
      after: { memberId, role },
    }),
  )
  if (member.deactivated_at) throw badRequest('That member is deactivated')
  const existing = ctx.db.get<{ role: Role }>('SELECT role FROM board_members WHERE board_id = ? AND member_id = ?', [
    boardId,
    memberId,
  ])
  if (existing) {
    if (existing.role !== role) updateBoardMember(ctx, actor, boardId, memberId, role)
    return
  }
  ctx.db.tx(() => {
    ctx.db.run('INSERT INTO board_members (board_id, member_id, role, added_at) VALUES (?, ?, ?, ?)', [
      boardId,
      memberId,
      role,
      ctx.now().toISOString(),
    ])
    logActivity(ctx, {
      boardId,
      memberId: actor.member.id,
      type: 'board_member_added',
      data: { member: { id: member.id, name: member.display_name }, role, board: access.board.title },
    })
  })
  publishBoard(ctx, actor, boardId, true)
}

export function updateBoardMember(ctx: Ctx, actor: Actor, boardId: string, memberId: string, role: Role) {
  requireBoardAccess(ctx, actor.member, boardId, 'admin')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: boardId,
      cardId: null,
      access: 'admin',
      operation: 'agent_change',
      summary: 'Change board member role',
      payload: { kind: 'update_board_member', boardId, memberId, role },
      before: { memberId },
      after: { memberId, role },
    }),
  )
  const existing = ctx.db.get<{ role: Role }>('SELECT role FROM board_members WHERE board_id = ? AND member_id = ?', [
    boardId,
    memberId,
  ])
  if (!existing) throw notFound('Board member')
  if (existing.role === role) return
  if (existing.role === 'admin' && role !== 'admin' && boardAdminCount(ctx, boardId) <= 1) {
    throw badRequest('A board needs at least one board admin')
  }
  const member = requireMember(ctx, memberId)
  ctx.db.tx(() => {
    ctx.db.run('UPDATE board_members SET role = ? WHERE board_id = ? AND member_id = ?', [role, boardId, memberId])
    logActivity(ctx, {
      boardId,
      memberId: actor.member.id,
      type: 'board_member_role',
      data: { member: { id: member.id, name: member.display_name }, role, before: existing.role, after: role },
    })
  })
  publishBoard(ctx, actor, boardId, true)
}

export function removeBoardMember(ctx: Ctx, actor: Actor, boardId: string, memberId: string) {
  const self = memberId === actor.member.id
  const access = requireBoardAccess(ctx, actor.member, boardId, self ? 'view' : 'admin')
  const existing = ctx.db.get<{ role: Role }>('SELECT role FROM board_members WHERE board_id = ? AND member_id = ?', [
    boardId,
    memberId,
  ])
  if (!existing) return
  if (existing.role === 'admin' && boardAdminCount(ctx, boardId) <= 1) {
    throw badRequest('A board needs at least one board admin. Make someone else an admin first.')
  }
  const member = requireMember(ctx, memberId)
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId,
      cardId: null,
      access: self ? 'view' : 'admin',
      operation: 'agent_change',
      summary: 'Remove ' + member.display_name + ' from board "' + access.board.title + '"',
      payload: { kind: 'remove_board_member', boardId, memberId },
      before: { boardId, memberId, role: existing.role },
      after: { boardId, memberId, role: null },
    }),
  )
  ctx.db.tx(() => {
    ctx.db.run('DELETE FROM board_members WHERE board_id = ? AND member_id = ?', [boardId, memberId])
    if (access.board.visibility === 'private') {
      ctx.db.run(
        `DELETE FROM card_members WHERE member_id = ? AND card_id IN (SELECT id FROM cards WHERE board_id = ?)`,
        [memberId, boardId],
      )
    }
    logActivity(ctx, {
      boardId,
      memberId: actor.member.id,
      type: 'board_member_removed',
      data: { member: { id: member.id, name: member.display_name } },
    })
  })
  publishBoard(ctx, actor, boardId, true)
}

export interface CopyBoardOptions {
  title: string
  includeCards?: boolean
  visibility?: Visibility
  color?: string
  asTemplate?: boolean
  keepMembers?: boolean
  miroUrl?: string | null
  fromTemplate?: boolean
}

export function copyBoard(ctx: Ctx, actor: Actor, sourceId: string, opts: CopyBoardOptions): BoardSummary {
  const src = requireBoardAccess(ctx, actor.member, sourceId, 'view').board
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: sourceId,
      cardId: null,
      access: 'view',
      operation: 'agent_change',
      summary: 'Copy board "' + src.title + '"',
      payload: { kind: 'copy_board', sourceId, opts },
      before: { boardId: sourceId, title: src.title },
      after: { title: opts.title },
    }),
  )
  assertTokenWorkspaceWideAllowed('copy boards into new boards')
  const title = cleanTitle(opts.title)
  const newBoardId = ctx.db.tx(() => {
    const b = insertBoard(ctx, actor, {
      title,
      description: src.description,
      visibility: opts.visibility ?? src.visibility,
      color: cleanColor(opts.color, src.color),
      miroUrl: opts.miroUrl !== undefined ? normalizeMiro(opts.miroUrl) : opts.fromTemplate ? null : src.miro_url,
      isTemplate: !!opts.asTemplate,
    })
    ctx.db.run('UPDATE boards SET background_color = ?, background_key = ?, background_fit = ? WHERE id = ?', [
      src.background_color,
      src.background_key,
      src.background_fit === 'contain' ? 'contain' : 'cover',
      b.id,
    ])
    ctx.db.run('UPDATE boards SET theme = ? WHERE id = ?', [boardTheme(src.theme), b.id])
    if (src.thumbnail_key) ctx.db.run('UPDATE boards SET thumbnail_key = ? WHERE id = ?', [src.thumbnail_key, b.id])
    const at = b.created_at
    if (opts.keepMembers) {
      ctx.db.run(
        `INSERT OR IGNORE INTO board_members (board_id, member_id, role, added_at)
         SELECT ?, member_id, role, ? FROM board_members WHERE board_id = ?`,
        [b.id, at, src.id],
      )
    }
    const allowed = new Set(
      ctx.db.all<{ member_id: string }>('SELECT member_id FROM board_members WHERE board_id = ?', [b.id]).map((r) => r.member_id),
    )
    if (opts.keepMembers) {
      const assigned = ctx.db.all<{ member_id: string }>(
        `SELECT cm.member_id FROM card_members cm JOIN cards c ON c.id = cm.card_id WHERE c.board_id = ?
         UNION
         SELECT ci.assignee_id AS member_id FROM check_items ci
           JOIN checklists cl ON cl.id = ci.checklist_id JOIN cards c ON c.id = cl.card_id
          WHERE c.board_id = ? AND ci.assignee_id IS NOT NULL`,
        [src.id, src.id],
      )
      for (const person of assigned) {
        if (canKeepAssignment(ctx, b.id, person.member_id)) allowed.add(person.member_id)
      }
    }
    const labelMap = new Map<string, string>()
    for (const l of ctx.db.all<{ id: string; name: string; color: string }>(
      'SELECT id, name, color FROM labels WHERE board_id = ? ORDER BY created_at',
      [src.id],
    )) {
      const id = newId('lb')
      labelMap.set(l.id, id)
      ctx.db.run('INSERT INTO labels (id, board_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)', [id, b.id, l.name, l.color, at])
    }
    const listMap = new Map<string, string>()
    for (const l of ctx.db.all<ListRow>('SELECT * FROM lists WHERE board_id = ? AND archived_at IS NULL ORDER BY position', [src.id])) {
      const id = newId('ls')
      listMap.set(l.id, id)
      ctx.db.run(
        'INSERT INTO lists (id, board_id, title, position, created_at, updated_at, color, collapsed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, b.id, l.title, l.position, at, at, l.color, l.collapsed],
      )
    }
    let cardCount = 0
    const cardMap = new Map<string, string>()
    if (opts.includeCards) {
      const cards = ctx.db.all<CardRow>(
        `SELECT c.* FROM cards c JOIN lists l ON l.id = c.list_id
         WHERE c.board_id = ? AND c.archived_at IS NULL AND l.archived_at IS NULL ORDER BY l.position, c.position`,
        [src.id],
      )
      let number = 1
      for (const c of cards) {
        const newCardId = copyCardRows(ctx, actor, c, {
          boardId: b.id,
          listId: listMap.get(c.list_id)!,
          position: c.position,
          number: number++,
          title: c.title,
          at,
          labelMap,
          allowedMembers: opts.keepMembers ? allowed : null,
          keepChecklists: true,
          keepAttachments: true,
        })
        if (newCardId) {
          cardCount++
          cardMap.set(c.id, newCardId)
        }
      }
      ctx.db.run('UPDATE boards SET next_card_number = ? WHERE id = ?', [number, b.id])
      for (const link of ctx.db.all<{ from_card_id: string; to_card_id: string }>(
        `SELECT from_card_id, to_card_id FROM card_links WHERE from_card_id IN (SELECT id FROM cards WHERE board_id = ?)`,
        [src.id],
      )) {
        const from = cardMap.get(link.from_card_id)
        const to = cardMap.get(link.to_card_id)
        if (!from || !to) continue
        ctx.db.run('INSERT OR IGNORE INTO card_links (id, from_card_id, to_card_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)', [
          newId('lk'),
          from,
          to,
          actor.member.id,
          at,
        ])
      }
    }
    logActivity(ctx, {
      boardId: b.id,
      memberId: actor.member.id,
      type: 'board_copied',
      data: { from: { id: src.id, title: src.title }, cards: cardCount, template: !!opts.fromTemplate },
    })
    return b.id
  })
  publishBoard(ctx, actor, newBoardId, true)
  return boardSummary(ctx, actor.member, newBoardId)
}

export interface CopyCardRowsOptions {
  boardId: string
  listId: string
  position: number
  number: number
  title: string
  at: string
  labelMap: Map<string, string> | null
  /** Members allowed on the destination; null drops all card members. */
  allowedMembers: Set<string> | null
  keepChecklists: boolean
  keepAttachments: boolean
  keepDescription?: boolean
  keepDates?: boolean
}

/** Copies a card and its children inside the caller's transaction. Returns the new card id. */
export function copyCardRows(ctx: Ctx, actor: Actor, c: CardRow, o: CopyCardRowsOptions): string {
  const id = newId('cd')
  const keepDates = o.keepDates ?? true
  ctx.db.run(
    `INSERT INTO cards (id, board_id, list_id, number, title, description, position, due_at, due_complete, start_at,
       cover_attachment_id, cover_cleared, cover_size, cover_color, miro_url, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      o.boardId,
      o.listId,
      o.number,
      o.title,
      o.keepDescription === false ? '' : c.description,
      o.position,
      keepDates ? c.due_at : null,
      keepDates ? c.due_complete : 0,
      keepDates ? c.start_at : null,
      c.cover_cleared,
      c.cover_size === 'compact' ? 'compact' : 'banner',
      c.cover_color,
      c.miro_url,
      actor.member.id,
      o.at,
      o.at,
    ],
  )
  if (o.allowedMembers) {
    for (const m of ctx.db.all<{ member_id: string }>('SELECT member_id FROM card_members WHERE card_id = ?', [c.id])) {
      if (o.allowedMembers.has(m.member_id) && canKeepAssignment(ctx, o.boardId, m.member_id)) {
        ctx.db.run('INSERT OR IGNORE INTO card_members (card_id, member_id, added_at) VALUES (?, ?, ?)', [id, m.member_id, o.at])
      }
    }
  }
  if (o.labelMap) {
    for (const l of ctx.db.all<{ label_id: string }>('SELECT label_id FROM card_labels WHERE card_id = ?', [c.id])) {
      const mapped = o.labelMap.get(l.label_id)
      if (mapped) ctx.db.run('INSERT OR IGNORE INTO card_labels (card_id, label_id) VALUES (?, ?)', [id, mapped])
    }
  }
  if (o.keepChecklists) {
    for (const cl of ctx.db.all<ChecklistRow>('SELECT * FROM checklists WHERE card_id = ? ORDER BY position', [c.id])) {
      const clId = newId('cl')
      ctx.db.run('INSERT INTO checklists (id, card_id, title, position, created_at) VALUES (?, ?, ?, ?, ?)', [
        clId,
        id,
        cl.title,
        cl.position,
        o.at,
      ])
      for (const it of ctx.db.all<CheckItemRow>('SELECT * FROM check_items WHERE checklist_id = ? ORDER BY position', [cl.id])) {
        const assignee = it.assignee_id && o.allowedMembers?.has(it.assignee_id) && canKeepAssignment(ctx, o.boardId, it.assignee_id) ? it.assignee_id : null
        ctx.db.run(
          `INSERT INTO check_items (id, checklist_id, text, checked, position, checked_at, checked_by, assignee_id, start_at, due_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [newId('ci'), clId, it.text, it.checked, it.position, it.checked_at, it.checked_by, assignee, it.start_at ?? null, it.due_at, o.at],
        )
      }
    }
  }
  if (o.keepAttachments) {
    let cover: string | null = null
    for (const a of ctx.db.all<AttachmentRow>(
      'SELECT * FROM attachments WHERE card_id = ? AND deleted_at IS NULL ORDER BY created_at',
      [c.id],
    )) {
      const aId = newId('at')
      ctx.db.run(
        `INSERT INTO attachments (id, card_id, kind, name, url, storage_key, thumb_key, mime_type, size, width, height, external,
           created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [aId, id, a.kind, a.name, a.url, a.storage_key, a.thumb_key, a.mime_type, a.size, a.width, a.height, a.external, a.created_by, a.created_at],
      )
      if (a.id === c.cover_attachment_id) cover = aId
    }
    if (cover) ctx.db.run('UPDATE cards SET cover_attachment_id = ? WHERE id = ?', [cover, id])
  }
  return id
}

export function archivedItems(ctx: Ctx, member: MemberRow, boardId: string) {
  requireBoardAccess(ctx, member, boardId, 'view')
  const cards = ctx.db.all<CardRow & { list_title: string }>(
    `SELECT c.*, l.title AS list_title FROM cards c JOIN lists l ON l.id = c.list_id
     WHERE c.board_id = ? AND c.archived_at IS NOT NULL ORDER BY c.archived_at DESC LIMIT 500`,
    [boardId],
  )
  const summaries = buildCardSummaries(ctx, cards)
  const lists = ctx.db.all<ListRow & { n: number }>(
    `SELECT l.*, (SELECT COUNT(*) FROM cards c WHERE c.list_id = l.id AND c.archived_at IS NULL) AS n
     FROM lists l WHERE l.board_id = ? AND l.archived_at IS NOT NULL ORDER BY l.archived_at DESC`,
    [boardId],
  )
  return {
    cards: summaries.map((s, i) => ({ card: s as CardSummary, listTitle: cards[i].list_title })),
    lists: lists.map((l) => ({ list: listDto(l) as List, cardCount: l.n })),
  }
}

export function createLabel(ctx: Ctx, actor: Actor, boardId: string, input: { name?: string; color: string }) {
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: boardId,
      cardId: null,
      operation: 'agent_change',
      summary: 'Create label',
      payload: { kind: 'create_label', boardId, input },
      before: null,
      after: { name: input.name ?? '', color: input.color },
    }),
  )
  if (!LABEL_COLOR_KEYS.includes(input.color)) throw badRequest('Unknown label color')
  const id = newId('lb')
  ctx.db.run('INSERT INTO labels (id, board_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)', [
    id,
    boardId,
    (input.name ?? '').trim().slice(0, 60),
    input.color,
    ctx.now().toISOString(),
  ])
  publishBoard(ctx, actor, boardId)
  return { id, boardId, name: (input.name ?? '').trim().slice(0, 60), color: input.color }
}

export function updateLabel(ctx: Ctx, actor: Actor, labelId: string, input: { name?: string; color?: string }) {
  const label = ctx.db.get<{ id: string; board_id: string; name: string; color: string }>('SELECT * FROM labels WHERE id = ?', [labelId])
  if (!label) throw notFound('Label')
  requireBoardAccess(ctx, actor.member, label.board_id, 'edit')
  const name = input.name !== undefined ? input.name.trim().slice(0, 60) : label.name
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: label.board_id,
      cardId: null,
      operation: 'agent_change',
      summary: 'Update label',
      payload: { kind: 'update_label', labelId, input },
      before: { labelId, name: label.name, color: label.color },
      after: { labelId, name: input.name ?? label.name, color: input.color ?? label.color },
    }),
  )
  const color = input.color !== undefined && LABEL_COLOR_KEYS.includes(input.color) ? input.color : label.color
  ctx.db.run('UPDATE labels SET name = ?, color = ? WHERE id = ?', [name, color, labelId])
  publishBoard(ctx, actor, label.board_id)
  return { id: labelId, boardId: label.board_id, name, color }
}

export function deleteLabel(ctx: Ctx, actor: Actor, labelId: string) {
  const label = ctx.db.get<{ board_id: string }>('SELECT board_id FROM labels WHERE id = ?', [labelId])
  if (!label) throw notFound('Label')
  requireBoardAccess(ctx, actor.member, label.board_id, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: label.board_id,
      cardId: null,
      operation: 'agent_change',
      summary: 'Delete label',
      payload: { kind: 'delete_label', labelId },
      before: { labelId },
      after: { labelId, deleted: true },
    }),
  )
  ctx.db.run('DELETE FROM labels WHERE id = ?', [labelId])
  publishBoard(ctx, actor, label.board_id)
}

function requireHex(raw: string | null, label: string): string | null {
  if (raw == null || raw === '') return null
  const hex = parseHex(raw)
  if (!hex) throw badRequest(`${label} must be a color like #fcbd56`)
  return hex
}

export async function setBoardBackground(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  input: {
    color?: string | null
    fit?: string
    clear?: boolean
    image?: Uint8Array | null
  },
): Promise<BoardSummary> {
  // Changing the board background is a board admin power.
  const access = requireBoardAccess(ctx, actor.member, boardId, 'admin')
  if (access.board.archived_at) throw forbidden('Restore the board before changing its background')
  const board = access.board
  let color = board.background_color
  let key = board.background_key
  let fit = board.background_fit === 'contain' ? 'contain' : 'cover'
  const removed: Array<string | null> = []
  if (input.clear) {
    color = null
    if (key) removed.push(key)
    key = null
  }
  if (input.fit !== undefined) {
    if (input.fit !== 'cover' && input.fit !== 'contain') throw badRequest('Background fit must be cover or contain')
    fit = input.fit
  }
  if (input.color !== undefined) {
    color = requireHex(input.color, 'Background color')
    if (color && key) {
      removed.push(key)
      key = null
    }
  }
  if (input.image) {
    const jpeg = await toJpeg(input.image, 1920, 78)
    if (!jpeg) throw badRequest('Use a PNG, JPEG, GIF, or WebP image')
    const next = await ctx.storage.save(jpeg.bytes, 'jpg', ctx.now())
    if (key) removed.push(key)
    key = next
    color = null
  }
  const at = ctx.now().toISOString()
  ctx.db.tx(() => {
    ctx.db.run(
      'UPDATE boards SET background_color = ?, background_key = ?, background_fit = ?, updated_at = ? WHERE id = ?',
      [color, key, fit, at, boardId],
    )
    logActivity(ctx, {
      boardId,
      memberId: actor.member.id,
      type: 'board_background',
      data: { color, image: !!key, fit, cleared: !!input.clear },
    })
  })
  await purgeOrphanFiles(ctx, removed)
  publishBoard(ctx, actor, boardId, true)
  return boardSummary(ctx, actor.member, boardId)
}

/**
 * Board theme (migration 6). A board admin power, like the background.
 * Picking an instance theme from a theme pack paints that theme's canvas unless the same request sets a background.
 * Picking a curated theme (vibrant, earthy, relaxed, dark) paints that theme's canvas the same way.
 * Going back to Default clears a canvas that belongs to a theme (an instance or curated theme), so the default look returns.
 */
export async function setBoardTheme(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  theme: string,
  opts: { backgroundInRequest?: boolean } = {},
): Promise<BoardSummary> {
  const access = requireBoardAccess(ctx, actor.member, boardId, 'admin')
  if (access.board.archived_at) throw forbidden('Restore the board before changing its theme')
  const custom = isCustomThemeKey(theme)
  const fromThumbnail = isImageTheme(theme)
  if (!(BOARD_THEME_KEYS.includes(theme) || theme === 'coral-rose') && !custom && !fromThumbnail) throw badRequest(`Theme must be one of: ${BOARD_THEME_KEYS.join(', ')}`)
  const customCanvas = custom ? customThemeCanvas(ctx, theme) ?? null : null
  const board = access.board
  const before = boardTheme(board.theme)
  let color = board.background_color
  let key = board.background_key
  const removed: Array<string | null> = []
  const curatedCanvas = theme !== 'default' && !custom && !fromThumbnail ? BOARD_THEMES[theme]?.canvas ?? null : null
  if (!opts.backgroundInRequest) {
    if (curatedCanvas || customCanvas) {
      color = customCanvas ?? curatedCanvas
      if (key) removed.push(key)
      key = null
    } else if (
      (theme === 'default' || isAccentTheme(theme) || fromThumbnail) &&
      color &&
      (THEME_CANVAS_COLORS.includes(color.toLowerCase()) || isCustomThemeCanvas(ctx, board.theme, color))
    ) {
      color = null
    }
  }
  const at = ctx.now().toISOString()
  ctx.db.tx(() => {
    ctx.db.run('UPDATE boards SET theme = ?, background_color = ?, background_key = ?, updated_at = ? WHERE id = ?', [
      theme,
      color,
      key,
      at,
      boardId,
    ])
    if (before !== theme) {
      logActivity(ctx, { boardId, memberId: actor.member.id, type: 'board_theme', data: { from: before, to: theme } })
    }
  })
  await purgeOrphanFiles(ctx, removed)
  publishBoard(ctx, actor, boardId, true)
  return boardSummary(ctx, actor.member, boardId)
}

export function openBoardBackground(ctx: Ctx, member: MemberRow, boardId: string): { absolutePath: string } {
  const access = requireBoardAccess(ctx, member, boardId, 'view')
  const key = access.board.background_key
  if (!key || !ctx.storage.exists(key)) throw notFound('Background')
  return { absolutePath: ctx.storage.resolve(key) }
}
