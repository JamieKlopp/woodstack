import type { Ctx } from '../context'
import type { RateLimitConfig } from '../config'
import type { AuthState } from '../auth'
import type { MemberRow } from './rows'
import { recordAudit } from './auditLog'
import { badRequest, forbidden } from '../util/errors'
import { requireWorkspaceAdmin } from './admin'
import type { Actor } from './rows'

/**
 * Shared REST + MCP rate limiting.
 *
 * One enforcement path (checkRateLimit / acquireSseSlot) is used by the Hono REST middleware and by the MCP
 * JSON-RPC handler, so new endpoints cannot drift. Buckets live behind RateLimitStore so a shared store
 * (Redis, etc.) can replace the in-memory one later without touching enforcement.
 */

export type RateLimitScope = 'token' | 'session' | 'workspace'

export interface RateLimitPrincipal {
  kind: 'token' | 'session'
  /** Stable bucket key: token id, OAuth token family, or session id. */
  key: string
  workspaceId: string
  member: MemberRow | null
  /** Human-readable token id for audit (same as key unless noted). */
  tokenId: string | null
}

// ---------- Store interface ----------

export interface BucketSpec {
  key: string
  /** Burst capacity. */
  capacity: number
  /** Refill rate per millisecond. */
  refillPerMs: number
}

export interface Charge extends BucketSpec {
  cost: number
  scope: RateLimitScope
  /** Which limit this bucket represents, for headers. */
  limitPerMinute: number
}

export interface BucketView {
  remaining: number
  capacity: number
  limitPerMinute: number
  /** Seconds until the bucket is full again. */
  resetSec: number
  scope: RateLimitScope
}

export interface ConsumeResult {
  allowed: boolean
  retryAfterSec: number
  /** Scope of the bucket that denied the request (or the most constrained bucket when allowed). */
  scope: RateLimitScope
  view: BucketView
}

export interface RateLimitStore {
  /** Atomically checks every charge and, only if all pass, deducts them all. */
  consume(charges: Charge[], now: number): ConsumeResult
  /** Concurrent slot counters (SSE). Returns a release function, or null when a cap is hit. */
  acquire(slots: { key: string; cap: number; scope: RateLimitScope }[]): { release: () => void } | { denied: RateLimitScope; cap: number; current: number }
  count(key: string): number
  /** Drops buckets idle for longer than idleMs. */
  prune(now: number, idleMs: number): number
  size(): number
  clear(): void
}

interface Bucket {
  tokens: number
  updated: number
  seen: number
}

export class MemoryRateLimitStore implements RateLimitStore {
  private buckets = new Map<string, Bucket>()
  private slots = new Map<string, number>()

  private level(spec: BucketSpec, now: number): number {
    const b = this.buckets.get(spec.key)
    if (!b) return spec.capacity
    const elapsed = Math.max(0, now - b.updated)
    return Math.min(spec.capacity, b.tokens + elapsed * spec.refillPerMs)
  }

  consume(charges: Charge[], now: number): ConsumeResult {
    let denied: Charge | null = null
    let retryMs = 0
    const levels = charges.map((c) => this.level(c, now))
    charges.forEach((c, i) => {
      if (levels[i] + 1e-9 < c.cost) {
        const wait = c.refillPerMs > 0 ? (c.cost - levels[i]) / c.refillPerMs : Number.POSITIVE_INFINITY
        if (!denied || wait > retryMs) {
          denied = c
          retryMs = wait
        }
      }
    })
    if (!denied) {
      charges.forEach((c, i) => {
        this.buckets.set(c.key, { tokens: levels[i] - c.cost, updated: now, seen: now })
      })
    } else {
      // Keep denied buckets alive so pruning does not reset them.
      charges.forEach((c, i) => {
        const b = this.buckets.get(c.key)
        if (b) b.seen = now
        else this.buckets.set(c.key, { tokens: levels[i], updated: now, seen: now })
      })
    }
    const view = this.pickView(charges, now, denied)
    return {
      allowed: !denied,
      retryAfterSec: denied ? Math.max(1, Math.ceil(retryMs / 1000)) : 0,
      scope: view.scope,
      view,
    }
  }

  /** Reports the bucket with the lowest remaining fraction. */
  private pickView(charges: Charge[], now: number, denied: Charge | null): BucketView {
    let best: BucketView | null = null
    let bestFrac = Number.POSITIVE_INFINITY
    for (const c of charges) {
      const level = this.level(c, now)
      const frac = c.capacity > 0 ? level / c.capacity : 0
      const view: BucketView = {
        remaining: Math.max(0, Math.floor(level + 1e-9)),
        capacity: c.capacity,
        limitPerMinute: c.limitPerMinute,
        resetSec: c.refillPerMs > 0 ? Math.max(0, Math.ceil((c.capacity - level) / c.refillPerMs / 1000)) : 0,
        scope: c.scope,
      }
      if (denied && c === denied) return view
      if (frac < bestFrac) {
        bestFrac = frac
        best = view
      }
    }
    return best ?? { remaining: 0, capacity: 0, limitPerMinute: 0, resetSec: 0, scope: 'workspace' }
  }

  acquire(slots: { key: string; cap: number; scope: RateLimitScope }[]) {
    for (const s of slots) {
      const current = this.slots.get(s.key) ?? 0
      if (current >= s.cap) return { denied: s.scope, cap: s.cap, current }
    }
    for (const s of slots) this.slots.set(s.key, (this.slots.get(s.key) ?? 0) + 1)
    let released = false
    return {
      release: () => {
        if (released) return
        released = true
        for (const s of slots) {
          const n = (this.slots.get(s.key) ?? 0) - 1
          if (n <= 0) this.slots.delete(s.key)
          else this.slots.set(s.key, n)
        }
      },
    }
  }

  count(key: string): number {
    return this.slots.get(key) ?? 0
  }

  prune(now: number, idleMs: number): number {
    let n = 0
    for (const [k, b] of this.buckets) {
      if (now - b.seen > idleMs) {
        this.buckets.delete(k)
        n++
      }
    }
    return n
  }

  size(): number {
    return this.buckets.size
  }

  clear(): void {
    this.buckets.clear()
    this.slots.clear()
  }
}

// ---------- Per-context limiter state ----------

interface LimiterState {
  store: RateLimitStore
  lastPrune: number
  auditSeen: Map<string, number>
  overridesCache: Map<string, { at: number; value: RateLimitOverrides }>
}

const states = new WeakMap<Ctx, LimiterState>()

export const PRUNE_INTERVAL_MS = 60_000
export const IDLE_BUCKET_MS = 10 * 60_000

export function limiterState(ctx: Ctx): LimiterState {
  let s = states.get(ctx)
  if (!s) {
    s = { store: new MemoryRateLimitStore(), lastPrune: 0, auditSeen: new Map(), overridesCache: new Map() }
    states.set(ctx, s)
  }
  return s
}

/** Swap the bucket store (for example a shared Redis store). */
export function setRateLimitStore(ctx: Ctx, store: RateLimitStore): void {
  limiterState(ctx).store = store
}

export function rateLimitStore(ctx: Ctx): RateLimitStore {
  return limiterState(ctx).store
}

// ---------- Overrides (Migration 29) ----------

export type RateLimitOverrides = Partial<Omit<RateLimitConfig, 'enabled'>>

export const OVERRIDE_KEYS: (keyof RateLimitOverrides)[] = [
  'tokenPerMinute',
  'tokenBurst',
  'tokenWritesPerMinute',
  'tokenWriteBurst',
  'sessionPerMinute',
  'workspacePerMinute',
  'workspaceWritesPerMinute',
  'bulkMaxCards',
  'ssePerToken',
  'ssePerWorkspace',
  'webhooksPerBoard',
]

const OVERRIDE_MAX = 1_000_000

export function readOverrides(ctx: Ctx, workspaceId: string): RateLimitOverrides {
  const state = limiterState(ctx)
  const now = ctx.now().getTime()
  const cached = state.overridesCache.get(workspaceId)
  if (cached && now - cached.at < 1000 && now >= cached.at) return cached.value
  let value: RateLimitOverrides = {}
  try {
    const row = ctx.db.get<{ overrides_json: string }>('SELECT overrides_json FROM workspace_rate_limits WHERE workspace_id = ?', [workspaceId])
    if (row) {
      const parsed = JSON.parse(row.overrides_json)
      if (parsed && typeof parsed === 'object') {
        for (const k of OVERRIDE_KEYS) {
          const v = (parsed as Record<string, unknown>)[k]
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) value[k] = v
        }
      }
    }
  } catch {
    value = {}
  }
  state.overridesCache.set(workspaceId, { at: now, value })
  return value
}

/** Effective limits for a workspace: env/config defaults with admin overrides applied. */
export function effectiveLimits(ctx: Ctx, workspaceId: string): RateLimitConfig {
  return { ...ctx.config.rateLimits, ...readOverrides(ctx, workspaceId) }
}

export function getRateLimitSettings(ctx: Ctx, actor: Actor) {
  requireWorkspaceAdmin(actor)
  const ws = actor.member.workspace_id || ctx.workspaceId
  const row = ctx.db.get<{ updated_at: string; updated_by_member_id: string | null }>(
    'SELECT updated_at, updated_by_member_id FROM workspace_rate_limits WHERE workspace_id = ?',
    [ws],
  )
  return {
    enabled: ctx.config.rateLimits.enabled,
    defaults: ctx.config.rateLimits,
    overrides: readOverrides(ctx, ws),
    effective: effectiveLimits(ctx, ws),
    updatedAt: row?.updated_at ?? null,
  }
}

/** Replaces the workspace overrides. Pass null (or {}) to clear; individual keys set to null are removed. */
export function updateRateLimitSettings(ctx: Ctx, actor: Actor, body: unknown) {
  requireWorkspaceAdmin(actor)
  if (actor.member.member_type === 'agent') throw forbidden('Only human workspace admins can change rate limits.')
  const ws = actor.member.workspace_id || ctx.workspaceId
  const input = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null
  if (!input) throw badRequest('Send a JSON object of rate limit overrides')
  const src = input.overrides && typeof input.overrides === 'object' ? (input.overrides as Record<string, unknown>) : input
  const next: RateLimitOverrides = { ...readOverrides(ctx, ws) }
  for (const [k, v] of Object.entries(src)) {
    if (k === 'overrides') continue
    if (!(OVERRIDE_KEYS as string[]).includes(k)) throw badRequest('Unknown rate limit setting: ' + k)
    const key = k as keyof RateLimitOverrides
    if (v === null) {
      delete next[key]
      continue
    }
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > OVERRIDE_MAX) {
      throw badRequest(k + ' must be a positive number (or null to use the default)')
    }
    next[key] = Math.floor(v)
  }
  const before = readOverrides(ctx, ws)
  ctx.db.run(
    'INSERT INTO workspace_rate_limits (workspace_id, overrides_json, updated_at, updated_by_member_id) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(workspace_id) DO UPDATE SET overrides_json = excluded.overrides_json, updated_at = excluded.updated_at, updated_by_member_id = excluded.updated_by_member_id',
    [ws, JSON.stringify(next), ctx.now().toISOString(), actor.member.id],
  )
  limiterState(ctx).overridesCache.delete(ws)
  recordAudit(ctx, {
    actor,
    actionType: 'rate_limit.settings_updated',
    summary: actor.member.display_name + ' updated workspace rate limits',
    before: before as Record<string, unknown>,
    after: next as Record<string, unknown>,
  })
  return getRateLimitSettings(ctx, actor)
}

// ---------- Principals ----------

/** Resolves the rate-limit principal for an authenticated request, or null when limits do not apply. */
export function principalForAuth(ctx: Ctx, auth: AuthState | undefined | null): RateLimitPrincipal | null {
  if (!auth?.gate) return null
  const member = auth.member
  if (auth.apiToken) {
    let key = 'tok:' + auth.apiToken.id
    if (auth.apiToken.isOAuth) {
      const row = ctx.db.get<{ family_id: string | null }>('SELECT family_id FROM oauth_tokens WHERE id = ?', [auth.apiToken.id])
      if (row?.family_id) key = 'oaf:' + row.family_id
    }
    return { kind: 'token', key, workspaceId: member?.workspace_id || ctx.workspaceId, member, tokenId: auth.apiToken.id }
  }
  if (!member) return null
  if (member.member_type === 'agent') {
    // An agent acting through a browser session is still an agent: use the per-token limits keyed by member.
    return { kind: 'token', key: 'agent:' + member.id, workspaceId: member.workspace_id || ctx.workspaceId, member, tokenId: null }
  }
  const key = auth.sessionId ? 'ses:' + auth.sessionId : 'mem:' + member.id
  return { kind: 'session', key, workspaceId: member.workspace_id || ctx.workspaceId, member, tokenId: null }
}

// ---------- Enforcement ----------

export interface RateLimitDecision {
  allowed: boolean
  limited: boolean
  scope: RateLimitScope
  retryAfterSec: number
  headers: Record<string, string>
  message: string
}

export interface CheckInput {
  principal: RateLimitPrincipal
  write: boolean
  /** Write-bucket cost; bulk move/copy charges one write per card. */
  writeCost?: number
  route: string
}

const PER_MIN = 60_000

function charge(key: string, capacity: number, perMinute: number, cost: number, scope: RateLimitScope): Charge {
  return { key, capacity: Math.max(capacity, 1), refillPerMs: perMinute / PER_MIN, cost, scope, limitPerMinute: perMinute }
}

export function rateLimitHeaders(view: BucketView): Record<string, string> {
  return {
    'ratelimit-limit': String(view.limitPerMinute),
    'ratelimit-remaining': String(view.remaining),
    'ratelimit-reset': String(view.resetSec),
  }
}

function maybePrune(ctx: Ctx, state: LimiterState, now: number) {
  if (now - state.lastPrune < PRUNE_INTERVAL_MS && now >= state.lastPrune) return
  state.lastPrune = now
  state.store.prune(now, IDLE_BUCKET_MS)
  for (const [k, t] of state.auditSeen) if (now - t > IDLE_BUCKET_MS) state.auditSeen.delete(k)
}

export function checkRateLimit(ctx: Ctx, input: CheckInput): RateLimitDecision {
  const { principal } = input
  if (!ctx.config.rateLimits.enabled) return { allowed: true, limited: false, scope: principal.kind, retryAfterSec: 0, headers: {}, message: '' }
  const limits = effectiveLimits(ctx, principal.workspaceId)
  if (!limits.enabled) return { allowed: true, limited: false, scope: principal.kind, retryAfterSec: 0, headers: {}, message: '' }
  const state = limiterState(ctx)
  const now = ctx.now().getTime()
  maybePrune(ctx, state, now)
  const charges: Charge[] = []
  const writeCost = input.write ? Math.max(1, Math.floor(input.writeCost ?? 1)) : 0
  if (principal.kind === 'token') {
    charges.push(charge(principal.key + ':req', limits.tokenBurst, limits.tokenPerMinute, 1, 'token'))
    if (input.write) charges.push(charge(principal.key + ':wr', limits.tokenWriteBurst, limits.tokenWritesPerMinute, writeCost, 'token'))
    const ws = 'ws:' + principal.workspaceId
    charges.push(charge(ws + ':req', limits.workspacePerMinute, limits.workspacePerMinute, 1, 'workspace'))
    if (input.write) charges.push(charge(ws + ':wr', limits.workspaceWritesPerMinute, limits.workspaceWritesPerMinute, writeCost, 'workspace'))
  } else {
    charges.push(charge(principal.key + ':req', limits.sessionPerMinute, limits.sessionPerMinute, 1, 'session'))
  }
  const res = state.store.consume(charges, now)
  const headers = rateLimitHeaders(res.view)
  if (res.allowed) return { allowed: true, limited: true, scope: res.scope, retryAfterSec: 0, headers, message: '' }
  headers['retry-after'] = String(res.retryAfterSec)
  auditThrottled(ctx, principal, res.scope, input.route, res.retryAfterSec, now)
  return {
    allowed: false,
    limited: true,
    scope: res.scope,
    retryAfterSec: res.retryAfterSec,
    headers,
    message: 'Rate limited: retry in ' + res.retryAfterSec + ' s (scope: ' + res.scope + ')',
  }
}

function auditThrottled(ctx: Ctx, principal: RateLimitPrincipal, scope: RateLimitScope, route: string, retryAfterSec: number, now: number) {
  const state = limiterState(ctx)
  const dedupKey = principal.key + '|' + scope
  const last = state.auditSeen.get(dedupKey)
  if (last !== undefined && now - last < 60_000 && now >= last) return
  state.auditSeen.set(dedupKey, now)
  try {
    const member = principal.member
    recordAudit(ctx, {
      actorMemberId: member?.id ?? null,
      actorType: principal.kind === 'token' ? 'agent' : 'human',
      actorName: member?.display_name ?? 'Unknown',
      actionType: 'rate_limit.throttled',
      summary: (member?.display_name ?? 'A caller') + ' was rate limited (scope: ' + scope + ') on ' + route,
      after: {
        scope,
        route,
        retryAfterSec,
        principal: principal.kind,
        tokenId: principal.tokenId,
        principalKey: principal.key,
      },
    })
  } catch (err) {
    console.error('rate limit audit failed', err)
  }
}

// ---------- SSE concurrency ----------

export type SseAcquire = { ok: true; release: () => void } | { ok: false; scope: RateLimitScope; cap: number; retryAfterSec: number; headers: Record<string, string>; message: string }

export function acquireSseSlot(ctx: Ctx, principal: RateLimitPrincipal | null, route: string): SseAcquire {
  if (!principal || !ctx.config.rateLimits.enabled) return { ok: true, release: () => {} }
  const limits = effectiveLimits(ctx, principal.workspaceId)
  if (!limits.enabled) return { ok: true, release: () => {} }
  // Every credential (agent token or human session) gets the per-credential cap; the workspace cap covers all streams.
  const slots = [
    { key: 'sse:' + principal.key, cap: limits.ssePerToken, scope: principal.kind as RateLimitScope },
    { key: 'sse:ws:' + principal.workspaceId, cap: limits.ssePerWorkspace, scope: 'workspace' as RateLimitScope },
  ]
  const res = rateLimitStore(ctx).acquire(slots)
  if ('release' in res) return { ok: true, release: res.release }
  const now = ctx.now().getTime()
  auditThrottled(ctx, principal, res.denied, route, 5, now)
  return {
    ok: false,
    scope: res.denied,
    cap: res.cap,
    retryAfterSec: 5,
    headers: { 'retry-after': '5', 'ratelimit-limit': String(res.cap), 'ratelimit-remaining': '0', 'ratelimit-reset': '5' },
    message: 'Too many open live-update streams (limit ' + res.cap + ', scope: ' + res.denied + '). Close an unused stream and retry.',
  }
}

// ---------- Caps ----------

export function bulkMaxCards(ctx: Ctx, workspaceId?: string): number {
  return Math.max(1, Math.floor(effectiveLimits(ctx, workspaceId ?? ctx.workspaceId).bulkMaxCards))
}

export function webhooksPerBoard(ctx: Ctx, workspaceId?: string): number | null {
  if (!ctx.config.rateLimits.enabled) return null
  const limits = effectiveLimits(ctx, workspaceId ?? ctx.workspaceId)
  return limits.enabled ? limits.webhooksPerBoard : null
}
