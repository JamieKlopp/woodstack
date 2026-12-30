import path from 'node:path'
import type { AuthMode } from '../shared/types'

export interface Config {
  host: string
  port: number
  dataDir: string
  dbPath: string
  uploadsDir: string
  publicDir: string
  basePath: string
  authMode: AuthMode
  passwordHash: string | null
  password: string | null
  sessionDays: number
  /** Extra browser origins allowed to call the API cross-origin (the native app origins are always allowed). */
  corsOrigins: string[]
  cookieSecure: 'auto' | boolean
  trustProxy: boolean
  maxUploadMb: number
  seed: 'sample' | 'none'
  workspaceName: string
  allowSelfSignup: boolean
  dueSoonHours: number
  dueJobMinutes: number
  headerAuth: {
    userHeader: string
    nameHeader: string | null
    emailHeader: string | null
    trustedProxies: string[]
    autoProvision: boolean
    admins: string[]
  }
  loginRateLimit: { attempts: number; windowMinutes: number }
  version: string
  /** Public base URL of this server (WOODSTACK_PUBLIC_URL / WAYPOINT_PUBLIC_URL), used in OpenAPI and connector discovery. */
  publicUrl: string | null
  /** Per-tenant encryption key (WOODSTACK_ENCRYPTION_KEY / WAYPOINT_ENCRYPTION_KEY) for saved secrets at rest. */
  encryptionKey: string | null
  /** Commercial Enterprise feature gate for OIDC SSO (WOODSTACK_SSO_ENABLED / WAYPOINT_SSO_ENABLED). */
  ssoEnabled: boolean
  /** Optional Trello API key (WOODSTACK_TRELLO_API_KEY) enabling 1-click OAuth redirect import from Trello. */
  trelloApiKey: string | null
  /** API/MCP rate limits (WOODSTACK_RATE_*). See docs/RATE-LIMITS.md. */
  rateLimits: RateLimitConfig
  jira: {
    baseUrl: string | null
    email: string | null
    apiToken: string | null
    webhookSecret: string | null
    /** "basic" (Cloud email + token), "bearer" (Data Center PAT or an OAuth access token), or "oauth" (bearer until 3LO is wired). */
    auth: 'basic' | 'bearer' | 'oauth'
    apiVersion: '2' | '3'
  }
}

export interface RateLimitConfig {
  /** WOODSTACK_RATE_LIMITS=off disables every new limit (self-hosters). */
  enabled: boolean
  /** Per agent token, REST + MCP combined: sustained requests per minute. */
  tokenPerMinute: number
  /** Per agent token: token-bucket burst capacity. */
  tokenBurst: number
  /** Per agent token: sustained writes per minute. */
  tokenWritesPerMinute: number
  /** Per agent token: write-bucket burst capacity (at least the bulk card cap so one max bulk call fits). */
  tokenWriteBurst: number
  sessionPerMinute: number
  workspacePerMinute: number
  workspaceWritesPerMinute: number
  bulkMaxCards: number
  ssePerToken: number
  ssePerWorkspace: number
  webhooksPerBoard: number
}

function positive(v: string | undefined, fallback: number): number {
  const n = num(v, fallback)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function loadRateLimitConfig(env: NodeJS.ProcessEnv): RateLimitConfig {
  const limitsRaw = (envGet(env, 'RATE_LIMITS') ?? 'on').trim().toLowerCase()
  const tokenWritesPerMinute = positive(envGet(env, 'RATE_TOKEN_WRITES_PER_MIN'), 60)
  const bulkMaxCards = Math.max(1, Math.floor(positive(envGet(env, 'RATE_BULK_MAX_CARDS'), 100)))
  return {
    enabled: !['off', '0', 'false', 'no', 'disabled'].includes(limitsRaw),
    tokenPerMinute: positive(envGet(env, 'RATE_TOKEN_PER_MIN'), 120),
    tokenBurst: positive(envGet(env, 'RATE_TOKEN_BURST'), 60),
    tokenWritesPerMinute,
    tokenWriteBurst: positive(envGet(env, 'RATE_TOKEN_WRITE_BURST'), Math.max(tokenWritesPerMinute, bulkMaxCards)),
    sessionPerMinute: positive(envGet(env, 'RATE_SESSION_PER_MIN'), 300),
    workspacePerMinute: positive(envGet(env, 'RATE_WORKSPACE_PER_MIN'), 1200),
    workspaceWritesPerMinute: positive(envGet(env, 'RATE_WORKSPACE_WRITES_PER_MIN'), 600),
    bulkMaxCards,
    ssePerToken: Math.floor(positive(envGet(env, 'RATE_SSE_PER_TOKEN'), 10)),
    ssePerWorkspace: Math.floor(positive(envGet(env, 'RATE_SSE_PER_WORKSPACE'), 200)),
    webhooksPerBoard: Math.floor(positive(envGet(env, 'RATE_WEBHOOKS_PER_BOARD'), 25)),
  }
}

function bool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === '') return fallback
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())
}

function num(v: string | undefined, fallback: number): number {
  if (v === undefined || v === '') return fallback
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function jiraConfig(env: NodeJS.ProcessEnv): Config['jira'] {
  const base = (env.JIRA_BASE_URL ?? '').trim().replace(/\/+$/, '')
  const authRaw = (env.JIRA_AUTH ?? '').trim().toLowerCase()
  const email = env.JIRA_EMAIL?.trim() || null
  const apiToken = env.JIRA_API_TOKEN?.trim() || null
  const auth = authRaw === 'bearer' || authRaw === 'oauth' ? authRaw : email ? 'basic' : 'bearer'
  const version = env.JIRA_API_VERSION === '2' ? '2' : '3'
  return {
    baseUrl: base || null,
    email,
    apiToken,
    webhookSecret: env.JIRA_WEBHOOK_SECRET?.trim() || null,
    auth,
    apiVersion: version,
  }
}

export function jiraConfigured(cfg: Config): boolean {
  return !!(cfg.jira.baseUrl && cfg.jira.apiToken && (cfg.jira.auth !== 'basic' || cfg.jira.email))
}

function list(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

export function normalizeBasePath(raw: string | undefined): string {
  let p = (raw ?? '/').trim()
  if (!p.startsWith('/')) p = '/' + p
  if (!p.endsWith('/')) p = p + '/'
  return p.replace(/\/{2,}/g, '/')
}

/** Reads WOODSTACK_<suffix> first, falling back to WAYPOINT_<suffix> for backward compatibility. */
export function envGet(env: NodeJS.ProcessEnv, suffix: string): string | undefined {
  const w = env[`WOODSTACK_${suffix}`]
  if (w !== undefined && w !== '') return w
  return env[`WAYPOINT_${suffix}`]
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const dataDir = path.resolve(envGet(env, 'DATA_DIR') ?? './data')
  const cookieSecureRaw = (envGet(env, 'COOKIE_SECURE') ?? 'auto').toLowerCase()
  const authMode = (envGet(env, 'AUTH_MODE') ?? 'password').toLowerCase() === 'header' ? 'header' : 'password'
  const cfg: Config = {
    host: envGet(env, 'HOST') ?? '0.0.0.0',
    port: num(envGet(env, 'PORT') ?? env.PORT, 3000),
    dataDir,
    // WAYPOINT_DB_PATH lets an existing install keep its database file name. Relative paths resolve inside the data directory.
    dbPath: envGet(env, 'DB_PATH')?.trim() ? path.resolve(dataDir, envGet(env, 'DB_PATH')!.trim()) : path.join(dataDir, 'waypoint.db'),
    uploadsDir: path.join(dataDir, 'uploads'),
    publicDir: path.resolve(envGet(env, 'PUBLIC_DIR') ?? path.join(process.cwd(), 'dist', 'public')),
    basePath: normalizeBasePath(envGet(env, 'BASE_PATH')),
    authMode,
    passwordHash: envGet(env, 'PASSWORD_HASH')?.trim() || null,
    password: envGet(env, 'PASSWORD') || null,
    sessionDays: num(envGet(env, 'SESSION_DAYS'), 30),
    corsOrigins: list(envGet(env, 'CORS_ORIGINS')).map((o) => o.replace(/\/+$/, '')),
    cookieSecure: cookieSecureRaw === 'auto' ? 'auto' : bool(cookieSecureRaw, false),
    // Trust X-Real-IP / X-Forwarded-For from a reverse proxy (e.g. Caddy). WOODSTACK_/WAYPOINT_ win over plain TRUST_PROXY.
    trustProxy: bool(envGet(env, 'TRUST_PROXY') ?? env.TRUST_PROXY, false),
    maxUploadMb: num(envGet(env, 'MAX_UPLOAD_MB'), 50),
    seed: (envGet(env, 'SEED') ?? 'sample').toLowerCase() === 'none' ? 'none' : 'sample',
    workspaceName: envGet(env, 'WORKSPACE_NAME') ?? 'Woodstack Workspace',
    allowSelfSignup: bool(envGet(env, 'ALLOW_SELF_SIGNUP'), true),
    dueSoonHours: num(envGet(env, 'DUE_SOON_HOURS'), 24),
    dueJobMinutes: num(envGet(env, 'DUE_JOB_MINUTES'), 5),
    headerAuth: {
      userHeader: (envGet(env, 'AUTH_HEADER') ?? 'x-forwarded-user').toLowerCase(),
      nameHeader: envGet(env, 'AUTH_NAME_HEADER')?.toLowerCase() || null,
      emailHeader: envGet(env, 'AUTH_EMAIL_HEADER')?.toLowerCase() || null,
      trustedProxies: list(envGet(env, 'TRUSTED_PROXIES') ?? '127.0.0.1,::1'),
      autoProvision: bool(envGet(env, 'AUTO_PROVISION'), true),
      admins: list(envGet(env, 'ADMINS')).map((s) => s.toLowerCase()),
    },
    loginRateLimit: {
      attempts: num(envGet(env, 'LOGIN_ATTEMPTS'), 10),
      windowMinutes: num(envGet(env, 'LOGIN_WINDOW_MINUTES'), 15),
    },
    version: envGet(env, 'VERSION') ?? '0.1.0',
    publicUrl: envGet(env, 'PUBLIC_URL')?.trim().replace(/\/+$/, '') || null,
    encryptionKey: envGet(env, 'ENCRYPTION_KEY')?.trim() || null,
    ssoEnabled: bool(envGet(env, 'SSO_ENABLED'), false),
    trelloApiKey: envGet(env, 'TRELLO_API_KEY')?.trim() || null,
    jira: jiraConfig(env),
    rateLimits: loadRateLimitConfig(env),
    ...overrides,
  }
  return cfg
}

export function assertConfigUsable(cfg: Config): void {
  if (cfg.authMode === 'password' && !cfg.passwordHash && !cfg.password) {
    throw new Error(
      [
        'No site password is configured, so Woodstack will not start.',
        'Set WOODSTACK_PASSWORD_HASH (recommended) or WOODSTACK_PASSWORD (WAYPOINT_* also supported) in the environment or in a .env file.',
        'Generate a hash with:  npm run hash-password   (or: node dist/server.mjs hash-password)',
      ].join('\n'),
    )
  }
}
