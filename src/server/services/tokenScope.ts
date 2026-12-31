import { AsyncLocalStorage } from 'node:async_hooks'
import type { Ctx } from '../context'
import { badRequest, forbidden } from '../util/errors'

/**
 * Board / workspace scoping carried by an agent API token or OAuth 2.1 access token.
 * allowedBoardIds === null means the token may use every board its member can access.
 * workspaceScope === 'boards' marks a board-limited token: it cannot perform workspace-wide
 * mutations (creating boards, imports, admin changes, workspace settings).
 */
export interface TokenBoardScope {
  allowedBoardIds: string[] | null
  workspaceScope: 'workspace' | 'boards'
}

export const UNRESTRICTED_TOKEN_SCOPE: TokenBoardScope = { allowedBoardIds: null, workspaceScope: 'workspace' }

const storage = new AsyncLocalStorage<TokenBoardScope>()

export function runWithTokenScope<T>(scope: TokenBoardScope | null | undefined, fn: () => T): T {
  if (!scope || (scope.allowedBoardIds === null && scope.workspaceScope === 'workspace')) return fn()
  return storage.run(scope, fn)
}

export function currentTokenScope(): TokenBoardScope | null {
  return storage.getStore() ?? null
}

export function tokenScopeIsBoardLimited(scope: TokenBoardScope | null = currentTokenScope()): boolean {
  return !!scope && (scope.allowedBoardIds !== null || scope.workspaceScope === 'boards')
}

export function tokenAllowsBoard(boardId: string): boolean {
  const scope = currentTokenScope()
  if (!scope || scope.allowedBoardIds === null) return true
  return scope.allowedBoardIds.includes(boardId)
}

/** Throws 403 when the current request's token is limited to other boards. */
export function assertTokenBoardAllowed(boardId: string): void {
  if (!tokenAllowsBoard(boardId)) {
    throw forbidden('This API token is limited to specific boards and cannot access this board.')
  }
}

/** Throws 403 when the current request's token is board-limited and the action is workspace-wide. */
export function assertTokenWorkspaceWideAllowed(what = 'perform workspace-wide changes'): void {
  if (tokenScopeIsBoardLimited()) {
    throw forbidden('This API token is limited to specific boards and cannot ' + what + '.')
  }
}

/** Allowed board ids for SQL filtering, or null when unrestricted. */
export function tokenAllowedBoardIds(): string[] | null {
  const scope = currentTokenScope()
  return scope?.allowedBoardIds ?? null
}

export function parseAllowedBoardIds(raw: string | null | undefined): string[] | null {
  if (raw === null || raw === undefined || raw === '') return null
  try {
    const v = JSON.parse(raw)
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string')
  } catch {
    /* ignore */
  }
  return null
}

export function normalizeWorkspaceScope(raw: string | null | undefined): 'workspace' | 'boards' {
  return raw === 'boards' ? 'boards' : 'workspace'
}

export interface ParsedScopeInput {
  readWrite: string[]
  boardIds: string[]
  sawBoardScope: boolean
  workspaceScope: 'workspace' | 'boards' | null
  extra: string[]
}

/**
 * Splits a scope list into read/write scopes and board-scope strings:
 *   board:<id>     limit the token to that board (repeatable)
 *   boards:read    board-level read access (implies read)
 *   boards:write   board-level write access (implies read + write)
 *   workspace      workspace-wide token (default)
 */
export function splitScopeStrings(values: string[]): ParsedScopeInput {
  const out: ParsedScopeInput = { readWrite: [], boardIds: [], sawBoardScope: false, workspaceScope: null, extra: [] }
  for (const raw of values) {
    const s = raw.trim()
    if (!s) continue
    if (s.startsWith('board:')) {
      const id = s.slice('board:'.length).trim()
      if (!id) throw badRequest('board: scope must name a board id')
      // Ignore the legacy documentation placeholder previously advertised in OAuth scopes_supported.
      if (id === '<boardId>') continue
      out.sawBoardScope = true
      if (!out.boardIds.includes(id)) out.boardIds.push(id)
    } else if (s === 'boards:read') {
      if (!out.readWrite.includes('read')) out.readWrite.push('read')
    } else if (s === 'boards:write') {
      if (!out.readWrite.includes('read')) out.readWrite.push('read')
      if (!out.readWrite.includes('write')) out.readWrite.push('write')
    } else if (s === 'workspace' || s === 'workspace:all') {
      out.workspaceScope = 'workspace'
    } else if (s === 'read' || s === 'write' || s === 'offline_access') {
      out.readWrite.push(s)
    } else {
      out.extra.push(s)
    }
  }
  return out
}

export function scopeListFrom(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'string') return raw.split(/[\s,]+/).filter(Boolean)
  if (Array.isArray(raw)) {
    if (raw.some((v) => typeof v !== 'string')) throw badRequest('scopes must be a list of strings')
    return raw as string[]
  }
  throw badRequest('scopes must be a list of strings')
}

/**
 * Resolves the board scope requested when minting a token.
 * Accepts allowedBoardIds (array or null), boardIds alias, workspaceScope ('workspace' | 'boards'),
 * and scope strings such as board:<id>.
 */
export function resolveRequestedBoardScope(
  ctx: Ctx,
  input: { allowedBoardIds?: unknown; boardIds?: unknown; workspaceScope?: unknown; scopeStrings?: string[] },
): TokenBoardScope {
  let ids: string[] | null = null
  const rawIds = input.allowedBoardIds !== undefined ? input.allowedBoardIds : input.boardIds
  if (rawIds !== undefined && rawIds !== null) {
    if (!Array.isArray(rawIds) || rawIds.some((v) => typeof v !== 'string' || !v.trim())) {
      throw badRequest('allowedBoardIds must be a list of board ids, or null for all boards')
    }
    ids = []
    for (const v of rawIds as string[]) if (!ids.includes(v.trim())) ids.push(v.trim())
  }
  const fromScopes = input.scopeStrings ? splitScopeStrings(input.scopeStrings) : null
  if (fromScopes && fromScopes.sawBoardScope) {
    if (ids === null) ids = [...fromScopes.boardIds]
    else for (const id of fromScopes.boardIds) if (!ids.includes(id)) ids.push(id)
  }
  let workspaceScope: 'workspace' | 'boards' = 'workspace'
  if (input.workspaceScope !== undefined && input.workspaceScope !== null && input.workspaceScope !== '') {
    if (input.workspaceScope !== 'workspace' && input.workspaceScope !== 'boards') {
      throw badRequest("workspaceScope must be 'workspace' or 'boards'")
    }
    workspaceScope = input.workspaceScope
  } else if (fromScopes?.workspaceScope) {
    workspaceScope = fromScopes.workspaceScope
  }
  if (ids !== null) {
    if (ids.length === 0) throw badRequest('allowedBoardIds must name at least one board, or be null for all boards')
    if (ids.length > 100) throw badRequest('A token can be limited to at most 100 boards')
    for (const id of ids) {
      const row = ctx.db.get<{ id: string }>('SELECT id FROM boards WHERE id = ? AND workspace_id = ?', [id, ctx.workspaceId])
      if (!row) throw badRequest('Unknown board id in allowedBoardIds: ' + id)
    }
    workspaceScope = 'boards'
  }
  if (workspaceScope === 'boards' && ids === null) {
    throw badRequest("workspaceScope 'boards' requires allowedBoardIds")
  }
  return { allowedBoardIds: ids, workspaceScope }
}

export function boardScopeColumns(scope: TokenBoardScope): { allowed: string | null; workspace: string } {
  return { allowed: scope.allowedBoardIds ? JSON.stringify(scope.allowedBoardIds) : null, workspace: scope.workspaceScope }
}

export function boardScopeFromRow(row: { allowed_board_ids?: string | null; workspace_scope?: string | null }): TokenBoardScope {
  const allowedBoardIds = parseAllowedBoardIds(row.allowed_board_ids)
  return { allowedBoardIds, workspaceScope: allowedBoardIds ? 'boards' : normalizeWorkspaceScope(row.workspace_scope) }
}

/** Scope strings describing a board scope, for token listings and OAuth scope responses. */
export function boardScopeStrings(scope: TokenBoardScope): string[] {
  return scope.allowedBoardIds ? scope.allowedBoardIds.map((id) => 'board:' + id) : []
}
