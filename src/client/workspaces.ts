/**
 * Multi-workspace registry for the native mobile apps (iOS & Android).
 *
 * Each Woodstack server (Woodstack Cloud *.woodstack.ai or self-hosted) has its own isolated
 * SQLite database and session token. This registry keeps a Slack-style list of saved servers,
 * migrates any legacy single server URL seamlessly, and guarantees that switching or removing a
 * workspace isolates or purges its credentials cleanly.
 */

import {
  clearServerUrl,
  getServerUrl,
  isNativeApp,
  normalizeServerUrl,
  prefGet,
  prefSet,
  probeServer,
  purgeWorkspaceToken,
  SERVER_URL_KEY,
  setServerUrl,
} from './serverUrl'

export const WORKSPACES_KEY = 'woodstack.workspaces'
export const ACTIVE_WORKSPACE_KEY = 'woodstack.activeWorkspaceId'
const LAST_USER_PREFIX = 'woodstack.lastUser.'

export interface WorkspaceEntry {
  /** Normalized origin + optional base path without trailing slash (e.g. "https://hq.woodstack.ai"). */
  id: string
  /** Same normalized URL. */
  url: string
  /** Friendly workspace display name (from server branding instanceLabel or hostname fallback). */
  name: string
  /** Optional absolute URL to the workspace's enterprise logo. */
  logoUrl?: string | null
  /** Deterministic accent hex color for the Slack-style workspace avatar badge. */
  accent: string
  /** ISO timestamp of when this workspace was last activated. */
  lastUsedAt: string
}

const WORKSPACE_ACCENTS = [
  '#F43F5E', // Coral-Rose
  '#F97316', // International Orange
  '#EAB308', // Signal Amber
  '#10B981', // Emerald
  '#06B6D4', // Cyan
  '#3B82F6', // Cobalt
  '#6366F1', // Indigo
  '#8B5CF6', // Violet
] as const

const SHORT_ACRONYMS = new Set(['hq', 'ai', 'io', 'it', 'ops', 'qa', 'hr', 'pr', 'uk', 'us', 'eu', 'dev', 'api', 'sre'])

type Listener = () => void

let workspaces: WorkspaceEntry[] = []
let loaded = false
const listeners = new Set<Listener>()

export function onWorkspacesChange(fn: Listener): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function emit(): void {
  for (const fn of listeners) fn()
}

export function resetWorkspacesForTests(): void {
  workspaces = []
  loaded = false
}

/** Deterministic accent color from the Woodstack palette based on workspace URL. */
export function workspaceAccentColor(url: string): string {
  let hash = 0
  for (let i = 0; i < url.length; i++) {
    hash = (hash * 31 + url.charCodeAt(i)) >>> 0
  }
  return WORKSPACE_ACCENTS[hash % WORKSPACE_ACCENTS.length]
}

/** Derives a crisp, human-friendly workspace name from a normalized server URL. */
export function deriveWorkspaceName(url: string): string {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    if (host.endsWith('.woodstack.ai')) {
      const sub = host.slice(0, -'.woodstack.ai'.length)
      if (sub) {
        return sub
          .split(/[-_.]+/)
          .filter(Boolean)
          .map((part) => (SHORT_ACRONYMS.has(part) ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)))
          .join(' ')
      }
    }
    return parsed.host + (parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '')
  } catch {
    return url
  }
}

/** One- or two-letter uppercase initials for the workspace avatar badge. */
export function workspaceInitials(name: string): string {
  const cleaned = name.trim()
  if (!cleaned) return 'W'
  const words = cleaned.split(/[\s._-]+/).filter(Boolean)
  if (words.length >= 2) {
    return (words[0][0] + words[1][0]).toUpperCase()
  }
  return cleaned.slice(0, 2).toUpperCase()
}

function resolveLogoUrl(baseUrl: string, rawLogo: string | null | undefined): string | null {
  if (!rawLogo || typeof rawLogo !== 'string') return null
  const trimmed = rawLogo.trim()
  if (!trimmed) return null
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  return baseUrl + '/' + trimmed.replace(/^\//, '')
}

/** Fetches public workspace branding (/api/branding) to populate the workspace name and logo. */
export async function fetchWorkspaceMeta(
  baseUrl: string,
  timeoutMs = 4500,
): Promise<{ name: string; logoUrl: string | null }> {
  const fallbackName = deriveWorkspaceName(baseUrl)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(baseUrl + '/api/branding', {
      method: 'GET',
      headers: { accept: 'application/json' },
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!res.ok) return { name: fallbackName, logoUrl: null }
    const data = (await res.json()) as { instanceLabel?: unknown; instanceLogoUrl?: unknown } | null
    const label = typeof data?.instanceLabel === 'string' && data.instanceLabel.trim() ? data.instanceLabel.trim() : fallbackName
    const logoUrl = resolveLogoUrl(baseUrl, typeof data?.instanceLogoUrl === 'string' ? data.instanceLogoUrl : null)
    return { name: label, logoUrl }
  } catch {
    return { name: fallbackName, logoUrl: null }
  } finally {
    clearTimeout(timer)
  }
}

function parseWorkspaceList(raw: string | null): WorkspaceEntry[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const byId = new Map<string, WorkspaceEntry>()
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      const rawUrl = typeof row.url === 'string' ? row.url : typeof row.id === 'string' ? row.id : ''
      if (!rawUrl) continue
      let id: string
      try {
        id = normalizeServerUrl(rawUrl)
      } catch {
        continue
      }
      const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : deriveWorkspaceName(id)
      const logoUrl = typeof row.logoUrl === 'string' && row.logoUrl.trim() ? row.logoUrl.trim() : null
      const accent = typeof row.accent === 'string' && /^#[0-9a-f]{3,8}$/i.test(row.accent) ? row.accent : workspaceAccentColor(id)
      const lastUsedAt = typeof row.lastUsedAt === 'string' && row.lastUsedAt ? row.lastUsedAt : new Date().toISOString()
      byId.set(id, { id, url: id, name, logoUrl, accent, lastUsedAt })
    }
    return [...byId.values()]
  } catch {
    return []
  }
}

async function persistWorkspaces(): Promise<void> {
  await prefSet(WORKSPACES_KEY, workspaces.length > 0 ? JSON.stringify(workspaces) : null)
}

function sortByRecent(list: WorkspaceEntry[]): WorkspaceEntry[] {
  return [...list].sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))
}

/** Loads saved workspaces and migrates any legacy single server URL into the list. */
export async function loadWorkspaces(): Promise<WorkspaceEntry[]> {
  if (loaded) return getWorkspaces()
  loaded = true
  if (!isNativeApp()) return []

  workspaces = parseWorkspaceList(await prefGet(WORKSPACES_KEY))
  let dirty = false

  // Migrate legacy single serverUrl seamlessly if present.
  let currentUrl = getServerUrl()
  if (!currentUrl) {
    const legacy = await prefGet(SERVER_URL_KEY)
    if (legacy) {
      try {
        currentUrl = normalizeServerUrl(legacy)
      } catch {
        currentUrl = ''
      }
    }
  }

  if (currentUrl && !workspaces.some((w) => w.id === currentUrl)) {
    workspaces.push({
      id: currentUrl,
      url: currentUrl,
      name: deriveWorkspaceName(currentUrl),
      logoUrl: null,
      accent: workspaceAccentColor(currentUrl),
      lastUsedAt: new Date().toISOString(),
    })
    dirty = true
  }

  const savedActive = await prefGet(ACTIVE_WORKSPACE_KEY)
  if (!currentUrl && savedActive) {
    const match = workspaces.find((w) => w.id === savedActive) ?? workspaces[0]
    if (match) {
      await setServerUrl(match.id)
      currentUrl = match.id
    }
  } else if (currentUrl && savedActive !== currentUrl) {
    await prefSet(ACTIVE_WORKSPACE_KEY, currentUrl)
  }

  if (dirty) await persistWorkspaces()
  emit()
  return getWorkspaces()
}

export function getWorkspaces(): WorkspaceEntry[] {
  return sortByRecent(workspaces)
}

export function getActiveWorkspace(): WorkspaceEntry | null {
  const current = getServerUrl()
  if (!current) return null
  return workspaces.find((w) => w.id === current) ?? null
}

export type AddWorkspaceResult =
  | { ok: true; workspace: WorkspaceEntry }
  | { ok: false; message: string }

/**
 * Validates a server address via GET /healthz, fetches public branding, saves (or updates) it in
 * the workspace registry, and optionally activates it immediately.
 */
export async function addWorkspace(
  address: string,
  opts: { skipProbe?: boolean; activate?: boolean; name?: string; logoUrl?: string | null } = {},
): Promise<AddWorkspaceResult> {
  let normalized: string
  try {
    normalized = normalizeServerUrl(address)
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'That server address is not valid' }
  }

  if (!opts.skipProbe) {
    const probe = await probeServer(normalized)
    if (!probe.ok) return { ok: false, message: probe.message }
  }

  const existing = workspaces.find((w) => w.id === normalized)
  const meta = opts.name
    ? { name: opts.name.trim(), logoUrl: opts.logoUrl ?? existing?.logoUrl ?? null }
    : await fetchWorkspaceMeta(normalized)

  const now = new Date().toISOString()
  const entry: WorkspaceEntry = {
    id: normalized,
    url: normalized,
    name: meta.name || existing?.name || deriveWorkspaceName(normalized),
    logoUrl: meta.logoUrl ?? existing?.logoUrl ?? null,
    accent: existing?.accent ?? workspaceAccentColor(normalized),
    lastUsedAt: now,
  }

  if (existing) {
    workspaces = workspaces.map((w) => (w.id === normalized ? entry : w))
  } else {
    workspaces = [...workspaces, entry]
  }

  await persistWorkspaces()
  if (opts.activate !== false) {
    await prefSet(ACTIVE_WORKSPACE_KEY, normalized)
    await setServerUrl(normalized)
  }
  emit()
  return { ok: true, workspace: entry }
}

/**
 * Switches the active workspace to an existing (or newly provided) URL.
 * Calls setServerUrl(), which swaps in ONLY that workspace's isolated Bearer token.
 */
export async function switchWorkspace(idOrUrl: string): Promise<WorkspaceEntry | null> {
  let normalized: string
  try {
    normalized = normalizeServerUrl(idOrUrl)
  } catch {
    return null
  }
  const now = new Date().toISOString()
  const existing = workspaces.find((w) => w.id === normalized)
  const entry: WorkspaceEntry = existing
    ? { ...existing, lastUsedAt: now }
    : {
        id: normalized,
        url: normalized,
        name: deriveWorkspaceName(normalized),
        logoUrl: null,
        accent: workspaceAccentColor(normalized),
        lastUsedAt: now,
      }

  if (existing) {
    workspaces = workspaces.map((w) => (w.id === normalized ? entry : w))
  } else {
    workspaces = [...workspaces, entry]
  }

  await persistWorkspaces()
  await prefSet(ACTIVE_WORKSPACE_KEY, normalized)
  await setServerUrl(normalized)
  emit()
  return entry
}

/** Updates a saved workspace's display name or logo (e.g. after loading /api/branding). */
export async function updateWorkspaceMeta(
  idOrUrl: string,
  patch: { name?: string | null; logoUrl?: string | null },
): Promise<void> {
  let normalized: string
  try {
    normalized = normalizeServerUrl(idOrUrl)
  } catch {
    return
  }
  const existing = workspaces.find((w) => w.id === normalized)
  if (!existing) return
  const nextName = patch.name && patch.name.trim() ? patch.name.trim() : existing.name
  const nextLogo = patch.logoUrl !== undefined ? resolveLogoUrl(normalized, patch.logoUrl) : existing.logoUrl ?? null
  if (nextName === existing.name && nextLogo === (existing.logoUrl ?? null)) return
  workspaces = workspaces.map((w) => (w.id === normalized ? { ...w, name: nextName, logoUrl: nextLogo } : w))
  await persistWorkspaces()
  emit()
}

/**
 * Removes a workspace from the registry and permanently purges its stored Bearer token.
 * If the removed workspace was active, switches to the next most-recent saved workspace
 * or clears the active server URL if none remain.
 */
export async function removeWorkspace(idOrUrl: string): Promise<{ nextActive: WorkspaceEntry | null }> {
  let normalized: string
  try {
    normalized = normalizeServerUrl(idOrUrl)
  } catch {
    return { nextActive: getActiveWorkspace() }
  }

  const wasActive = getServerUrl() === normalized
  workspaces = workspaces.filter((w) => w.id !== normalized)
  await purgeWorkspaceToken(normalized)
  try {
    localStorage.removeItem(LAST_USER_PREFIX + normalized)
  } catch {
    /* private mode */
  }
  await persistWorkspaces()

  if (wasActive) {
    const remaining = sortByRecent(workspaces)
    const next = remaining[0] ?? null
    if (next) {
      await prefSet(ACTIVE_WORKSPACE_KEY, next.id)
      await setServerUrl(next.id)
      emit()
      return { nextActive: next }
    }
    await prefSet(ACTIVE_WORKSPACE_KEY, null)
    await clearServerUrl()
    emit()
    return { nextActive: null }
  }

  emit()
  return { nextActive: getActiveWorkspace() }
}

/** Remembers the last signed-in username scoped to the active workspace in native mode. */
export function rememberWorkspaceUser(username: string | null | undefined, workspaceId?: string): void {
  if (!username) return
  try {
    const id = workspaceId ?? getServerUrl()
    if (isNativeApp() && id) {
      localStorage.setItem(LAST_USER_PREFIX + id, username)
    } else {
      localStorage.setItem('waypoint.lastUser', username)
    }
  } catch {
    /* private mode */
  }
}

/** Returns the last signed-in username for the active workspace (isolated per tenant in native mode). */
export function getRememberedWorkspaceUser(workspaceId?: string): string {
  try {
    const id = workspaceId ?? getServerUrl()
    if (isNativeApp() && id) {
      return localStorage.getItem(LAST_USER_PREFIX + id) ?? ''
    }
    return localStorage.getItem('waypoint.lastUser') ?? ''
  } catch {
    return ''
  }
}
