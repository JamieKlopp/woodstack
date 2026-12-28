/**
 * Where the Woodstack server lives, and how the native apps authenticate with it.
 *
 * In a normal browser the client is served by the Woodstack server itself, so every URL stays relative
 * (href()) and the session cookie does the work. Nothing here changes that.
 *
 * Inside the native iOS/Android shells the client is bundled into the app and loaded from
 * capacitor://localhost (iOS) or https://localhost (Android). Requests therefore go to the active
 * server address, and authenticate with a per-workspace Bearer session token, because cookies set by
 * a remote server are not reliably kept for those cross-origin WebView origins.
 */

export const SERVER_URL_KEY = 'waypoint.serverUrl'
export const SESSION_TOKEN_KEY = 'waypoint.sessionToken'
export const WORKSPACE_TOKENS_KEY = 'woodstack.workspaceTokens'

type Listener = () => void

let nativeOverride: boolean | null = null
let serverUrl = ''
let sessionToken = ''
let workspaceTokens: Record<string, string> = {}
let loaded = false
const listeners = new Set<Listener>()

function detectNative(): boolean {
  if (nativeOverride !== null) return nativeOverride
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor
  try {
    return !!cap?.isNativePlatform?.()
  } catch {
    return false
  }
}

/** True inside the Capacitor iOS or Android shell. */
export function isNativeApp(): boolean {
  return detectNative()
}

/** Test hook. Pass null to go back to auto-detection. */
export function setNativeAppForTests(value: boolean | null): void {
  nativeOverride = value
}

/** Test hook. Resets in-memory server/token state so unit tests start clean. */
export function resetServerStateForTests(): void {
  serverUrl = ''
  sessionToken = ''
  workspaceTokens = {}
  loaded = false
}

export class ServerUrlError extends Error {}

/**
 * Normalizes what a person types into a server address: adds https:// when no scheme is given,
 * drops trailing slashes, query strings, and fragments, and keeps a sub-path if there is one.
 * Returns the address without a trailing slash, e.g. "https://boards.example.com" or "http://10.0.0.5:3000/woodstack".
 */
export function normalizeServerUrl(input: string): string {
  let value = (input ?? '').trim()
  if (!value) throw new ServerUrlError('Enter your Woodstack server address')
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[^:/]+:\d+/.test(value)) {
      throw new ServerUrlError('Use an http:// or https:// address')
    }
    value = 'https://' + value
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ServerUrlError('That server address is not valid')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ServerUrlError('Use an http:// or https:// address')
  if (!url.hostname) throw new ServerUrlError('That server address is missing a host name')
  if (url.username || url.password) throw new ServerUrlError('Leave the username and password out of the server address')
  const path = url.pathname.replace(/\/+$/, '')
  return url.origin + path
}

/** Joins the configured server (native) or the page base path (web) with an app-relative path. */
function joinServer(path: string): string {
  const clean = path.replace(/^\//, '')
  if (isNativeApp() && serverUrl) return serverUrl + '/' + clean
  return clean
}

export function getServerUrl(): string {
  return serverUrl
}

export function getSessionToken(): string {
  return sessionToken
}

/** Returns the stored Bearer session token for a specific workspace URL (if any). */
export function getWorkspaceSessionToken(url: string): string {
  try {
    const normalized = normalizeServerUrl(url)
    return workspaceTokens[normalized] ?? ''
  } catch {
    return ''
  }
}

export function needsServerSetup(): boolean {
  return isNativeApp() && !serverUrl
}

export function onServerChange(fn: Listener): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function emit(): void {
  for (const fn of listeners) fn()
}

export async function prefGet(key: string): Promise<string | null> {
  if (isNativeApp()) {
    try {
      const { Preferences } = await import('@capacitor/preferences').catch(() => { throw new Error('preferences unavailable') })
      const { value } = await Preferences.get({ key })
      if (value) return value
    } catch {
      /* fall back to localStorage */
    }
  }
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export async function prefSet(key: string, value: string | null): Promise<void> {
  if (isNativeApp()) {
    try {
      const { Preferences } = await import('@capacitor/preferences').catch(() => { throw new Error('preferences unavailable') })
      if (value === null) await Preferences.remove({ key })
      else await Preferences.set({ key, value })
    } catch {
      /* fall back to localStorage */
    }
  }
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    /* private mode */
  }
}

function parseTokenMap(raw: string | null): Record<string, string> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const clean: Record<string, string> = {}
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof val !== 'string' || !val) continue
      try {
        clean[normalizeServerUrl(key)] = val
      } catch {
        /* ignore malformed keys */
      }
    }
    return clean
  } catch {
    return {}
  }
}

async function persistTokenMap(): Promise<void> {
  const keys = Object.keys(workspaceTokens)
  await prefSet(WORKSPACE_TOKENS_KEY, keys.length > 0 ? JSON.stringify(workspaceTokens) : null)
}

/** Loads the saved server address and per-workspace session tokens. Call once before the app renders. */
export async function loadServerSettings(): Promise<void> {
  if (loaded) return
  loaded = true
  if (!isNativeApp()) return
  workspaceTokens = parseTokenMap(await prefGet(WORKSPACE_TOKENS_KEY))
  const saved = await prefGet(SERVER_URL_KEY)
  if (saved) {
    try {
      serverUrl = normalizeServerUrl(saved)
    } catch {
      serverUrl = ''
    }
  }
  const legacyToken = (await prefGet(SESSION_TOKEN_KEY)) ?? ''
  if (serverUrl) {
    if (workspaceTokens[serverUrl]) {
      sessionToken = workspaceTokens[serverUrl]
    } else if (legacyToken) {
      workspaceTokens[serverUrl] = legacyToken
      sessionToken = legacyToken
      await persistTokenMap()
    } else {
      sessionToken = ''
    }
  } else {
    sessionToken = ''
  }
}

/**
 * Switches the active server URL and swaps in ONLY that workspace's isolated session token
 * (never carrying over a token from the previous server).
 */
export async function setServerUrl(value: string): Promise<string> {
  const normalized = normalizeServerUrl(value)
  if (normalized !== serverUrl) {
    sessionToken = workspaceTokens[normalized] ?? ''
    await prefSet(SESSION_TOKEN_KEY, sessionToken || null)
  }
  serverUrl = normalized
  await prefSet(SERVER_URL_KEY, normalized)
  emit()
  return normalized
}

export async function clearServerUrl(): Promise<void> {
  serverUrl = ''
  sessionToken = ''
  await prefSet(SERVER_URL_KEY, null)
  await prefSet(SESSION_TOKEN_KEY, null)
  emit()
}

export async function setSessionToken(token: string | null): Promise<void> {
  const next = token ?? ''
  sessionToken = next
  await prefSet(SESSION_TOKEN_KEY, next || null)
  if (serverUrl) {
    if (next) workspaceTokens[serverUrl] = next
    else delete workspaceTokens[serverUrl]
    await persistTokenMap()
  }
}

/** Permanently purges the stored Bearer token for a removed workspace. */
export async function purgeWorkspaceToken(url: string): Promise<void> {
  let normalized: string
  try {
    normalized = normalizeServerUrl(url)
  } catch {
    return
  }
  delete workspaceTokens[normalized]
  await persistTokenMap()
  if (serverUrl === normalized) {
    sessionToken = ''
    await prefSet(SESSION_TOKEN_KEY, null)
  }
}

export interface ProbeResult {
  ok: boolean
  message: string
  version?: string
  app?: string
}

/** Checks that an address answers like a Woodstack server (GET /healthz returns {"ok":true}). */
export async function probeServer(address: string, timeoutMs = 8000): Promise<ProbeResult> {
  let base: string
  try {
    base = normalizeServerUrl(address)
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'That server address is not valid' }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(base + '/healthz', {
      method: 'GET',
      headers: { accept: 'application/json' },
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!res.ok) return { ok: false, message: 'That address answered, but not like a Woodstack server (HTTP ' + res.status + ')' }
    let data: Record<string, unknown> | null = null
    try {
      const parsed: unknown = await res.json()
      data = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
    } catch {
      data = null
    }
    if (!data || data.ok !== true) return { ok: false, message: 'That address answered, but it does not look like a Woodstack server' }
    return {
      ok: true,
      message: 'Connected',
      version: typeof data.version === 'string' ? data.version : undefined,
      app: typeof data.app === 'string' ? data.app : undefined,
    }
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError'
    return {
      ok: false,
      message: aborted
        ? 'The server did not answer in time. Check the address and your connection.'
        : 'Could not reach that server. Check the address, that the server is running, and that it allows the mobile app (HTTPS is recommended).',
    }
  } finally {
    clearTimeout(timer)
  }
}

function webHref(path: string): string {
  const meta = typeof document !== 'undefined' ? document.querySelector('meta[name="waypoint-base"]')?.getAttribute('content') || '/' : '/'
  const base = !meta || meta.includes('%') ? '/' : meta.endsWith('/') ? meta : meta + '/'
  return base + path.replace(/^\//, '')
}

/** URL for an API call or server route such as "api/boards" or "login". Relative on the web. */
export function apiUrl(path: string): string {
  if (/^(https?:|data:|blob:)/i.test(path)) return path
  if (isNativeApp() && serverUrl) return joinServer(path)
  return webHref(path)
}

/** URL for a live connection. Woodstack streams updates over server-sent events; WebSocket URLs are derived the same way. */
export function wsUrl(path: string): string {
  const http = apiUrl(path)
  const absolute = /^https?:/i.test(http) ? http : new URL(http, typeof location !== 'undefined' ? location.origin : 'http://localhost').toString()
  return absolute.replace(/^http/i, 'ws')
}

function isProtectedAsset(url: string): boolean {
  const clean = url.replace(/^\//, '')
  return /^files\//.test(clean) || /^api\/boards\/[^/?#]+\/background/.test(clean) || /^api\/members\/[^/?#]+\/avatar-original/.test(clean)
}

/** Adds the session token to URLs that <img>, CSS backgrounds, iframes, and downloads load without headers. */
export function withAssetToken(url: string): string {
  if (!isNativeApp() || !sessionToken || !serverUrl) return url
  if (!url.startsWith(serverUrl + '/')) return url
  const rel = url.slice(serverUrl.length)
  if (!isProtectedAsset(rel)) return url
  return url + (url.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(sessionToken)
}

/** Absolute URL for a file or image served by Woodstack. On the web this is the same as the relative href. */
export function assetUrl(url: string, relative: string): string {
  if (!url) return url
  if (/^(https?:|data:|blob:)/i.test(relative)) return relative
  if (isNativeApp() && serverUrl) {
    // "relative" already includes the web base path, which is "/" inside the bundled app.
    return withAssetToken(serverUrl + '/' + relative.replace(/^\//, ''))
  }
  return relative
}

/** Adds native auth headers to a fetch. No-op on the web. */
export function applyNativeAuth(headers: Headers): void {
  if (isNativeApp() && sessionToken && !headers.has('authorization')) headers.set('authorization', 'Bearer ' + sessionToken)
}

/** Fetch credentials mode: cookies on the web, none in the native apps (they use the Bearer token). */
export function fetchCredentials(): RequestCredentials {
  return isNativeApp() ? 'omit' : 'same-origin'
}

/** Live-update stream URL. EventSource cannot send headers, so native apps pass the token in the query. */
export function eventsUrl(): string {
  const url = apiUrl('api/events')
  if (isNativeApp() && sessionToken) return url + (url.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(sessionToken)
  return url
}

/** The server's public origin for links meant to be shared (invite links). */
export function shareOrigin(): string {
  if (isNativeApp() && serverUrl) return serverUrl
  return typeof location !== 'undefined' ? location.origin : ''
}
