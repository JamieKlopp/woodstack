import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import type { Context } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { Config } from './config'
import type { Ctx } from './context'
import { HttpError } from './util/errors'
import { randomToken, sha256 } from './util/ids'
import { normalizeUsername } from '../shared/mentions'
import { createMember, findMemberByEmail, findMemberByUsername, getMember, normalizeEmail } from './services/members'
import type { MemberRow } from './services/rows'
import { isApiToken, resolveApiToken, type ApiScope } from './services/apiTokens'
import { isOAuthToken, resolveOAuthToken } from './services/oauth'
import { UNRESTRICTED_TOKEN_SCOPE, type TokenBoardScope } from './services/tokenScope'

const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const ALLOWED_N = new Set([16384, 32768, 65536])

export const SESSION_COOKIE = 'waypoint_session'

export function hashPassword(password: string): string {
  if (!password) throw new Error('Password is empty')
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${hash.toString('base64')}`
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const N = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  if (!ALLOWED_N.has(N) || !Number.isInteger(r) || !Number.isInteger(p) || r < 1 || r > 16 || p < 1 || p > 4) return false
  const salt = Buffer.from(parts[4], 'base64')
  const expected = Buffer.from(parts[5], 'base64')
  if (salt.length < 8 || expected.length < 16) return false
  const actual = scryptSync(password, salt, expected.length, { N, r, p })
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function digestEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
}

export function passwordMatches(config: Config, password: string): boolean {
  if (config.passwordHash) return verifyPassword(password, config.passwordHash)
  if (config.password) return digestEqual(password, config.password)
  return false
}

const loginAttempts = new Map<string, { n: number; reset: number }>()

export function resetLoginLimits(): void {
  loginAttempts.clear()
}

export function assertLoginAllowed(ip: string, config: Config, now: number): void {
  const row = loginAttempts.get(ip)
  if (row && row.reset > now && row.n >= config.loginRateLimit.attempts) {
    throw new HttpError(429, 'rate_limited', 'Too many sign-in attempts. Wait a few minutes and try again.')
  }
}

export function recordLoginFailure(ip: string, config: Config, now: number): void {
  const windowMs = config.loginRateLimit.windowMinutes * 60_000
  const row = loginAttempts.get(ip)
  if (!row || row.reset <= now) loginAttempts.set(ip, { n: 1, reset: now + windowMs })
  else row.n += 1
}

export function clearLoginFailures(ip: string): void {
  loginAttempts.delete(ip)
}

interface SessionRow {
  id: string
  member_id: string | null
  expires_at: string
  last_seen_at: string
}

export function openSession(ctx: Ctx, input: { memberId: string | null; ip: string; userAgent: string | null }): string {
  const token = randomToken()
  const now = ctx.now().toISOString()
  const expires = new Date(ctx.now().getTime() + ctx.config.sessionDays * 86_400_000).toISOString()
  ctx.db.run('DELETE FROM sessions WHERE expires_at <= ?', [now])
  ctx.db.run(
    `INSERT INTO sessions (id, member_id, fingerprint, created_at, last_seen_at, expires_at, user_agent, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [sha256(token), input.memberId, sha256(input.userAgent ?? ''), now, now, expires, input.userAgent?.slice(0, 300) ?? null, input.ip.slice(0, 80)],
  )
  return token
}

export function readSession(ctx: Ctx, token: string | undefined | null): SessionRow | null {
  if (!token) return null
  const row = ctx.db.get<SessionRow>('SELECT id, member_id, expires_at, last_seen_at FROM sessions WHERE id = ?', [sha256(token)])
  if (!row) return null
  if (Date.parse(row.expires_at) <= ctx.now().getTime()) {
    ctx.db.run('DELETE FROM sessions WHERE id = ?', [row.id])
    return null
  }
  if (ctx.now().getTime() - Date.parse(row.last_seen_at) > 5 * 60_000) {
    ctx.db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [ctx.now().toISOString(), row.id])
  }
  return row
}

export function setSessionMember(ctx: Ctx, sessionId: string, memberId: string | null): void {
  ctx.db.run('UPDATE sessions SET member_id = ? WHERE id = ?', [memberId, sessionId])
}

// Signing in names the person in the same step as the site password, so nobody lands on a
// "Who is working?" picker. The name may be a username (with or without @), an email, the
// email's local part, the full display name, or a first name that only one person has.
// Left blank, the session goes to the longest-standing active admin.
export function memberForLogin(ctx: Ctx, who: string): MemberRow | null {
  const rows = ctx.db
    .all<MemberRow>(
      "SELECT * FROM members WHERE workspace_id = ? AND deactivated_at IS NULL ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, created_at ASC",
      [ctx.workspaceId],
    )
    .filter((m) => (m as MemberRow & { status?: string }).status !== 'suspended')
  const q = who.trim().toLowerCase().replace(/^@/, '')
  if (!q) return rows.find((m) => m.role === 'admin' && m.member_type !== 'agent') ?? null
  const exact = rows.find(
    (m) =>
      m.username.toLowerCase() === q ||
      (m.email ?? '').toLowerCase() === q ||
      m.display_name.trim().toLowerCase() === q ||
      (!!m.email && m.email.toLowerCase().split('@')[0] === q) ||
      (q.includes('@') && q.split('@')[0] === m.username.toLowerCase()),
  )
  if (exact) return exact
  const first = rows.filter((m) => m.display_name.trim().toLowerCase().split(/\s+/)[0] === q)
  return first.length === 1 ? first[0] : null
}

export function destroySession(ctx: Ctx, sessionId: string): void {
  ctx.db.run('DELETE FROM sessions WHERE id = ?', [sessionId])
}

export function normIp(ip: string): string {
  return ip.toLowerCase().replace(/^::ffff:/, '').trim()
}

export function peerIp(c: Context): string {
  try {
    return normIp(getConnInfo(c).remote.address ?? '')
  } catch {
    return ''
  }
}

/**
 * Client address used for the login rate limiter (and recorded on sessions).
 * Only when TRUST_PROXY is on do we honor proxy headers: X-Real-IP first, then the
 * leftmost (original client) entry of X-Forwarded-For, then the direct socket address.
 * With TRUST_PROXY off, forwarding headers are ignored so clients cannot spoof them.
 */
export function clientIp(c: Context, config: Config): string {
  if (config.trustProxy) {
    const real = normIp(c.req.header('x-real-ip') ?? '')
    if (real) return real
    const forwarded = normIp((c.req.header('x-forwarded-for') ?? '').split(',')[0] ?? '')
    if (forwarded) return forwarded
  }
  return peerIp(c)
}

export function cookieSecure(c: Context, config: Config): boolean {
  if (config.cookieSecure === true) return true
  if (config.cookieSecure === false) return false
  const forwarded = config.trustProxy ? c.req.header('x-forwarded-proto') : undefined
  const proto = forwarded?.split(',')[0]?.trim() || new URL(c.req.url).protocol.replace(':', '')
  return proto === 'https'
}

export function writeSessionCookie(c: Context, ctx: Ctx, token: string): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    path: ctx.config.basePath,
    secure: cookieSecure(c, ctx.config),
    maxAge: ctx.config.sessionDays * 86_400,
  })
}

export function clearSessionCookie(c: Context, ctx: Ctx): void {
  deleteCookie(c, SESSION_COOKIE, { path: ctx.config.basePath })
}

const TOKEN_SHAPE = /^[A-Za-z0-9_\-.~+/=]{16,512}$/

/**
 * Session credential for a request, in priority order:
 * 1. "Authorization: Bearer <token>" (native iOS/Android apps, where cross-origin cookies are unreliable)
 * 2. the waypoint_session cookie (web browsers, unchanged)
 * 3. "?access_token=<token>" on GET/HEAD requests for files, images, and the live-update stream,
 *    which the native apps load through img tags, CSS, and EventSource and so cannot add a header to.
 * The token is the same session token in every case, so sign-out and expiry apply to all three.
 */
export function sessionToken(c: Context): string | undefined {
  const header = c.req.header('authorization')
  if (header) {
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
    if (match && TOKEN_SHAPE.test(match[1])) return match[1]
    return undefined
  }
  const cookie = getCookie(c, SESSION_COOKIE)
  if (cookie) return cookie
  if (c.req.method === 'GET' || c.req.method === 'HEAD') {
    const query = c.req.query('access_token')
    if (query && TOKEN_SHAPE.test(query) && allowsQueryToken(c.req.path)) return query
  }
  return undefined
}

/** Query-string tokens are only honored where a browser loads the URL without custom headers. */
export function allowsQueryToken(pathname: string): boolean {
  return (
    /\/files\//.test(pathname) ||
    /\/api\/events$/.test(pathname) ||
    /\/api\/boards\/[^/]+\/background$/.test(pathname) ||
    /\/api\/members\/[^/]+\/avatar-original$/.test(pathname)
  )
}

/** True when the client asked for the session token in the response body (native apps). */
export function wantsTokenResponse(c: Context, body?: Record<string, unknown>): boolean {
  const header = (c.req.header('x-waypoint-auth') ?? '').toLowerCase()
  return header === 'bearer' || body?.tokenResponse === true
}

export interface AuthState {
  gate: boolean
  member: MemberRow | null
  sessionId: string | null
  /** Set when the request authenticated with a scoped API token or OAuth 2.1 token instead of a session. */
  apiToken?: { id: string; scopes: ApiScope[]; isOAuth?: boolean; resource?: string | null; boardScope?: TokenBoardScope } | null
}

/** Reads only the Authorization header, used to spot API tokens before session or header auth. */
export function bearerCredential(c: Context): string | undefined {
  const header = c.req.header('authorization')
  if (!header) return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match && TOKEN_SHAPE.test(match[1]) ? match[1] : undefined
}

export function resolveAuth(ctx: Ctx, c: Context): AuthState {
  const bearer = bearerCredential(c)
  if (isApiToken(bearer)) {
    const resolved = resolveApiToken(ctx, bearer!)
    if (!resolved) return { gate: false, member: null, sessionId: null, apiToken: null }
    return { gate: true, member: resolved.member, sessionId: null, apiToken: { id: resolved.id, scopes: resolved.scopes, boardScope: resolved.boardScope ?? UNRESTRICTED_TOKEN_SCOPE } }
  }
  if (isOAuthToken(bearer)) {
    const resolved = resolveOAuthToken(ctx, bearer!)
    if (!resolved) return { gate: false, member: null, sessionId: null, apiToken: null }
    return {
      gate: true,
      member: resolved.member,
      sessionId: null,
      apiToken: { id: resolved.id, scopes: resolved.scopes, isOAuth: true, resource: resolved.resource, boardScope: resolved.boardScope ?? UNRESTRICTED_TOKEN_SCOPE },
    }
  }
  if (ctx.config.authMode === 'header') {
    const member = memberFromHeader(ctx, peerIp(c), (name) => c.req.header(name))
    return { gate: !!member, member, sessionId: null }
  }
  const session = readSession(ctx, sessionToken(c))
  if (!session) return { gate: false, member: null, sessionId: null }
  const member = session.member_id ? getMember(ctx, session.member_id) : null
  if (member && (member.deactivated_at || member.status === 'suspended')) return { gate: true, member: null, sessionId: session.id }
  return { gate: true, member: member ?? null, sessionId: session.id }
}

export function memberFromHeader(ctx: Ctx, peer: string, header: (name: string) => string | undefined): MemberRow | null {
  const { headerAuth } = ctx.config
  if (!peer || !headerAuth.trustedProxies.map(normIp).includes(peer)) {
    throw new HttpError(401, 'unauthenticated', 'Sign-in was ignored because this connection is not from a trusted proxy.')
  }
  const raw = header(headerAuth.userHeader)?.trim()
  if (!raw) throw new HttpError(401, 'unauthenticated', 'The sign-in header is missing.')
  const username = normalizeUsername(raw)
  if (!username) throw new HttpError(401, 'unauthenticated', 'The sign-in header did not contain a usable account name.')
  const existing =
    ctx.db.get<MemberRow>('SELECT * FROM members WHERE workspace_id = ? AND external_id = ?', [ctx.workspaceId, username]) ??
    findMemberByUsername(ctx, username)
  if (existing) {
    if (existing.deactivated_at || existing.status === 'suspended') throw new HttpError(401, 'unauthenticated', 'This account is suspended.')
    return existing
  }
  if (!headerAuth.autoProvision) {
    throw new HttpError(401, 'unauthenticated', 'No workspace profile exists for this account.')
  }
  const admins = ctx.db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM members WHERE workspace_id = ? AND role = 'admin' AND deactivated_at IS NULL`,
    [ctx.workspaceId],
  )!.n
  const name = (headerAuth.nameHeader ? header(headerAuth.nameHeader) : '')?.trim().slice(0, 80) || username
  let email = (headerAuth.emailHeader ? header(headerAuth.emailHeader) : '')?.trim() || null
  try {
    email = normalizeEmail(email)
    if (email && findMemberByEmail(ctx, email)) email = null
  } catch {
    email = null
  }
  return createMember(ctx, {
    displayName: name,
    username,
    email,
    role: headerAuth.admins.includes(username) || admins === 0 ? 'admin' : 'member',
    externalId: username,
  })
}
