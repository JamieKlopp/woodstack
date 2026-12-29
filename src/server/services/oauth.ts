import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Ctx } from '../context'
import { nowIso } from '../context'
import { newId, sha256 } from '../util/ids'
import { HttpError, badRequest, notFound } from '../util/errors'
import { audit, requireWorkspaceAdmin } from './admin'
import { parseScopes, type ApiScope, type ResolvedApiToken } from './apiTokens'
import {
  boardScopeColumns,
  boardScopeFromRow,
  boardScopeStrings,
  resolveRequestedBoardScope,
  UNRESTRICTED_TOKEN_SCOPE,
  type TokenBoardScope,
} from './tokenScope'
import { getMember } from './members'
import type { Actor, MemberRow } from './rows'

export const OAUTH_TOKEN_PREFIX = 'wo_live_'
export const OAUTH_REFRESH_PREFIX = 'wr_live_'
export const OAUTH_SUPPORTED_SCOPES: ApiScope[] = ['read', 'write']
const AUTH_CODE_TTL_MS = 5 * 60_000
const ACCESS_TOKEN_TTL_SEC = 86_400 // 24 hours
const REFRESH_TOKEN_TTL_SEC = 30 * 86_400 // 30 days
const DCR_WINDOW_MS = 15 * 60_000
const DCR_MAX_PER_IP = 10

const dcrAttempts = new Map<string, { n: number; reset: number }>()

export function resetOAuthRateLimits(): void {
  dcrAttempts.clear()
}

export function assertDcrRateLimit(ip: string, nowMs: number, limit = DCR_MAX_PER_IP): { retryAfterSec?: number } {
  const key = ip || 'unknown'
  const row = dcrAttempts.get(key)
  if (!row || row.reset <= nowMs) {
    dcrAttempts.set(key, { n: 1, reset: nowMs + DCR_WINDOW_MS })
    return {}
  }
  if (row.n >= limit) {
    const retryAfterSec = Math.max(1, Math.ceil((row.reset - nowMs) / 1000))
    throw new HttpError(
      429,
      'rate_limited',
      `Too many OAuth client registrations from this IP. Try again in ${retryAfterSec} seconds.`,
    )
  }
  row.n += 1
  return {}
}

interface OAuthClientRow {
  id: string
  workspace_id: string
  client_id: string
  name: string
  redirect_uris_json: string
  scopes_json: string
  member_id: string | null
  created_by: string | null
  created_at: string
  revoked_at: string | null
  registration_source?: string | null
  token_endpoint_auth_method?: string | null
  grant_types_json?: string | null
  client_uri?: string | null
}

interface OAuthAuthCodeRow {
  code_hash: string
  workspace_id: string
  client_id: string
  member_id: string
  redirect_uri: string
  scopes_json: string
  code_challenge: string
  code_challenge_method: string
  resource?: string | null
  expires_at: string
  used_at: string | null
  created_at: string
  allowed_board_ids?: string | null
  workspace_scope?: string | null
}

interface OAuthTokenRow {
  id: string
  workspace_id: string
  token_hash: string
  client_id: string
  member_id: string
  scopes_json: string
  resource?: string | null
  expires_at: string
  created_at: string
  revoked_at: string | null
  allowed_board_ids?: string | null
  workspace_scope?: string | null
}

interface OAuthRefreshTokenRow {
  id: string
  workspace_id: string
  family_id: string
  token_hash: string
  client_id: string
  member_id: string
  scopes_json: string
  resource: string | null
  expires_at: string
  used_at: string | null
  replaced_by_id: string | null
  revoked_at: string | null
  created_at: string
  allowed_board_ids?: string | null
  workspace_scope?: string | null
}

export interface OAuthClientInfo {
  id: string
  client_id: string
  client_name: string
  name: string
  redirect_uris: string[]
  grant_types: string[]
  response_types: string[]
  token_endpoint_auth_method: string
  scope: string
  scopes: ApiScope[]
  client_uri?: string | null
  client_id_issued_at: number
  registration_source: 'admin' | 'dcr'
  member_id: string | null
  created_at: string
  revoked_at?: string | null
  active_tokens?: number
}

export interface ResolvedOAuthToken extends ResolvedApiToken {
  clientId: string
  resource: string | null
}

export function isOAuthToken(value: string | undefined | null): boolean {
  return !!value && /^wo_[A-Za-z0-9_-]{16,200}$/.test(value)
}

export function isOAuthRefreshToken(value: string | undefined | null): boolean {
  return !!value && /^wr_[A-Za-z0-9_-]{16,200}$/.test(value)
}

export function normalizeResourceUri(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 500) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.hash) return null
  const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname
  return `${url.protocol}//${url.host}${pathname}${url.search}`
}

export function validateResourceTarget(raw: string | undefined | null, canonicalResource: string): string {
  const canonical = normalizeResourceUri(canonicalResource)
  if (!canonical) throw badRequest('Invalid canonical MCP resource URI')
  if (!raw || !raw.trim()) return canonical
  const normalized = normalizeResourceUri(raw)
  if (!normalized) {
    throw new HttpError(400, 'invalid_target', 'resource must be a valid absolute URI without a fragment (RFC 8707)')
  }
  if (normalized !== canonical) {
    throw new HttpError(
      400,
      'invalid_target',
      `Requested resource "${normalized}" does not match this MCP server ("${canonical}")`,
    )
  }
  return normalized
}

export function validateRedirectUri(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 500) throw badRequest('Invalid redirect_uri')
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw badRequest('redirect_uri must be a valid absolute URL')
  }
  if (url.hash) throw badRequest('redirect_uri must not include a fragment')
  if (url.protocol === 'https:') return url.toString()
  if (url.protocol === 'http:') {
    const host = url.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return url.toString()
  }
  throw badRequest('redirect_uri must use https:// (or http://localhost / http://127.0.0.1 for local development)')
}

function validateOptionalClientUri(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') throw badRequest('client_uri must be a URL string')
  const trimmed = raw.trim()
  if (trimmed.length > 500) throw badRequest('client_uri is too long')
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw badRequest('client_uri must be a valid absolute URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw badRequest('client_uri must use https:// or http://')
  return url.toString()
}

function normalizeOAuthScopes(raw: unknown): ApiScope[] {
  if (raw === undefined || raw === null || raw === '') return ['read']
  const list =
    typeof raw === 'string'
      ? raw.split(/[\s,]+/).filter(Boolean)
      : Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === 'string')
        : null
  if (!list || list.length === 0) throw badRequest('At least one valid scope (read, write) is required')
  const out: ApiScope[] = []
  for (const s of list) {
    if (s === 'read' || s === 'write') {
      if (!out.includes(s)) out.push(s)
    } else if (s === 'offline_access') {
      // Accepted for OAuth 2.1 / OIDC client compatibility; refresh tokens are always rotated.
      continue
    } else if (isBoardScopeString(s)) {
      // Board scopes (board:<id>, boards:read, boards:write, workspace) are handled by boardScopeFromScopeString.
      if (s === 'boards:read' && !out.includes('read')) out.push('read')
      if (s === 'boards:write') {
        if (!out.includes('read')) out.push('read')
        if (!out.includes('write')) out.push('write')
      }
      continue
    } else {
      throw badRequest(`Unsupported OAuth scope: ${s}`)
    }
  }
  if (!out.includes('read')) out.unshift('read')
  return out
}

export function isBoardScopeString(s: string): boolean {
  return s.startsWith('board:') || s === 'boards:read' || s === 'boards:write' || s === 'workspace' || s === 'workspace:all'
}

function scopeStringsOf(raw: unknown): string[] {
  if (typeof raw === 'string') return raw.split(/[\s,]+/).filter(Boolean)
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string')
  return []
}

/** Board scope requested through OAuth scope strings (board:<id> ...) and/or explicit allowedBoardIds. */
export function requestedBoardScope(
  ctx: Ctx,
  scope: unknown,
  explicit?: { allowedBoardIds?: unknown; workspaceScope?: unknown },
): TokenBoardScope {
  return resolveRequestedBoardScope(ctx, {
    allowedBoardIds: explicit?.allowedBoardIds,
    workspaceScope: explicit?.workspaceScope,
    scopeStrings: scopeStringsOf(scope),
  })
}

function normalizeGrantTypes(raw: unknown): string[] {
  if (raw === undefined || raw === null) return ['authorization_code', 'refresh_token']
  if (!Array.isArray(raw) || raw.length === 0) throw badRequest('grant_types must be a non-empty array')
  const allowed = new Set(['authorization_code', 'refresh_token'])
  const out: string[] = []
  for (const g of raw) {
    if (typeof g !== 'string' || !allowed.has(g)) throw badRequest(`Unsupported grant_type: ${String(g)}`)
    if (!out.includes(g)) out.push(g)
  }
  if (!out.includes('authorization_code')) throw badRequest('grant_types must include authorization_code')
  return out
}

function normalizeResponseTypes(raw: unknown): string[] {
  if (raw === undefined || raw === null) return ['code']
  if (!Array.isArray(raw) || raw.length === 0) throw badRequest('response_types must be a non-empty array')
  for (const r of raw) {
    if (r !== 'code') throw badRequest(`Unsupported response_type: ${String(r)}`)
  }
  return ['code']
}

function parseRedirectUris(json: string): string[] {
  try {
    const parsed = JSON.parse(json)
    return Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === 'string') : []
  } catch {
    return []
  }
}

function parseGrantTypes(json: string | null | undefined): string[] {
  if (!json) return ['authorization_code', 'refresh_token']
  try {
    const parsed = JSON.parse(json)
    return Array.isArray(parsed) && parsed.length > 0 ? parsed.filter((g): g is string => typeof g === 'string') : ['authorization_code', 'refresh_token']
  } catch {
    return ['authorization_code', 'refresh_token']
  }
}

export function registerOAuthClient(
  ctx: Ctx,
  actor: Actor | null,
  input: {
    client_name?: unknown
    name?: unknown
    redirect_uris?: unknown
    redirectUris?: unknown
    grant_types?: unknown
    response_types?: unknown
    token_endpoint_auth_method?: unknown
    client_uri?: unknown
    scopes?: unknown
    scope?: unknown
    memberId?: unknown
    member_id?: unknown
  },
): OAuthClientInfo {
  const isAdminReg = actor !== null
  if (actor) requireWorkspaceAdmin(actor)

  const rawName = typeof input.client_name === 'string' ? input.client_name : typeof input.name === 'string' ? input.name : ''
  const name = rawName.trim().slice(0, 100) || 'MCP OAuth Client'

  const rawUris = input.redirect_uris ?? input.redirectUris
  if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 10) {
    throw badRequest('redirect_uris must be a non-empty array of 1 to 10 valid URLs')
  }
  const redirectUris = Array.from(
    new Set(
      rawUris.map((u) => {
        if (typeof u !== 'string') throw badRequest('Each redirect_uri must be a string')
        return validateRedirectUri(u)
      }),
    ),
  )

  const grantTypes = normalizeGrantTypes(input.grant_types)
  const responseTypes = normalizeResponseTypes(input.response_types)
  const authMethod = typeof input.token_endpoint_auth_method === 'string' ? input.token_endpoint_auth_method.trim() : 'none'
  if (authMethod !== 'none') {
    throw badRequest('Only public PKCE clients (token_endpoint_auth_method: "none") are supported')
  }
  const clientUri = validateOptionalClientUri(input.client_uri)
  const scopes = normalizeOAuthScopes(input.scopes ?? input.scope ?? ['read', 'write'])

  const rawMemberId = typeof input.memberId === 'string' ? input.memberId : typeof input.member_id === 'string' ? input.member_id : null
  let memberId: string | null = null
  if (rawMemberId && rawMemberId.trim()) {
    if (!isAdminReg) {
      throw badRequest('Public dynamic client registration cannot bind a client to a specific member_id')
    }
    const m = getMember(ctx, rawMemberId.trim())
    if (!m || m.deactivated_at || m.status === 'suspended') throw badRequest('Bound member_id must be an active workspace member')
    memberId = m.id
  }

  const id = newId('oc')
  const clientId = 'ws_client_' + randomBytes(16).toString('base64url')
  const nowDate = ctx.now()
  const now = nowDate.toISOString()
  const regSource: 'admin' | 'dcr' = isAdminReg ? 'admin' : 'dcr'

  ctx.db.run(
    `INSERT INTO oauth_clients
      (id, workspace_id, client_id, name, redirect_uris_json, scopes_json, member_id, created_by, created_at,
       registration_source, token_endpoint_auth_method, grant_types_json, client_uri)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      ctx.workspaceId,
      clientId,
      name,
      JSON.stringify(redirectUris),
      JSON.stringify(scopes),
      memberId,
      actor?.member.id ?? null,
      now,
      regSource,
      authMethod,
      JSON.stringify(grantTypes),
      clientUri,
    ],
  )

  if (actor) {
    audit(ctx, actor, 'oauth.client.register', { id: clientId, name }, `Registered OAuth 2.1 client "${name}"`, {
      scopes,
      memberId,
      registrationSource: regSource,
      redirectUriCount: redirectUris.length,
    })
  }

  return {
    id,
    client_id: clientId,
    client_name: name,
    name,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    response_types: responseTypes,
    token_endpoint_auth_method: authMethod,
    scope: scopes.join(' '),
    scopes,
    client_uri: clientUri,
    client_id_issued_at: Math.floor(nowDate.getTime() / 1000),
    registration_source: regSource,
    member_id: memberId,
    created_at: now,
  }
}

export function listOAuthClients(ctx: Ctx, actor: Actor): OAuthClientInfo[] {
  requireWorkspaceAdmin(actor)
  const rows = ctx.db.all<OAuthClientRow>(
    'SELECT * FROM oauth_clients WHERE workspace_id = ? ORDER BY created_at DESC',
    [ctx.workspaceId],
  )
  const now = nowIso(ctx)
  return rows.map((row) => {
    const scopes = parseScopes(row.scopes_json)
    const activeTokens =
      ctx.db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM oauth_tokens WHERE workspace_id = ? AND client_id = ? AND revoked_at IS NULL AND expires_at > ?',
        [ctx.workspaceId, row.client_id, now],
      )?.n ?? 0
    return {
      id: row.id,
      client_id: row.client_id,
      client_name: row.name,
      name: row.name,
      redirect_uris: parseRedirectUris(row.redirect_uris_json),
      grant_types: parseGrantTypes(row.grant_types_json),
      response_types: ['code'],
      token_endpoint_auth_method: row.token_endpoint_auth_method || 'none',
      scope: scopes.join(' '),
      scopes,
      client_uri: row.client_uri ?? null,
      client_id_issued_at: Math.floor(Date.parse(row.created_at) / 1000),
      registration_source: row.registration_source === 'dcr' ? 'dcr' : 'admin',
      member_id: row.member_id,
      created_at: row.created_at,
      revoked_at: row.revoked_at,
      active_tokens: activeTokens,
    }
  })
}

export function getOAuthClient(ctx: Ctx, clientId: string): OAuthClientRow | undefined {
  return ctx.db.get<OAuthClientRow>(
    'SELECT * FROM oauth_clients WHERE workspace_id = ? AND client_id = ? AND revoked_at IS NULL',
    [ctx.workspaceId, clientId],
  )
}

export function validateAuthorizationRequest(
  ctx: Ctx,
  input: {
    clientId: string
    redirectUri: string
    codeChallenge: string
    codeChallengeMethod: string
    scope?: string
    state?: string
    resource?: string
    canonicalResource?: string
    allowedBoardIds?: unknown
    workspaceScope?: unknown
  },
): {
  client: OAuthClientRow
  redirectUri: string
  scopes: ApiScope[]
  codeChallenge: string
  state: string | null
  resource: string | null
  boardScope: TokenBoardScope
} {
  const client = getOAuthClient(ctx, input.clientId)
  if (!client) throw badRequest('Unknown or revoked OAuth client_id')
  const allowedUris = parseRedirectUris(client.redirect_uris_json)
  if (!allowedUris.includes(input.redirectUri)) throw badRequest('redirect_uri is not registered for this client')
  if (input.codeChallengeMethod !== 'S256') throw badRequest('PKCE code_challenge_method must be S256 (OAuth 2.1)')
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(input.codeChallenge)) throw badRequest('Invalid PKCE code_challenge')

  const clientScopes = parseScopes(client.scopes_json)
  const requested = input.scope ? normalizeOAuthScopes(input.scope) : clientScopes
  const granted = requested.filter((s) => clientScopes.includes(s))
  if (granted.length === 0) throw badRequest('Requested scope is not permitted for this client')

  const resource = input.canonicalResource
    ? validateResourceTarget(input.resource, input.canonicalResource)
    : input.resource
      ? normalizeResourceUri(input.resource)
      : null

  return {
    client,
    redirectUri: input.redirectUri,
    scopes: granted,
    boardScope: requestedBoardScope(ctx, input.scope, { allowedBoardIds: input.allowedBoardIds, workspaceScope: input.workspaceScope }),
    codeChallenge: input.codeChallenge,
    state: input.state ? input.state.slice(0, 300) : null,
    resource,
  }
}

export function issueAuthorizationCode(
  ctx: Ctx,
  sessionMember: MemberRow,
  input: {
    clientId: string
    redirectUri: string
    codeChallenge: string
    codeChallengeMethod: string
    scope?: string
    state?: string
    resource?: string
    canonicalResource?: string
    allowedBoardIds?: unknown
    workspaceScope?: unknown
  },
): { code: string; state: string | null; redirectUrl: string; scopes: ApiScope[]; resource: string | null; boardScope: TokenBoardScope } {
  if (sessionMember.member_type === 'agent') {
    throw new HttpError(403, 'forbidden', 'AI agents cannot grant OAuth consent. A human member must authorize.')
  }
  const req = validateAuthorizationRequest(ctx, input)
  // If client is bound to a specific member (e.g. an AI agent member), only a workspace admin can authorize on its behalf.
  let boundMemberId = sessionMember.id
  if (req.client.member_id) {
    if (req.client.member_id !== sessionMember.id && sessionMember.role !== 'admin') {
      throw new HttpError(403, 'forbidden', 'Only a workspace admin can authorize an OAuth client bound to another member or agent')
    }
    boundMemberId = req.client.member_id
  }

  const code = randomBytes(32).toString('base64url')
  const now = ctx.now()
  const expiresAt = new Date(now.getTime() + AUTH_CODE_TTL_MS).toISOString()
  ctx.db.run(
    `INSERT INTO oauth_auth_codes
      (code_hash, workspace_id, client_id, member_id, redirect_uri, scopes_json, code_challenge, code_challenge_method, resource, expires_at, created_at,
       allowed_board_ids, workspace_scope)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'S256', ?, ?, ?, ?, ?)`,
    [
      sha256(code),
      ctx.workspaceId,
      req.client.client_id,
      boundMemberId,
      req.redirectUri,
      JSON.stringify(req.scopes),
      req.codeChallenge,
      req.resource,
      expiresAt,
      now.toISOString(),
      boardScopeColumns(req.boardScope).allowed,
      boardScopeColumns(req.boardScope).workspace,
    ],
  )

  const url = new URL(req.redirectUri)
  url.searchParams.set('code', code)
  if (req.state) url.searchParams.set('state', req.state)
  return { code, state: req.state, redirectUrl: url.toString(), scopes: req.scopes, resource: req.resource, boardScope: req.boardScope }
}

function pkceMatches(codeVerifier: string, codeChallenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) return false
  const derived = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url')
  const a = Buffer.from(derived, 'utf8')
  const b = Buffer.from(codeChallenge, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function issueTokenPair(
  ctx: Ctx,
  client: OAuthClientRow,
  member: MemberRow,
  scopes: ApiScope[],
  resource: string | null,
  familyId?: string,
  boardScope: TokenBoardScope = UNRESTRICTED_TOKEN_SCOPE,
): {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
  scope: string
  resource?: string
  refreshTokenId: string
} {
  const now = ctx.now()
  const nowStr = now.toISOString()

  const accessToken = OAUTH_TOKEN_PREFIX + randomBytes(32).toString('base64url')
  const accessId = newId('ot')
  const fid = familyId ?? newId('of')
  const accessExpiresAt = new Date(now.getTime() + ACCESS_TOKEN_TTL_SEC * 1000).toISOString()
  ctx.db.run(
    `INSERT INTO oauth_tokens (id, workspace_id, token_hash, client_id, member_id, scopes_json, resource, expires_at, created_at, allowed_board_ids, workspace_scope, family_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [accessId, ctx.workspaceId, sha256(accessToken), client.client_id, member.id, JSON.stringify(scopes), resource, accessExpiresAt, nowStr,
     boardScopeColumns(boardScope).allowed, boardScopeColumns(boardScope).workspace, fid],
  )

  const refreshToken = OAUTH_REFRESH_PREFIX + randomBytes(36).toString('base64url')
  const refreshId = newId('or')
  const refreshExpiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_SEC * 1000).toISOString()
  ctx.db.run(
    `INSERT INTO oauth_refresh_tokens
      (id, workspace_id, family_id, token_hash, client_id, member_id, scopes_json, resource, expires_at, created_at, allowed_board_ids, workspace_scope)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [refreshId, ctx.workspaceId, fid, sha256(refreshToken), client.client_id, member.id, JSON.stringify(scopes), resource, refreshExpiresAt, nowStr,
     boardScopeColumns(boardScope).allowed, boardScopeColumns(boardScope).workspace],
  )

  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SEC,
    refresh_token: refreshToken,
    scope: [...scopes, ...boardScopeStrings(boardScope)].join(" "),
    ...(resource ? { resource } : {}),
    refreshTokenId: refreshId,
  }
}

export function exchangeAuthorizationCode(
  ctx: Ctx,
  input: {
    grantType: string
    code: string
    redirectUri: string
    clientId: string
    codeVerifier: string
    resource?: string
    canonicalResource?: string
  },
): { access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: string; resource?: string } {
  if (input.grantType !== 'authorization_code') {
    throw new HttpError(400, 'unsupported_grant_type', 'grant_type must be authorization_code')
  }
  if (!input.code || !input.clientId || !input.redirectUri || !input.codeVerifier) {
    throw new HttpError(400, 'invalid_request', 'code, client_id, redirect_uri, and code_verifier are required')
  }

  const row = ctx.db.get<OAuthAuthCodeRow>(
    'SELECT * FROM oauth_auth_codes WHERE workspace_id = ? AND code_hash = ?',
    [ctx.workspaceId, sha256(input.code)],
  )
  if (!row || row.used_at) {
    throw new HttpError(400, 'invalid_grant', 'Authorization code is invalid or already used')
  }
  const now = ctx.now()
  if (Date.parse(row.expires_at) <= now.getTime()) {
    throw new HttpError(400, 'invalid_grant', 'Authorization code has expired')
  }
  if (row.client_id !== input.clientId || row.redirect_uri !== input.redirectUri) {
    throw new HttpError(400, 'invalid_grant', 'client_id or redirect_uri does not match the authorization code')
  }

  // Mark code used immediately (single-use even if verifier or resource check fails).
  ctx.db.run('UPDATE oauth_auth_codes SET used_at = ? WHERE code_hash = ?', [now.toISOString(), row.code_hash])

  if (!pkceMatches(input.codeVerifier, row.code_challenge)) {
    throw new HttpError(400, 'invalid_grant', 'PKCE code_verifier verification failed')
  }

  const client = getOAuthClient(ctx, row.client_id)
  if (!client) throw new HttpError(400, 'invalid_client', 'OAuth client has been revoked')

  const member = getMember(ctx, row.member_id)
  if (!member || member.deactivated_at || member.status === 'suspended') {
    throw new HttpError(400, 'invalid_grant', 'Member account is no longer active')
  }

  // RFC 8707 resource validation & binding
  let boundResource = row.resource ?? (input.canonicalResource ? normalizeResourceUri(input.canonicalResource) : null)
  if (input.resource) {
    const requested = input.canonicalResource
      ? validateResourceTarget(input.resource, input.canonicalResource)
      : normalizeResourceUri(input.resource)
    if (!requested) throw new HttpError(400, 'invalid_target', 'Invalid resource parameter')
    if (boundResource && requested !== boundResource) {
      throw new HttpError(400, 'invalid_target', 'Token request resource does not match authorization request resource')
    }
    boundResource = requested
  }

  const scopes = parseScopes(row.scopes_json)
  const { refreshTokenId: _rid, ...pair } = issueTokenPair(ctx, client, member, scopes, boundResource, undefined, boardScopeFromRow(row))

  audit(
    ctx,
    { member, clientId: 'oauth' },
    'oauth.token.issue',
    { id: client.client_id, name: client.name },
    `Issued OAuth 2.1 access + refresh token for ${member.display_name} via "${client.name}"`,
    { scopes, resource: boundResource },
  )

  return pair
}

export function exchangeRefreshToken(
  ctx: Ctx,
  input: {
    refreshToken: string
    clientId?: string
    resource?: string
    canonicalResource?: string
  },
): { access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: string; resource?: string } {
  if (!input.refreshToken || !isOAuthRefreshToken(input.refreshToken)) {
    throw new HttpError(400, 'invalid_grant', 'Invalid refresh_token')
  }
  const row = ctx.db.get<OAuthRefreshTokenRow>(
    'SELECT * FROM oauth_refresh_tokens WHERE workspace_id = ? AND token_hash = ?',
    [ctx.workspaceId, sha256(input.refreshToken)],
  )
  if (!row) {
    throw new HttpError(400, 'invalid_grant', 'Refresh token is invalid')
  }
  if (input.clientId && row.client_id !== input.clientId) {
    throw new HttpError(400, 'invalid_grant', 'client_id does not match refresh_token')
  }

  const now = ctx.now()
  const nowStr = now.toISOString()

  // OAuth 2.1 refresh token reuse detection: if an already-rotated token is replayed, revoke the entire family!
  if (row.used_at) {
    ctx.db.tx(() => {
      ctx.db.run('UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?', [nowStr, row.family_id])
      ctx.db.run(
        'UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE workspace_id = ? AND client_id = ? AND member_id = ?',
        [nowStr, ctx.workspaceId, row.client_id, row.member_id],
      )
    })
    const member = getMember(ctx, row.member_id)
    if (member) {
      audit(
        ctx,
        { member, clientId: 'oauth' },
        'oauth.refresh.reuse_detected',
        { id: row.client_id, name: row.client_id },
        `Detected rotated refresh token replay for client ${row.client_id}; revoked token family`,
        { familyId: row.family_id },
      )
    }
    throw new HttpError(400, 'invalid_grant', 'Refresh token has already been used; token family revoked for security')
  }

  if (row.revoked_at || Date.parse(row.expires_at) <= now.getTime()) {
    throw new HttpError(400, 'invalid_grant', 'Refresh token is revoked or expired')
  }

  const client = getOAuthClient(ctx, row.client_id)
  if (!client) throw new HttpError(400, 'invalid_client', 'OAuth client has been revoked')

  const member = getMember(ctx, row.member_id)
  if (!member || member.deactivated_at || member.status === 'suspended') {
    throw new HttpError(400, 'invalid_grant', 'Member account is no longer active')
  }

  let boundResource = row.resource ?? (input.canonicalResource ? normalizeResourceUri(input.canonicalResource) : null)
  if (input.resource) {
    const requested = input.canonicalResource
      ? validateResourceTarget(input.resource, input.canonicalResource)
      : normalizeResourceUri(input.resource)
    if (!requested || (boundResource && requested !== boundResource)) {
      throw new HttpError(400, 'invalid_target', 'Refresh token resource does not match bound resource')
    }
    boundResource = requested
  }

  const scopes = parseScopes(row.scopes_json)
  const pair = ctx.db.tx(() => {
    const issued = issueTokenPair(ctx, client, member, scopes, boundResource, row.family_id, boardScopeFromRow(row))
    ctx.db.run(
      'UPDATE oauth_refresh_tokens SET used_at = ?, replaced_by_id = ? WHERE id = ?',
      [nowStr, issued.refreshTokenId, row.id],
    )
    return issued
  })

  const { refreshTokenId: _rid, ...response } = pair
  return response
}

export function revokeOAuthToken(ctx: Ctx, input: { token: string; clientId?: string }): void {
  const token = (input.token ?? '').trim()
  if (!token) return
  const nowStr = nowIso(ctx)
  const hash = sha256(token)

  if (isOAuthToken(token)) {
    const row = ctx.db.get<OAuthTokenRow>(
      'SELECT * FROM oauth_tokens WHERE workspace_id = ? AND token_hash = ?',
      [ctx.workspaceId, hash],
    )
    if (row && (!input.clientId || row.client_id === input.clientId)) {
      ctx.db.run('UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?', [nowStr, row.id])
    }
    return
  }

  if (isOAuthRefreshToken(token)) {
    const row = ctx.db.get<OAuthRefreshTokenRow>(
      'SELECT * FROM oauth_refresh_tokens WHERE workspace_id = ? AND token_hash = ?',
      [ctx.workspaceId, hash],
    )
    if (row && (!input.clientId || row.client_id === input.clientId)) {
      ctx.db.tx(() => {
        ctx.db.run('UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?', [nowStr, row.family_id])
        ctx.db.run(
          'UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE workspace_id = ? AND client_id = ? AND member_id = ?',
          [nowStr, ctx.workspaceId, row.client_id, row.member_id],
        )
      })
    }
  }
}

export function resolveOAuthToken(ctx: Ctx, token: string): ResolvedOAuthToken | null {
  if (!isOAuthToken(token)) return null
  const row = ctx.db.get<OAuthTokenRow>(
    'SELECT * FROM oauth_tokens WHERE workspace_id = ? AND token_hash = ?',
    [ctx.workspaceId, sha256(token)],
  )
  if (!row || row.revoked_at) return null
  if (Date.parse(row.expires_at) <= ctx.now().getTime()) return null
  const member = getMember(ctx, row.member_id)
  if (!member || member.deactivated_at || member.status === 'suspended') return null
  return {
    id: row.id,
    member,
    scopes: parseScopes(row.scopes_json),
    boardScope: boardScopeFromRow(row),
    clientId: row.client_id,
    resource: row.resource ?? null,
  }
}

export function revokeOAuthClient(ctx: Ctx, actor: Actor, clientId: string): void {
  requireWorkspaceAdmin(actor)
  const client = getOAuthClient(ctx, clientId)
  if (!client) throw notFound('OAuth client')
  const now = nowIso(ctx)
  ctx.db.tx(() => {
    ctx.db.run('UPDATE oauth_clients SET revoked_at = ? WHERE client_id = ?', [now, clientId])
    ctx.db.run('UPDATE oauth_tokens SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL', [now, clientId])
    ctx.db.run('UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL', [now, clientId])
  })
  audit(ctx, actor, 'oauth.client.revoke', { id: client.client_id, name: client.name }, `Revoked OAuth 2.1 client "${client.name}"`)
}
