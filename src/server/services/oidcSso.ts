import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from 'node:crypto'
import type { JsonWebKey } from 'node:crypto'
import {
  composePresetIssuer,
  getSsoPreset,
  normalizeOidcPreset,
  parseAllowedDomainsInput,
  type OidcPreset,
  type OktaAuthServerMode,
  type SsoDefaultRole,
} from '../../shared/ssoPresets'
import type { Ctx } from '../context'
import { nowIso } from '../context'
import { isBlockedHostname } from '../security/ssrf'
import { HttpError, badRequest } from '../util/errors'
import { newId } from '../util/ids'
import { decryptSecret, encryptSecret } from './aiProviders'
import { audit } from './admin'
import { createMember, findMemberByEmail, getMember, normalizeEmail, uniqueUsername } from './members'
import type { Actor, MemberRow } from './rows'

/**
 * Zero-dependency Enterprise OIDC SSO service (Authorization Code + PKCE S256 + JWKS ID-token verification).
 * Uses Node 22 built-in node:crypto and fetch only.
 * Gated behind ctx.config.ssoEnabled (WOODSTACK_SSO_ENABLED=true).
 */

export type { OidcPreset, OktaAuthServerMode, SsoDefaultRole }
export type FetchLike = typeof fetch

const OIDC_META_KEY = 'sso_oidc_config_json'
const TX_TTL_MS = 10 * 60 * 1000
const DISCOVERY_TIMEOUT_MS = 8_000
const CLOCK_SKEW_SEC = 30
const DEFAULT_SCOPES = 'openid email profile'

export interface OidcStoredConfig {
  enabled: boolean
  preset: OidcPreset
  displayName: string
  issuer: string
  tenantHint: string
  oktaAuthServer: OktaAuthServerMode
  clientId: string
  clientSecretEnc: string | null
  scopes: string
  allowedDomains: string[]
  jitProvisioning: boolean
  defaultRole: SsoDefaultRole
  enforceSso: boolean
  lastVerifiedAt: string | null
  updatedAt: string
  updatedBy: string | null
}

export interface OidcAdminConfigView {
  ssoFeatureEnabled: boolean
  featureGateActive: boolean
  enabled: boolean
  preset: OidcPreset
  providerPreset: OidcPreset
  displayName: string
  issuer: string
  issuerUrl: string
  tenantHint: string
  oktaAuthServer: OktaAuthServerMode
  clientId: string
  hasClientSecret: boolean
  scopes: string
  allowedDomains: string[]
  jitProvisioning: boolean
  autoProvision: boolean
  defaultRole: SsoDefaultRole
  enforceSso: boolean
  callbackUrl: string
  lastVerifiedAt: string | null
  updatedAt: string | null
  updatedBy: string | null
}

export interface SsoProviderPublic {
  id: 'oidc'
  displayName: string
  preset: OidcPreset
}

export interface SsoProvidersResponse {
  enabled: boolean
  providers: SsoProviderPublic[]
  enforceSso?: boolean
}

export interface OidcDiscoveryDoc {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
  code_challenge_methods_supported?: string[]
  scopes_supported?: string[]
}

export interface OidcDiscoveryTestResult {
  ok: boolean
  issuer?: string
  authorizationEndpoint?: string
  tokenEndpoint?: string
  jwksUri?: string
  supportsS256?: boolean
  scopesSupported?: string[]
  error?: string
}

interface PendingOidcTx {
  state: string
  nonce: string
  codeVerifier: string
  redirectUri: string
  createdAtMs: number
}

interface JwkKey extends JsonWebKey {
  kid?: string
  use?: string
  alg?: string
  kty?: string
}

interface SsoIdentityRow {
  id: string
  workspace_id: string
  provider_issuer: string
  subject: string
  member_id: string
  email: string
  created_at: string
  last_login_at: string
}

// Per-Ctx transaction store so tests and instances stay completely isolated.
const pendingByCtx = new WeakMap<Ctx, Map<string, PendingOidcTx>>()

function txMap(ctx: Ctx): Map<string, PendingOidcTx> {
  let map = pendingByCtx.get(ctx)
  if (!map) {
    map = new Map()
    pendingByCtx.set(ctx, map)
  }
  return map
}

function purgeExpiredTx(map: Map<string, PendingOidcTx>, nowMs: number): void {
  for (const [key, tx] of map.entries()) {
    if (nowMs - tx.createdAtMs > TX_TTL_MS) map.delete(key)
  }
}

// ---------------------------------------------------------------------------
// SSRF-safe URL validation
// ---------------------------------------------------------------------------

export function validateOidcUrl(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw badRequest(`${label} is required`)
  if (trimmed.length > 500) throw badRequest(`${label} is too long`)
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw badRequest(`${label} must be a valid HTTPS URL`)
  }
  if (parsed.protocol !== 'https:') throw badRequest(`${label} must use https://`)
  if (parsed.username || parsed.password) throw badRequest(`${label} must not contain credentials`)
  if (isBlockedHostname(parsed.hostname)) {
    throw badRequest(`${label} cannot target localhost or private network addresses`)
  }
  return parsed.toString().replace(/\/+$/, '')
}

// ---------------------------------------------------------------------------
// Config persistence (meta table + AES-256-GCM encrypted client secret)
// ---------------------------------------------------------------------------

function defaultDisplayName(preset: OidcPreset): string {
  return getSsoPreset(preset).defaultDisplayName
}

function normalizeDefaultRole(raw: unknown): SsoDefaultRole {
  return raw === 'viewer' ? 'viewer' : 'member'
}

function normalizeOktaAuthServer(raw: unknown): OktaAuthServerMode {
  return raw === 'org' ? 'org' : 'default'
}

function readStoredConfig(ctx: Ctx): OidcStoredConfig | null {
  const row = ctx.db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', [OIDC_META_KEY])
  if (!row?.value) return null
  try {
    const parsed = JSON.parse(row.value) as Partial<OidcStoredConfig>
    if (!parsed || typeof parsed !== 'object') return null
    const preset: OidcPreset = normalizeOidcPreset(parsed.preset) ?? 'custom'
    return {
      enabled: Boolean(parsed.enabled),
      preset,
      displayName:
        typeof parsed.displayName === 'string' && parsed.displayName.trim()
          ? parsed.displayName.trim()
          : defaultDisplayName(preset),
      issuer: typeof parsed.issuer === 'string' ? parsed.issuer.trim().replace(/\/+$/, '') : '',
      tenantHint: typeof parsed.tenantHint === 'string' ? parsed.tenantHint.trim() : '',
      oktaAuthServer: normalizeOktaAuthServer(parsed.oktaAuthServer),
      clientId: typeof parsed.clientId === 'string' ? parsed.clientId.trim() : '',
      clientSecretEnc: typeof parsed.clientSecretEnc === 'string' && parsed.clientSecretEnc ? parsed.clientSecretEnc : null,
      scopes: typeof parsed.scopes === 'string' && parsed.scopes.trim() ? parsed.scopes.trim() : DEFAULT_SCOPES,
      allowedDomains: Array.isArray(parsed.allowedDomains)
        ? parseAllowedDomainsInput(parsed.allowedDomains)
        : [],
      jitProvisioning: Boolean(parsed.jitProvisioning),
      defaultRole: normalizeDefaultRole(parsed.defaultRole),
      enforceSso: Boolean(parsed.enforceSso),
      lastVerifiedAt: typeof parsed.lastVerifiedAt === 'string' && parsed.lastVerifiedAt ? parsed.lastVerifiedAt : null,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      updatedBy: typeof parsed.updatedBy === 'string' ? parsed.updatedBy : null,
    }
  } catch {
    return null
  }
}

function writeStoredConfig(ctx: Ctx, cfg: OidcStoredConfig): void {
  ctx.db.run(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [OIDC_META_KEY, JSON.stringify(cfg)],
  )
}

function isUsableConfig(cfg: OidcStoredConfig | null): cfg is OidcStoredConfig {
  return !!(cfg && cfg.enabled && cfg.issuer && cfg.clientId)
}

export function isSsoEnforced(ctx: Ctx): boolean {
  if (!ctx.config.ssoEnabled) return false
  const cfg = readStoredConfig(ctx)
  return isUsableConfig(cfg) && cfg.enforceSso
}

export function getPublicSsoProviders(ctx: Ctx): SsoProvidersResponse {
  if (!ctx.config.ssoEnabled) return { enabled: false, providers: [] }
  const cfg = readStoredConfig(ctx)
  if (!isUsableConfig(cfg)) return { enabled: false, providers: [] }
  const res: SsoProvidersResponse = {
    enabled: true,
    providers: [{ id: 'oidc', displayName: cfg.displayName, preset: cfg.preset }],
  }
  if (cfg.enforceSso) res.enforceSso = true
  return res
}

export function getAdminOidcConfig(ctx: Ctx, requestOrigin = ''): OidcAdminConfigView {
  const cfg = readStoredConfig(ctx)
  const callbackUrl = requestOrigin || ctx.config.publicUrl ? buildOidcRedirectUri(ctx, requestOrigin) : '/api/auth/oidc/callback'
  if (!cfg) {
    return {
      ssoFeatureEnabled: ctx.config.ssoEnabled,
      featureGateActive: ctx.config.ssoEnabled,
      enabled: false,
      preset: 'google',
      providerPreset: 'google',
      displayName: 'Google',
      issuer: 'https://accounts.google.com',
      issuerUrl: 'https://accounts.google.com',
      tenantHint: '',
      oktaAuthServer: 'default',
      clientId: '',
      hasClientSecret: false,
      scopes: DEFAULT_SCOPES,
      allowedDomains: [],
      jitProvisioning: false,
      autoProvision: false,
      defaultRole: 'member',
      enforceSso: false,
      callbackUrl,
      lastVerifiedAt: null,
      updatedAt: null,
      updatedBy: null,
    }
  }
  return {
    ssoFeatureEnabled: ctx.config.ssoEnabled,
    featureGateActive: ctx.config.ssoEnabled,
    enabled: cfg.enabled,
    preset: cfg.preset,
    providerPreset: cfg.preset,
    displayName: cfg.displayName,
    issuer: cfg.issuer,
    issuerUrl: cfg.issuer,
    tenantHint: cfg.tenantHint,
    oktaAuthServer: cfg.oktaAuthServer,
    clientId: cfg.clientId,
    hasClientSecret: Boolean(cfg.clientSecretEnc),
    scopes: cfg.scopes,
    allowedDomains: cfg.allowedDomains,
    jitProvisioning: cfg.jitProvisioning,
    autoProvision: cfg.jitProvisioning,
    defaultRole: cfg.defaultRole,
    enforceSso: cfg.enforceSso,
    callbackUrl,
    lastVerifiedAt: cfg.lastVerifiedAt,
    updatedAt: cfg.updatedAt || null,
    updatedBy: cfg.updatedBy,
  }
}

export interface UpdateOidcConfigInput {
  enabled?: boolean
  preset?: string
  providerPreset?: string
  displayName?: string
  issuer?: string
  issuerUrl?: string
  tenantHint?: string
  oktaDomain?: string
  oktaAuthServer?: string
  clientId?: string
  clientSecret?: string | null
  clearClientSecret?: boolean
  scopes?: string
  allowedDomains?: string[] | string
  jitProvisioning?: boolean
  autoProvision?: boolean
  defaultRole?: string
  enforceSso?: boolean
}

const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

export function updateAdminOidcConfig(
  ctx: Ctx,
  actor: Actor,
  input: UpdateOidcConfigInput,
  env: NodeJS.ProcessEnv = process.env,
  requestOrigin = '',
): OidcAdminConfigView {
  const prev = readStoredConfig(ctx)

  const rawPreset = input.providerPreset !== undefined ? input.providerPreset : input.preset
  let preset: OidcPreset = prev?.preset ?? 'google'
  if (rawPreset !== undefined) {
    const normalized = normalizeOidcPreset(rawPreset)
    if (!normalized) {
      throw badRequest('preset must be one of google, microsoft, okta, or custom')
    }
    preset = normalized
  }

  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : prev?.enabled ?? false
  const tenantHint = (
    input.tenantHint !== undefined
      ? input.tenantHint
      : input.oktaDomain !== undefined
        ? input.oktaDomain
        : prev?.tenantHint ?? ''
  ).trim().slice(0, 200)
  const oktaAuthServer =
    input.oktaAuthServer !== undefined ? normalizeOktaAuthServer(input.oktaAuthServer) : prev?.oktaAuthServer ?? 'default'

  const explicitIssuer = input.issuerUrl !== undefined ? input.issuerUrl : input.issuer
  let issuerRaw = explicitIssuer !== undefined ? explicitIssuer : prev?.issuer ?? ''
  if (!issuerRaw.trim() && (preset === 'google' || tenantHint)) {
    issuerRaw = composePresetIssuer(preset, { tenantHint, oktaDomain: tenantHint, oktaAuthServer })
  }
  const issuer = issuerRaw.trim() ? validateOidcUrl(issuerRaw, 'issuer') : ''
  const clientId = (input.clientId !== undefined ? input.clientId : prev?.clientId ?? '').trim()
  if (clientId.length > 256) throw badRequest('clientId is too long')

  if (enabled && (!issuer || !clientId)) {
    throw badRequest('issuer and clientId are required when OIDC SSO is enabled')
  }

  const displayName =
    (input.displayName !== undefined ? input.displayName : prev?.displayName ?? defaultDisplayName(preset))
      .trim()
      .slice(0, 80) || defaultDisplayName(preset)

  const scopesRaw = (input.scopes !== undefined ? input.scopes : prev?.scopes ?? DEFAULT_SCOPES).trim()
  const scopeParts = scopesRaw.split(/\s+/).filter(Boolean)
  if (!scopeParts.includes('openid')) scopeParts.unshift('openid')
  const scopes = Array.from(new Set(scopeParts)).join(' ').slice(0, 300)

  let allowedDomains = prev?.allowedDomains ?? []
  if (input.allowedDomains !== undefined) {
    const parsed = parseAllowedDomainsInput(input.allowedDomains)
    const cleaned: string[] = []
    for (const d of parsed) {
      if (!DOMAIN_RE.test(d)) throw badRequest(`Invalid allowed domain: ${d}`)
      if (!cleaned.includes(d)) cleaned.push(d)
    }
    allowedDomains = cleaned
  }

  const rawJit = input.autoProvision !== undefined ? input.autoProvision : input.jitProvisioning
  const jitProvisioning = rawJit !== undefined ? Boolean(rawJit) : prev?.jitProvisioning ?? false

  let defaultRole: SsoDefaultRole = prev?.defaultRole ?? 'member'
  if (input.defaultRole !== undefined) {
    if (input.defaultRole !== 'member' && input.defaultRole !== 'viewer') {
      throw badRequest('defaultRole must be member or viewer')
    }
    defaultRole = input.defaultRole
  }

  const enforceSso = input.enforceSso !== undefined ? Boolean(input.enforceSso) : prev?.enforceSso ?? false
  if (enforceSso) {
    if (!enabled || !issuer || !clientId) {
      throw badRequest('Enable and configure OIDC SSO before enforcing SSO-only sign-in')
    }
    if (!ctx.config.ssoEnabled) {
      throw badRequest('WOODSTACK_SSO_ENABLED must be enabled on this server before enforcing SSO-only sign-in')
    }
  }

  // Preserve existing encrypted client_secret when omitted or blank; clear only on explicit null / clearClientSecret.
  let clientSecretEnc = prev?.clientSecretEnc ?? null
  let secretChanged = false
  if (input.clearClientSecret === true || input.clientSecret === null) {
    clientSecretEnc = null
    secretChanged = prev?.clientSecretEnc !== null
  } else if (typeof input.clientSecret === 'string' && input.clientSecret.trim() !== '') {
    const trimmedSecret = input.clientSecret.trim()
    if (trimmedSecret.length > 2048) throw badRequest('clientSecret is too long')
    const keyEnv = ctx.config.encryptionKey ? { ...env, WOODSTACK_ENCRYPTION_KEY: ctx.config.encryptionKey } : env
    clientSecretEnc = encryptSecret(trimmedSecret, keyEnv)
    secretChanged = true
  }

  const issuerChanged = prev?.issuer !== issuer
  const next: OidcStoredConfig = {
    enabled,
    preset,
    displayName,
    issuer,
    tenantHint,
    oktaAuthServer,
    clientId,
    clientSecretEnc,
    scopes,
    allowedDomains,
    jitProvisioning,
    defaultRole,
    enforceSso,
    lastVerifiedAt: issuerChanged ? null : prev?.lastVerifiedAt ?? null,
    updatedAt: nowIso(ctx),
    updatedBy: actor.member.id,
  }
  writeStoredConfig(ctx, next)

  audit(
    ctx,
    actor,
    'sso_config_updated',
    { id: 'oidc', name: displayName },
    `Updated OIDC SSO configuration (${preset}, ${enabled ? 'enabled' : 'disabled'})`,
    {
      preset,
      enabled,
      issuer,
      clientId,
      jitProvisioning,
      defaultRole,
      enforceSso,
      allowedDomainsCount: allowedDomains.length,
      secretUpdated: secretChanged,
      hasClientSecret: Boolean(clientSecretEnc),
    },
  )

  return getAdminOidcConfig(ctx, requestOrigin)
}

export function deleteAdminOidcConfig(ctx: Ctx, actor: Actor, requestOrigin = ''): OidcAdminConfigView {
  const prev = readStoredConfig(ctx)
  ctx.db.run('DELETE FROM meta WHERE key = ?', [OIDC_META_KEY])
  audit(
    ctx,
    actor,
    'sso_config_deleted',
    { id: 'oidc', name: prev?.displayName ?? 'SSO' },
    'Disabled and cleared OIDC SSO configuration',
    {
      previousPreset: prev?.preset ?? null,
      previousEnabled: prev?.enabled ?? false,
    },
  )
  return getAdminOidcConfig(ctx, requestOrigin)
}

// ---------------------------------------------------------------------------
// Audit helpers for login outcomes
// ---------------------------------------------------------------------------

export function auditSsoLoginSuccess(
  ctx: Ctx,
  member: MemberRow,
  details: { issuer: string; subject: string; email: string; provisioned: boolean },
): void {
  ctx.db.run(
    'INSERT INTO admin_audit_log (workspace_id, actor_id, actor_name, action, target_id, target_name, summary, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      ctx.workspaceId,
      member.id,
      member.display_name,
      'sso_login_succeeded',
      member.id,
      member.display_name,
      details.provisioned
        ? `OIDC SSO login succeeded (JIT provisioned ${member.display_name})`
        : `OIDC SSO login succeeded for ${member.display_name}`,
      JSON.stringify(details),
      nowIso(ctx),
    ],
  )
}

export function auditSsoLoginFailure(
  ctx: Ctx,
  reason: string,
  details: Record<string, unknown> = {},
): void {
  ctx.db.run(
    'INSERT INTO admin_audit_log (workspace_id, actor_id, actor_name, action, target_id, target_name, summary, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      ctx.workspaceId,
      null,
      'OIDC SSO',
      'sso_login_failed',
      null,
      null,
      `OIDC SSO login failed: ${reason}`,
      JSON.stringify({ reason, ...details }),
      nowIso(ctx),
    ],
  )
}

// ---------------------------------------------------------------------------
// OIDC Discovery, PKCE & Callback Protocol
// ---------------------------------------------------------------------------

export function buildOidcRedirectUri(ctx: Ctx, requestOrigin: string): string {
  const origin = (ctx.config.publicUrl || requestOrigin).replace(/\/+$/, '')
  const base = ctx.config.basePath === '/' ? '' : ctx.config.basePath.replace(/\/+$/, '')
  return `${origin}${base}/api/auth/oidc/callback`
}

export async function fetchOidcDiscovery(issuer: string, fetchImpl: FetchLike = fetch): Promise<OidcDiscoveryDoc> {
  const safeIssuer = validateOidcUrl(issuer, 'issuer')
  const url = `${safeIssuer}/.well-known/openid-configuration`
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)
    : undefined
  let res: Response
  try {
    res = await fetchImpl(url, { headers: { accept: 'application/json' }, ...(signal ? { signal } : {}) })
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network error'
    throw new HttpError(502, 'sso_discovery_failed', `OIDC discovery request failed: ${msg}`)
  }
  if (!res.ok) throw new HttpError(502, 'sso_discovery_failed', `OIDC discovery failed (HTTP ${res.status})`)
  let doc: Partial<OidcDiscoveryDoc>
  try {
    doc = (await res.json()) as Partial<OidcDiscoveryDoc>
  } catch {
    throw new HttpError(502, 'sso_discovery_invalid', 'OIDC discovery response was not valid JSON')
  }
  if (
    !doc ||
    typeof doc.issuer !== 'string' ||
    typeof doc.authorization_endpoint !== 'string' ||
    typeof doc.token_endpoint !== 'string' ||
    typeof doc.jwks_uri !== 'string'
  ) {
    throw new HttpError(502, 'sso_discovery_invalid', 'OIDC discovery document is missing required endpoints')
  }
  return {
    issuer: validateOidcUrl(doc.issuer, 'discovery.issuer'),
    authorization_endpoint: validateOidcUrl(doc.authorization_endpoint, 'discovery.authorization_endpoint'),
    token_endpoint: validateOidcUrl(doc.token_endpoint, 'discovery.token_endpoint'),
    jwks_uri: validateOidcUrl(doc.jwks_uri, 'discovery.jwks_uri'),
    code_challenge_methods_supported: Array.isArray(doc.code_challenge_methods_supported)
      ? doc.code_challenge_methods_supported.filter((m): m is string => typeof m === 'string')
      : undefined,
    scopes_supported: Array.isArray(doc.scopes_supported)
      ? doc.scopes_supported.filter((s): s is string => typeof s === 'string')
      : undefined,
  }
}

export async function testOidcDiscovery(
  ctx: Ctx,
  input: {
    issuer?: string
    issuerUrl?: string
    preset?: string
    tenantHint?: string
    oktaDomain?: string
    oktaAuthServer?: string
  } = {},
  fetchImpl: FetchLike = fetch,
): Promise<OidcDiscoveryTestResult> {
  const stored = readStoredConfig(ctx)
  const rawPreset = input.preset ? normalizeOidcPreset(input.preset) : stored?.preset ?? 'custom'
  let rawIssuer = (input.issuerUrl ?? input.issuer ?? '').trim()
  if (!rawIssuer && rawPreset) {
    const composed = composePresetIssuer(rawPreset, {
      tenantHint: input.tenantHint ?? stored?.tenantHint,
      oktaDomain: input.oktaDomain ?? stored?.tenantHint,
      oktaAuthServer: normalizeOktaAuthServer(input.oktaAuthServer ?? stored?.oktaAuthServer),
      issuer: stored?.issuer,
    })
    rawIssuer = composed
  }
  if (!rawIssuer) {
    throw badRequest('issuerUrl is required to test OIDC discovery')
  }
  // Throws HttpError(400) on non-HTTPS, credentials, or private/loopback/SSRF hosts.
  const safeIssuer = validateOidcUrl(rawIssuer, 'issuerUrl')

  try {
    const doc = await fetchOidcDiscovery(safeIssuer, fetchImpl)
    const supportsS256 = Array.isArray(doc.code_challenge_methods_supported)
      ? doc.code_challenge_methods_supported.includes('S256')
      : false

    if (stored && stored.issuer === safeIssuer) {
      writeStoredConfig(ctx, { ...stored, lastVerifiedAt: nowIso(ctx) })
    }

    return {
      ok: true,
      issuer: doc.issuer,
      authorizationEndpoint: doc.authorization_endpoint,
      tokenEndpoint: doc.token_endpoint,
      jwksUri: doc.jwks_uri,
      supportsS256,
      ...(doc.scopes_supported ? { scopesSupported: doc.scopes_supported } : {}),
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'OIDC discovery check failed'
    return {
      ok: false,
      error: msg,
    }
  }
}

export function assertSsoActive(ctx: Ctx): OidcStoredConfig {
  if (!ctx.config.ssoEnabled) {
    throw new HttpError(403, 'sso_disabled', 'Enterprise SSO is not enabled on this server')
  }
  const cfg = readStoredConfig(ctx)
  if (!isUsableConfig(cfg)) {
    throw new HttpError(404, 'sso_not_configured', 'OIDC SSO is not configured')
  }
  return cfg
}

export async function startOidcAuthorization(
  ctx: Ctx,
  redirectUri: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ authorizationUrl: string; state: string; nonce: string }> {
  const cfg = assertSsoActive(ctx)
  const discovery = await fetchOidcDiscovery(cfg.issuer, fetchImpl)

  const state = randomBytes(32).toString('base64url')
  const nonce = randomBytes(32).toString('base64url')
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url')

  const map = txMap(ctx)
  const nowMs = ctx.now().getTime()
  purgeExpiredTx(map, nowMs)
  map.set(state, { state, nonce, codeVerifier, redirectUri, createdAtMs: nowMs })

  const authUrl = new URL(discovery.authorization_endpoint)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', cfg.clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('scope', cfg.scopes)
  authUrl.searchParams.set('state', state)
  authUrl.searchParams.set('nonce', nonce)
  authUrl.searchParams.set('code_challenge', codeChallenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')

  return { authorizationUrl: authUrl.toString(), state, nonce }
}

// ---------------------------------------------------------------------------
// JWT / ID-Token Signature & Claims Verification (Node 22 crypto, zero deps)
// ---------------------------------------------------------------------------

interface JwtHeader {
  alg?: unknown
  kid?: unknown
  typ?: unknown
}

export interface VerifiedIdTokenClaims {
  iss: string
  sub: string
  email: string
  name: string | null
  preferredUsername: string | null
}

function decodeBase64UrlJson(part: string, label: string): Record<string, unknown> {
  try {
    const raw = Buffer.from(part, 'base64url').toString('utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object')
    }
    return parsed as Record<string, unknown>
  } catch {
    throw new HttpError(401, 'sso_invalid_token', `Malformed ID token ${label}`)
  }
}

function safeStrEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

function selectJwk(keys: JwkKey[], kid: string | undefined, alg: 'RS256' | 'ES256'): JwkKey | null {
  const expectedKty = alg === 'RS256' ? 'RSA' : 'EC'
  const candidates = keys.filter((k) => {
    if (k.use && k.use !== 'sig') return false
    if (k.kty && k.kty !== expectedKty) return false
    if (k.alg && k.alg !== alg) return false
    return true
  })
  if (kid) {
    return candidates.find((k) => k.kid === kid) ?? null
  }
  return candidates.length === 1 ? candidates[0] : null
}

export function verifyIdToken(
  idToken: string,
  jwks: { keys: JwkKey[] },
  opts: {
    expectedIssuer: string
    clientId: string
    expectedNonce: string
    allowedDomains: string[]
    nowSec: number
  },
): { ok: true; claims: VerifiedIdTokenClaims } | { ok: false; status: 401 | 403; reason: string; email?: string } {
  const parts = idToken.split('.')
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return { ok: false, status: 401, reason: 'malformed_jwt' }
  }
  const [headerPart, payloadPart, sigPart] = parts
  let header: JwtHeader
  let payload: Record<string, unknown>
  try {
    header = decodeBase64UrlJson(headerPart, 'header')
    payload = decodeBase64UrlJson(payloadPart, 'payload')
  } catch {
    return { ok: false, status: 401, reason: 'malformed_jwt' }
  }

  const alg = header.alg
  if (alg !== 'RS256' && alg !== 'ES256') {
    return { ok: false, status: 401, reason: 'disallowed_algorithm' }
  }

  const kid = typeof header.kid === 'string' && header.kid ? header.kid : undefined
  const jwk = selectJwk(Array.isArray(jwks?.keys) ? jwks.keys : [], kid, alg)
  if (!jwk) {
    return { ok: false, status: 401, reason: 'unknown_signing_key' }
  }

  let verified = false
  try {
    const publicKey = createPublicKey({ key: jwk, format: 'jwk' })
    const signingInput = Buffer.from(`${headerPart}.${payloadPart}`, 'ascii')
    const sigBuf = Buffer.from(sigPart, 'base64url')
    if (alg === 'RS256') {
      verified = cryptoVerify('RSA-SHA256', signingInput, publicKey, sigBuf)
    } else {
      verified = cryptoVerify('sha256', signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, sigBuf)
    }
  } catch {
    verified = false
  }
  if (!verified) {
    return { ok: false, status: 401, reason: 'invalid_signature' }
  }

  // Standard OIDC claims
  const iss = typeof payload.iss === 'string' ? payload.iss.replace(/\/+$/, '') : ''
  const expectedIss = opts.expectedIssuer.replace(/\/+$/, '')
  if (!iss || iss !== expectedIss) {
    return { ok: false, status: 401, reason: 'invalid_issuer' }
  }

  const aud = payload.aud
  let audOk = false
  if (typeof aud === 'string') {
    audOk = aud === opts.clientId
  } else if (Array.isArray(aud) && aud.every((a) => typeof a === 'string')) {
    audOk = aud.includes(opts.clientId)
    if (audOk && aud.length > 1 && payload.azp !== undefined && payload.azp !== opts.clientId) {
      audOk = false
    }
  }
  if (!audOk) {
    return { ok: false, status: 401, reason: 'invalid_audience' }
  }

  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || opts.nowSec >= payload.exp + CLOCK_SKEW_SEC) {
    return { ok: false, status: 401, reason: 'token_expired' }
  }

  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || opts.nowSec + CLOCK_SKEW_SEC < payload.nbf) {
      return { ok: false, status: 401, reason: 'token_not_yet_valid' }
    }
  }

  if (typeof payload.nonce !== 'string' || !safeStrEqual(payload.nonce, opts.expectedNonce)) {
    return { ok: false, status: 401, reason: 'invalid_nonce' }
  }

  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : ''
  if (!sub || sub.length > 255) {
    return { ok: false, status: 401, reason: 'missing_subject' }
  }

  // Email verification & domain policy
  if (payload.email_verified !== true) {
    const emailRaw = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : undefined
    return { ok: false, status: 403, reason: 'email_not_verified', email: emailRaw }
  }

  let email: string | null = null
  try {
    email = normalizeEmail(typeof payload.email === 'string' ? payload.email : null)
  } catch {
    email = null
  }
  if (!email) {
    return { ok: false, status: 401, reason: 'missing_email' }
  }

  if (opts.allowedDomains.length > 0) {
    const domain = email.split('@')[1]?.toLowerCase() ?? ''
    if (!opts.allowedDomains.includes(domain)) {
      return { ok: false, status: 403, reason: 'domain_not_allowed', email }
    }
  }

  const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim().slice(0, 80) : null
  const preferredUsername =
    typeof payload.preferred_username === 'string' && payload.preferred_username.trim()
      ? payload.preferred_username.trim()
      : null

  return {
    ok: true,
    claims: { iss, sub, email, name, preferredUsername },
  }
}

// ---------------------------------------------------------------------------
// Complete Callback: state check -> token exchange -> JWKS verify -> link/JIT
// ---------------------------------------------------------------------------

export interface OidcCallbackResult {
  member: MemberRow
  provisioned: boolean
}

export async function completeOidcCallback(
  ctx: Ctx,
  params: { code: string | null; state: string | null; error?: string | null; errorDescription?: string | null },
  fetchImpl: FetchLike = fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OidcCallbackResult> {
  const cfg = assertSsoActive(ctx)

  if (params.error) {
    auditSsoLoginFailure(ctx, 'idp_error', { issuer: cfg.issuer, idpError: params.error.slice(0, 100) })
    throw new HttpError(401, 'sso_idp_error', 'Identity provider rejected the sign-in request')
  }

  const state = params.state?.trim() ?? ''
  const code = params.code?.trim() ?? ''
  if (!state || !code) {
    auditSsoLoginFailure(ctx, 'missing_code_or_state', { issuer: cfg.issuer })
    throw new HttpError(401, 'sso_invalid_callback', 'Missing authorization code or state')
  }

  const map = txMap(ctx)
  const nowMs = ctx.now().getTime()
  purgeExpiredTx(map, nowMs)
  const tx = map.get(state)
  // Single-use: always delete immediately upon lookup.
  if (tx) map.delete(state)
  if (!tx) {
    auditSsoLoginFailure(ctx, 'invalid_state', { issuer: cfg.issuer })
    throw new HttpError(401, 'sso_invalid_state', 'Sign-in state is invalid or expired')
  }

  const discovery = await fetchOidcDiscovery(cfg.issuer, fetchImpl)

  // Exchange authorization code + PKCE code_verifier at token_endpoint
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: tx.redirectUri,
    client_id: cfg.clientId,
    code_verifier: tx.codeVerifier,
  })
  if (cfg.clientSecretEnc) {
    const keyEnv = ctx.config.encryptionKey ? { ...env, WOODSTACK_ENCRYPTION_KEY: ctx.config.encryptionKey } : env
    const secret = decryptSecret(cfg.clientSecretEnc, keyEnv)
    if (!secret) {
      auditSsoLoginFailure(ctx, 'client_secret_decrypt_failed', { issuer: cfg.issuer })
      throw new HttpError(500, 'sso_config_error', 'Could not decrypt SSO client secret')
    }
    form.set('client_secret', secret)
  }

  const tokenRes = await fetchImpl(discovery.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  })
  if (!tokenRes.ok) {
    auditSsoLoginFailure(ctx, 'token_exchange_failed', { issuer: cfg.issuer, status: tokenRes.status })
    throw new HttpError(401, 'sso_token_exchange_failed', 'Failed to exchange authorization code with identity provider')
  }
  const tokenBody = (await tokenRes.json()) as { id_token?: unknown }
  const idToken = typeof tokenBody?.id_token === 'string' ? tokenBody.id_token : ''
  if (!idToken) {
    auditSsoLoginFailure(ctx, 'missing_id_token', { issuer: cfg.issuer })
    throw new HttpError(401, 'sso_missing_id_token', 'Identity provider did not return an ID token')
  }

  // Fetch JWKS and verify signature + claims
  const jwksRes = await fetchImpl(discovery.jwks_uri, { headers: { accept: 'application/json' } })
  if (!jwksRes.ok) {
    auditSsoLoginFailure(ctx, 'jwks_fetch_failed', { issuer: cfg.issuer, status: jwksRes.status })
    throw new HttpError(502, 'sso_jwks_failed', 'Failed to fetch identity provider signing keys')
  }
  const jwks = (await jwksRes.json()) as { keys: JwkKey[] }

  const verified = verifyIdToken(idToken, jwks, {
    expectedIssuer: discovery.issuer,
    clientId: cfg.clientId,
    expectedNonce: tx.nonce,
    allowedDomains: cfg.allowedDomains,
    nowSec: Math.floor(nowMs / 1000),
  })
  if (!verified.ok) {
    auditSsoLoginFailure(ctx, verified.reason, { issuer: cfg.issuer, ...(verified.email ? { email: verified.email } : {}) })
    throw new HttpError(verified.status, `sso_${verified.reason}`, `SSO sign-in rejected (${verified.reason})`)
  }

  const { claims } = verified
  const now = nowIso(ctx)

  // 1) Look up existing (provider_issuer, subject) link
  const existingIdentity = ctx.db.get<SsoIdentityRow>(
    'SELECT * FROM sso_identities WHERE workspace_id = ? AND provider_issuer = ? AND subject = ?',
    [ctx.workspaceId, claims.iss, claims.sub],
  )
  if (existingIdentity) {
    const member = getMember(ctx, existingIdentity.member_id)
    if (!member || member.deactivated_at || member.status === 'suspended') {
      auditSsoLoginFailure(ctx, 'account_suspended', { issuer: claims.iss, email: claims.email })
      throw new HttpError(403, 'sso_account_suspended', 'Your Woodstack account is suspended or deactivated')
    }
    ctx.db.run('UPDATE sso_identities SET email = ?, last_login_at = ? WHERE id = ?', [claims.email, now, existingIdentity.id])
    auditSsoLoginSuccess(ctx, member, { issuer: claims.iss, subject: claims.sub, email: claims.email, provisioned: false })
    return { member, provisioned: false }
  }

  // 2) Link by verified email if an active member already exists
  const byEmail = findMemberByEmail(ctx, claims.email)
  if (byEmail) {
    if (byEmail.deactivated_at || byEmail.status === 'suspended') {
      auditSsoLoginFailure(ctx, 'account_suspended', { issuer: claims.iss, email: claims.email })
      throw new HttpError(403, 'sso_account_suspended', 'Your Woodstack account is suspended or deactivated')
    }
    ctx.db.run(
      'INSERT INTO sso_identities (id, workspace_id, provider_issuer, subject, member_id, email, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [newId('si'), ctx.workspaceId, claims.iss, claims.sub, byEmail.id, claims.email, now, now],
    )
    auditSsoLoginSuccess(ctx, byEmail, { issuer: claims.iss, subject: claims.sub, email: claims.email, provisioned: false })
    return { member: byEmail, provisioned: false }
  }

  // 3) Optional JIT provisioning (uses configured defaultRole: 'member' or 'viewer', NEVER 'admin')
  if (!cfg.jitProvisioning) {
    auditSsoLoginFailure(ctx, 'jit_disabled', { issuer: claims.iss, email: claims.email })
    throw new HttpError(403, 'sso_jit_disabled', 'No Woodstack account exists for this email and automatic provisioning is disabled')
  }

  const displayName = claims.name || claims.email.split('@')[0]
  const desiredHandle = claims.preferredUsername ? claims.preferredUsername.split('@')[0] : claims.email.split('@')[0]
  const provisionedRole: SsoDefaultRole = cfg.defaultRole === 'viewer' ? 'viewer' : 'member'
  const member = ctx.db.tx(() => {
    const created = createMember(ctx, {
      displayName,
      username: uniqueUsername(ctx, desiredHandle),
      email: claims.email,
      role: provisionedRole,
    })
    ctx.db.run(
      'INSERT INTO sso_identities (id, workspace_id, provider_issuer, subject, member_id, email, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [newId('si'), ctx.workspaceId, claims.iss, claims.sub, created.id, claims.email, now, now],
    )
    return created
  })

  auditSsoLoginSuccess(ctx, member, { issuer: claims.iss, subject: claims.sub, email: claims.email, provisioned: true })
  return { member, provisioned: true }
}
