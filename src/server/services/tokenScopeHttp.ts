import type { Ctx } from '../context'
import { HttpError } from '../util/errors'
import { currentTokenScope, tokenAllowsBoard, tokenScopeIsBoardLimited } from './tokenScope'

/**
 * REST enforcement for board-limited tokens. Resolves the board(s) a request touches from its
 * path parameters and rejects with 403 when any of them is outside the token's allowed boards.
 * Service-level checks (requireBoardAccess / accessFor) remain the backstop for MCP and nested ids.
 */

type Resolver = (ctx: Ctx, id: string) => string[]

function one(sql: string): Resolver {
  return (ctx, id) => {
    const row = ctx.db.get<{ board_id: string }>(sql, [id])
    return row?.board_id ? [row.board_id] : []
  }
}

const RESOLVERS: Record<string, Resolver> = {
  boards: (_ctx, id) => [id],
  cards: one('SELECT board_id FROM cards WHERE id = ?'),
  lists: one('SELECT board_id FROM lists WHERE id = ?'),
  labels: one('SELECT board_id FROM labels WHERE id = ?'),
  comments: one('SELECT c.board_id AS board_id FROM comments m JOIN cards c ON c.id = m.card_id WHERE m.id = ?'),
  checklists: one('SELECT c.board_id AS board_id FROM checklists k JOIN cards c ON c.id = k.card_id WHERE k.id = ?'),
  'check-items': one(
    'SELECT c.board_id AS board_id FROM check_items i JOIN checklists k ON k.id = i.checklist_id JOIN cards c ON c.id = k.card_id WHERE i.id = ?',
  ),
  attachments: one('SELECT c.board_id AS board_id FROM attachments a JOIN cards c ON c.id = a.card_id WHERE a.id = ?'),
  relations: one('SELECT c.board_id AS board_id FROM card_links l JOIN cards c ON c.id = l.from_card_id WHERE l.id = ?'),
  'jira-links': one('SELECT c.board_id AS board_id FROM jira_links j JOIN cards c ON c.id = j.card_id WHERE j.id = ?'),
  rules: one('SELECT board_id FROM board_rules WHERE id = ?'),
  baselines: one('SELECT board_id FROM board_baselines WHERE id = ?'),
  'saved-views': one('SELECT board_id FROM saved_views WHERE id = ?'),
  'custom-fields': one('SELECT board_id FROM custom_field_defs WHERE id = ?'),
  proposals: one('SELECT board_id FROM agent_proposals WHERE id = ?'),
  dependencies: one('SELECT board_id FROM card_dependencies WHERE id = ?'),
}

/** Workspace-wide mutations a board-limited token may never perform. */
const WORKSPACE_WIDE_PREFIXES = [
  '/api/admin',
  '/api/members',
  '/api/import',
  '/api/jira',
  '/api/themes',
  '/api/invites',
  '/api/workspaces',
  '/api/feedback',
]

export function boardIdsForPath(ctx: Ctx, rel: string): string[] {
  const parts = rel.split('?')[0].split('/').filter(Boolean)
  // parts[0] === 'api' (or 'embed', 'api' ...)
  const out: string[] = []
  for (let i = 0; i < parts.length - 1; i++) {
    const resolver = RESOLVERS[parts[i]]
    if (!resolver) continue
    const id = decodeURIComponent(parts[i + 1])
    if (parts[i] === 'boards' && (id === 'archived' || id === 'templates')) continue
    try {
      out.push(...resolver(ctx, id))
    } catch {
      /* unknown table shape: service-level checks still apply */
    }
  }
  return out
}

export function enforceRestTokenScope(ctx: Ctx, rel: string, method: string): void {
  const scope = currentTokenScope()
  if (!scope) return
  const write = !(method === 'GET' || method === 'HEAD' || method === 'OPTIONS')
  if (write && tokenScopeIsBoardLimited(scope)) {
    if (rel === '/api/boards' || WORKSPACE_WIDE_PREFIXES.some((p) => rel === p || rel.startsWith(p + '/'))) {
      throw new HttpError(403, 'forbidden', 'This API token is limited to specific boards and cannot perform workspace-wide changes.')
    }
  }
  for (const boardId of boardIdsForPath(ctx, rel)) {
    if (!tokenAllowsBoard(boardId)) {
      throw new HttpError(403, 'forbidden', 'This API token is limited to specific boards and cannot access this board.')
    }
  }
}
