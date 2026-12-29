import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Ctx } from '../context'
import type { BoardWebhook, WebhookDelivery, WebhookEventType, WebhookPreset, WebhookSignatureFormat } from '../../shared/types'
import { badRequest, HttpError, notFound } from '../util/errors'
import { newId } from '../util/ids'
import { accessFor, getBoardRow, requireBoardAccess } from './permissions'
import { enforceGate, maybeGateCreateWebhook, maybeGateDeleteWebhook, maybeGateUpdateWebhook } from './approvals'
import type { Actor, MemberRow } from './rows'
import { decryptSecret, encryptSecret } from './aiProviders'
import { assertNoWebhookSecretUpdate, validateWebhookSecret } from '../db/proposalSecrets'
import { webhooksPerBoard } from './rateLimit'
import { assertSafePublicUrl, validateWebhookUrlSync, type LookupFn } from '../security/ssrf'

export const WEBHOOK_PRESETS: readonly WebhookPreset[] = ['generic', 'slack', 'teams']
export const SUBSCRIBABLE_WEBHOOK_EVENTS: readonly WebhookEventType[] = [
  'card.created',
  'card.moved',
  'card.updated',
  'card.completed',
  'card.assigned',
  'card.unassigned',
  'intake.submitted',
  'comment.created',
  'mention.created',
]
const SUBSCRIBABLE_SET = new Set<string>(SUBSCRIBABLE_WEBHOOK_EVENTS)
const MAX_DELIVERIES_PER_WEBHOOK = 50
const DEFAULT_TIMEOUT_MS = 5_000

export type WebhookFetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<{ status: number; ok: boolean; text?: () => Promise<string> }>

export interface WebhookDeliveryOptions {
  fetchImpl?: WebhookFetchLike
  lookup?: LookupFn
  allowHttp?: boolean
  timeoutMs?: number
}

let testTransportOverride: WebhookDeliveryOptions | null = null

/** Allows unit/integration tests to inject a mock fetch/DNS resolver for background webhook dispatches. */
export function setWebhookTransportForTests(opts: WebhookDeliveryOptions | null): void {
  testTransportOverride = opts
}

interface BoardWebhookRow {
  id: string
  board_id: string
  name: string
  url: string
  preset: WebhookPreset
  events_json: string
  secret_enc: string
  signature_format: WebhookSignatureFormat
  mentioned_user_id: string | null
  enabled: number
  created_by: string | null
  created_at: string
  updated_at: string
}

interface WebhookDeliveryRow {
  id: string
  webhook_id: string
  board_id: string
  event_type: string
  status_code: number | null
  ok: number
  duration_ms: number
  error: string | null
  created_at: string
}

function parseEvents(raw: string): WebhookEventType[] {
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed.filter((e): e is WebhookEventType => typeof e === 'string' && SUBSCRIBABLE_SET.has(e))
    }
  } catch {
    // ignore malformed json
  }
  return []
}

function deliveryDto(row: WebhookDeliveryRow): WebhookDelivery {
  return {
    id: row.id,
    webhookId: row.webhook_id,
    boardId: row.board_id,
    eventType: row.event_type,
    statusCode: row.status_code,
    ok: !!row.ok,
    durationMs: row.duration_ms,
    error: row.error,
    createdAt: row.created_at,
  }
}

function webhookDto(row: BoardWebhookRow, lastDelivery?: WebhookDelivery | null): BoardWebhook {
  return {
    id: row.id,
    boardId: row.board_id,
    name: row.name,
    url: row.url,
    preset: WEBHOOK_PRESETS.includes(row.preset) ? row.preset : 'generic',
    signatureFormat: row.signature_format === 'stripe' ? 'stripe' : 'woodstack',
    mentionedUserId: row.mentioned_user_id ?? null,
    assignedUserId: row.mentioned_user_id ?? null,
    events: parseEvents(row.events_json),
    enabled: !!row.enabled,
    hasSecret: !!row.secret_enc,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(lastDelivery !== undefined ? { lastDelivery } : {}),
  }
}

function cleanPreset(value: unknown): WebhookPreset {
  if (value === undefined || value === null || value === '') return 'generic'
  if (value === 'generic' || value === 'slack' || value === 'teams') return value
  throw badRequest('Webhook preset must be generic, slack, or teams')
}

function cleanSignatureFormat(value: unknown): WebhookSignatureFormat {
  if (value === 'woodstack' || value === 'stripe') return value
  throw badRequest('signatureFormat must be woodstack or stripe')
}

function isEligibleMentionMember(ctx: Ctx, member: MemberRow, board: Parameters<typeof accessFor>[2]): boolean {
  return !member.deactivated_at && member.status !== 'suspended' && accessFor(ctx, member, board).canView
}

/** Members eligible for a webhook mention filter; uses the same checks as server-side validation. */
export function listWebhookMentionMembers(ctx: Ctx, actor: Actor, boardId: string): Array<{ id: string; displayName: string }> {
  const access = requireBoardAccess(ctx, actor.member, boardId, 'admin')
  return ctx.db
    .all<MemberRow>('SELECT * FROM members WHERE workspace_id = ? ORDER BY display_name COLLATE NOCASE', [ctx.workspaceId])
    .filter((member) => isEligibleMentionMember(ctx, member, access.board))
    .map((member) => ({ id: member.id, displayName: member.display_name }))
}

function accessMemberToBoard(ctx: Ctx, actor: Actor, boardId: string, value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || !value.trim()) {
    throw badRequest('mentionedUserId must be a member id or null')
  }
  const id = value.trim()
  const access = requireBoardAccess(ctx, actor.member, boardId, 'admin')
  const member = ctx.db.get<MemberRow>('SELECT * FROM members WHERE id = ? AND workspace_id = ?', [id, ctx.workspaceId])
  if (!member || !isEligibleMentionMember(ctx, member, access.board)) {
    throw badRequest('mentionedUserId must be an active member with access to this board')
  }
  return member.id
}

/** Both public field names refer to one stored person filter. */
function normalizePersonFilter<T extends { mentionedUserId?: string | null; assignedUserId?: string | null }>(input: T): T {
  if (input.assignedUserId === undefined) return input
  const normalize = (v: unknown) => typeof v === 'string' ? v.trim() : v
  if (input.mentionedUserId !== undefined && normalize(input.mentionedUserId) !== normalize(input.assignedUserId)) {
    throw badRequest('assignedUserId and mentionedUserId must refer to the same member')
  }
  const canonical = { ...input, mentionedUserId: input.assignedUserId }
  delete canonical.assignedUserId
  if (input.mentionedUserId === undefined && typeof input.assignedUserId !== 'string' && input.assignedUserId !== null) {
    throw badRequest('assignedUserId must be a member id or null')
  }
  return canonical
}

function cleanEvents(value: unknown): WebhookEventType[] {
  if (!Array.isArray(value)) throw badRequest('events must be an array of webhook event names')
  const out: WebhookEventType[] = []
  for (const item of value) {
    if (typeof item === 'string' && SUBSCRIBABLE_SET.has(item) && !out.includes(item as WebhookEventType)) {
      out.push(item as WebhookEventType)
    }
  }
  if (out.length === 0) throw badRequest('Select at least one webhook event')
  return out
}

function generateSigningSecret(): string {
  return `whsec_${randomBytes(24).toString('hex')}`
}

export function signWebhookPayload(secret: string, timestamp: string, rawBody: string): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')
  return `sha256=${mac}`
}

/** Stripe-style signature: t=<unix seconds>,v1=<lowercase hex HMAC-SHA256 of "<t>.<raw body>">. */
export function signStripeWebhookPayload(secret: string, unixSeconds: number, rawBody: string | Buffer): string {
  const t = String(Math.floor(unixSeconds))
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody
  const mac = createHmac('sha256', Buffer.from(secret, 'utf8')).update(Buffer.from(t + '.', 'utf8')).update(body).digest('hex')
  return 't=' + t + ',v1=' + mac.toLowerCase()
}

export function verifyWebhookSignature(secret: string, timestamp: string, rawBody: string, headerValue: string): boolean {
  const expected = signWebhookPayload(secret, timestamp, rawBody)
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(headerValue ?? '', 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function summarizeEvent(event: WebhookEventType, data: Record<string, unknown>): { title: string; text: string } {
  const cardTitle = typeof data.title === 'string' ? data.title : typeof (data.card as any)?.title === 'string' ? (data.card as any).title : ''
  const cardNum = typeof data.cardNumber === 'number' ? `#${data.cardNumber}` : typeof (data.card as any)?.number === 'number' ? `#${(data.card as any).number}` : ''
  const actor = typeof data.actor === 'string' ? data.actor : ''
  const label = [cardNum, cardTitle].filter(Boolean).join(' ')
  switch (event) {
    case 'card.created':
      return {
        title: 'Card created',
        text: `Card created: ${label || 'New card'}${actor ? ` by ${actor}` : ''}`,
      }
    case 'card.moved': {
      const from = typeof data.fromList === 'string' ? data.fromList : ''
      const to = typeof data.toList === 'string' ? data.toList : ''
      return {
        title: 'Card moved',
        text: `Card moved: ${label || 'Card'}${from && to ? ` (${from} → ${to})` : ''}${actor ? ` by ${actor}` : ''}`,
      }
    }
    case 'card.completed':
      return {
        title: 'Card completed',
        text: `Card completed: ${label || 'Card'}${actor ? ` by ${actor}` : ''}`,
      }
    case 'card.updated':
      return {
        title: 'Card updated',
        text: `Card updated: ${label || 'Card'}${actor ? ` by ${actor}` : ''}`,
      }
    case 'card.assigned':
    case 'card.unassigned': {
      const assignee = data.assignee as { name?: unknown } | undefined
      const who = typeof assignee?.name === 'string' ? assignee.name : 'Someone'
      const byActor = data.actor as { name?: unknown } | undefined
      const by = typeof byActor?.name === 'string' ? ' by ' + byActor.name : ''
      if (event === 'card.assigned') {
        return { title: 'Card assigned', text: who + ' assigned to ' + (label || 'a card') + by }
      }
      return { title: 'Card unassigned', text: who + ' removed from ' + (label || 'a card') + by }
    }
    case 'intake.submitted':
      return {
        title: 'Intake form submitted',
        text: `New public intake submission: ${label || 'New request'}`,
      }
    case 'comment.created':
    case 'mention.created': {
      const commentCard = typeof data.cardTitle === 'string' ? data.cardTitle : ''
      const authorObj = data.author as { name?: unknown } | undefined
      const authorName = typeof authorObj?.name === 'string' ? authorObj.name : ''
      const body = typeof data.body === 'string' ? data.body.replace(/\s+/g, ' ').trim() : ''
      const excerpt = body.length > 200 ? body.slice(0, 199) + '…' : body
      const handles = Array.isArray(data.mentions) ? data.mentions.filter((m): m is string => typeof m === 'string') : []
      const url = typeof data.cardUrl === 'string' ? data.cardUrl : ''
      const on = commentCard ? ' on "' + commentCard + '"' : ''
      const by = authorName ? ' by ' + authorName : ''
      const link = url ? '\n' + url : ''
      if (event === 'mention.created') {
        const who = handles.length ? handles.map((h) => '@' + h).join(', ') : 'Someone'
        return {
          title: 'Mention in comment',
          text: who + ' mentioned' + on + by + (excerpt ? ': ' + excerpt : '') + link,
        }
      }
      return {
        title: 'Comment posted',
        text: 'New comment' + on + by + (excerpt ? ': ' + excerpt : '') + link,
      }
    }
    case 'webhook.test':
      return {
        title: 'Woodstack webhook test',
        text: 'Test event from Woodstack outbound webhooks.',
      }
  }
}

export function formatWebhookPayload(
  preset: WebhookPreset,
  event: WebhookEventType,
  boardId: string,
  timestamp: string,
  data: Record<string, unknown>,
): Record<string, unknown> {
  if (preset === 'slack') {
    const { title, text } = summarizeEvent(event, data)
    return {
      text,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*${title}*\n${text}`,
          },
        },
        {
          type: 'context',
          elements: [
            { type: 'mrkdwn', text: `Event: \`${event}\` • Board: \`${boardId}\` • ${timestamp}` },
          ],
        },
      ],
    }
  }
  if (preset === 'teams') {
    const { title, text } = summarizeEvent(event, data)
    return {
      '@type': 'MessageCard',
      '@context': 'https://schema.org/extensions',
      summary: text,
      title,
      text: `${text}\n\nEvent: ${event} | Board: ${boardId}`,
    }
  }
  return {
    event,
    boardId,
    timestamp,
    data,
  }
}

function logWebhookAudit(
  ctx: Ctx,
  actor: Actor,
  action: string,
  targetId: string,
  targetName: string,
  summary: string,
  details: Record<string, unknown>,
): void {
  ctx.db.run(
    'INSERT INTO admin_audit_log (workspace_id, actor_id, actor_name, action, target_id, target_name, summary, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      ctx.workspaceId,
      actor.member.id,
      actor.member.display_name,
      action,
      targetId,
      targetName,
      summary,
      JSON.stringify(details),
      ctx.now().toISOString(),
    ],
  )
}

export function listBoardWebhooks(ctx: Ctx, actor: Actor, boardId: string): BoardWebhook[] {
  requireBoardAccess(ctx, actor.member, boardId, 'admin')
  const rows = ctx.db.all<BoardWebhookRow>(
    'SELECT * FROM board_webhooks WHERE board_id = ? ORDER BY created_at DESC, id DESC',
    [boardId],
  )
  return rows.map((row) => {
    const last = ctx.db.get<WebhookDeliveryRow>(
      'SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
      [row.id],
    )
    return webhookDto(row, last ? deliveryDto(last) : null)
  })
}

export interface CreateWebhookInput {
  name: string
  url: string
  preset?: WebhookPreset
  events: WebhookEventType[]
  secret?: string
  enabled?: boolean
  signatureFormat?: WebhookSignatureFormat
  mentionedUserId?: string | null
  /** Alias for mentionedUserId; both store the same person filter. */
  assignedUserId?: string | null
}

export function createBoardWebhook(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  input: CreateWebhookInput,
): { webhook: BoardWebhook; secret: string } {
  requireBoardAccess(ctx, actor.member, boardId, 'admin')
  input = normalizePersonFilter(input)
  if (input.secret !== undefined) validateWebhookSecret(input.secret)
  const signatureFormat = input.signatureFormat === undefined ? 'woodstack' : cleanSignatureFormat(input.signatureFormat)
  const mentionedUserId = input.mentionedUserId === undefined ? null : accessMemberToBoard(ctx, actor, boardId, input.mentionedUserId)
  enforceGate(maybeGateCreateWebhook(ctx, actor, boardId, input))
  const webhookCap = webhooksPerBoard(ctx)
  if (webhookCap !== null) {
    const existing = ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM board_webhooks WHERE board_id = ?', [boardId])?.n ?? 0
    if (existing >= webhookCap) {
      throw new HttpError(409, 'webhook_limit_reached', 'This board already has ' + existing + ' webhooks (limit ' + webhookCap + ' per board). Delete an unused webhook before adding another.')
    }
  }
  const name = (input.name ?? '').trim().slice(0, 120)
  if (!name) throw badRequest('Webhook name is required')
  const parsedUrl = validateWebhookUrlSync(input.url, { allowHttp: false })
  const preset = cleanPreset(input.preset)
  const events = cleanEvents(input.events)
  const enabled = input.enabled !== false
  const plainSecret = input.secret === undefined ? generateSigningSecret() : validateWebhookSecret(input.secret)
  const secretEnc = encryptSecret(plainSecret)

  const id = newId('whk')
  const now = ctx.now().toISOString()
  ctx.db.run(
    `INSERT INTO board_webhooks (id, board_id, name, url, preset, events_json, secret_enc, enabled, created_by, created_at, updated_at, signature_format, mentioned_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, boardId, name, parsedUrl.toString(), preset, JSON.stringify(events), secretEnc, enabled ? 1 : 0, actor.member.id, now, now, signatureFormat, mentionedUserId],
  )
  logWebhookAudit(ctx, actor, 'webhook.create', id, name, `Created webhook "${name}" (${preset})`, {
    boardId,
    url: parsedUrl.toString(),
    preset,
    events,
    enabled,
  })
  const saved = ctx.db.get<BoardWebhookRow>('SELECT * FROM board_webhooks WHERE id = ?', [id])!
  return { webhook: webhookDto(saved, null), secret: plainSecret }
}

export interface UpdateWebhookInput {
  /** Not supported: signing secrets can only be set at creation. */
  secret?: unknown
  name?: string
  url?: string
  preset?: WebhookPreset
  events?: WebhookEventType[]
  enabled?: boolean
  signatureFormat?: WebhookSignatureFormat
  mentionedUserId?: string | null
  /** Alias for mentionedUserId; both store the same person filter. */
  assignedUserId?: string | null
}

export function updateBoardWebhook(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  webhookId: string,
  patch: UpdateWebhookInput,
): BoardWebhook {
  requireBoardAccess(ctx, actor.member, boardId, 'admin')
  patch = normalizePersonFilter(patch)
  assertNoWebhookSecretUpdate(patch)
  if (patch.signatureFormat !== undefined) cleanSignatureFormat(patch.signatureFormat)
  if (patch.mentionedUserId !== undefined) accessMemberToBoard(ctx, actor, boardId, patch.mentionedUserId)
  enforceGate(maybeGateUpdateWebhook(ctx, actor, boardId, webhookId, patch))
  const existing = ctx.db.get<BoardWebhookRow>(
    'SELECT * FROM board_webhooks WHERE id = ? AND board_id = ?',
    [webhookId, boardId],
  )
  if (!existing) throw notFound('Webhook')

  const name = patch.name !== undefined ? patch.name.trim().slice(0, 120) : existing.name
  if (!name) throw badRequest('Webhook name is required')
  const url = patch.url !== undefined ? validateWebhookUrlSync(patch.url, { allowHttp: false }).toString() : existing.url
  const preset = patch.preset !== undefined ? cleanPreset(patch.preset) : existing.preset
  const events = patch.events !== undefined ? cleanEvents(patch.events) : parseEvents(existing.events_json)
  const enabled = patch.enabled !== undefined ? !!patch.enabled : !!existing.enabled
  const signatureFormat = patch.signatureFormat !== undefined ? cleanSignatureFormat(patch.signatureFormat) : existing.signature_format
  const mentionedUserId =
    patch.mentionedUserId === undefined || patch.mentionedUserId === null ? (patch.mentionedUserId === null ? null : existing.mentioned_user_id) : patch.mentionedUserId.trim()
  const now = ctx.now().toISOString()

  ctx.db.run(
    `UPDATE board_webhooks SET name = ?, url = ?, preset = ?, events_json = ?, enabled = ?, updated_at = ?, signature_format = ?, mentioned_user_id = ?
     WHERE id = ? AND board_id = ?`,
    [name, url, preset, JSON.stringify(events), enabled ? 1 : 0, now, signatureFormat, mentionedUserId, webhookId, boardId],
  )
  logWebhookAudit(ctx, actor, 'webhook.update', webhookId, name, `Updated webhook "${name}"`, {
    boardId,
    url,
    preset,
    events,
    enabled,
  })
  const saved = ctx.db.get<BoardWebhookRow>('SELECT * FROM board_webhooks WHERE id = ?', [webhookId])!
  const last = ctx.db.get<WebhookDeliveryRow>(
    'SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
    [webhookId],
  )
  return webhookDto(saved, last ? deliveryDto(last) : null)
}

export function deleteBoardWebhook(ctx: Ctx, actor: Actor, boardId: string, webhookId: string): { ok: true } {
  requireBoardAccess(ctx, actor.member, boardId, 'admin')
  enforceGate(maybeGateDeleteWebhook(ctx, actor, boardId, webhookId))
  const existing = ctx.db.get<BoardWebhookRow>(
    'SELECT * FROM board_webhooks WHERE id = ? AND board_id = ?',
    [webhookId, boardId],
  )
  if (!existing) throw notFound('Webhook')
  ctx.db.run('DELETE FROM board_webhooks WHERE id = ? AND board_id = ?', [webhookId, boardId])
  logWebhookAudit(ctx, actor, 'webhook.delete', webhookId, existing.name, `Deleted webhook "${existing.name}"`, {
    boardId,
    url: existing.url,
  })
  return { ok: true }
}

export function listWebhookDeliveries(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  webhookId: string,
  limit = 50,
): WebhookDelivery[] {
  requireBoardAccess(ctx, actor.member, boardId, 'admin')
  const existing = ctx.db.get<{ id: string }>(
    'SELECT id FROM board_webhooks WHERE id = ? AND board_id = ?',
    [webhookId, boardId],
  )
  if (!existing) throw notFound('Webhook')
  const clamped = Math.max(1, Math.min(MAX_DELIVERIES_PER_WEBHOOK, Math.floor(limit || 50)))
  return ctx.db
    .all<WebhookDeliveryRow>(
      'SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
      [webhookId, clamped],
    )
    .map(deliveryDto)
}

function recordDelivery(
  ctx: Ctx,
  row: {
    id: string
    webhookId: string
    boardId: string
    eventType: string
    statusCode: number | null
    ok: boolean
    durationMs: number
    error: string | null
    createdAt: string
  },
): WebhookDelivery {
  ctx.db.run(
    `INSERT INTO webhook_deliveries (id, webhook_id, board_id, event_type, status_code, ok, duration_ms, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.id, row.webhookId, row.boardId, row.eventType, row.statusCode, row.ok ? 1 : 0, row.durationMs, row.error, row.createdAt],
  )
  // Keep only the latest MAX_DELIVERIES_PER_WEBHOOK rows per webhook
  ctx.db.run(
    `DELETE FROM webhook_deliveries
     WHERE webhook_id = ? AND id NOT IN (
       SELECT id FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
     )`,
    [row.webhookId, row.webhookId, MAX_DELIVERIES_PER_WEBHOOK],
  )
  return row
}

const SKIPPED_DELIVERY = Symbol('skipped webhook delivery')

function isAssignmentEvent(event: WebhookEventType): boolean {
  return event === 'card.assigned' || event === 'card.unassigned'
}

function assigneeId(data: Record<string, unknown>): string | null {
  const assignee = data.assignee
  if (!assignee || typeof assignee !== 'object') return null
  const id = (assignee as { id?: unknown }).id
  return typeof id === 'string' ? id : null
}

/** Recheck people immediately before sending, after any asynchronous DNS lookup. */
function personDeliveryAllowed(ctx: Ctx, webhook: BoardWebhookRow, eventType: WebhookEventType, data: Record<string, unknown>): boolean {
  const assignment = isAssignmentEvent(eventType)
  if (eventType !== 'mention.created' && !assignment) return true
  const current = ctx.db.get<BoardWebhookRow>('SELECT * FROM board_webhooks WHERE id = ?', [webhook.id])
  if (assignment && (!current || !current.enabled || !parseEvents(current.events_json).includes(eventType))) return false
  const filters = [webhook.mentioned_user_id, current?.mentioned_user_id ?? null].filter((id): id is string => !!id)
  const people = new Set(filters)
  if (assignment) {
    const id = assigneeId(data)
    if (!id || filters.some((filter) => filter !== id)) return false
    people.add(id)
    if (typeof data.cardId === 'string') {
      const card = ctx.db.get<{ board_id: string }>('SELECT board_id FROM cards WHERE id = ?', [data.cardId])
      if (!card || card.board_id !== webhook.board_id) return false
    }
  }
  if (people.size === 0) return true
  const board = getBoardRow(ctx, webhook.board_id)
  if (!board) return false
  for (const id of people) {
    const member = ctx.db.get<MemberRow>('SELECT * FROM members WHERE id = ? AND workspace_id = ?', [id, board.workspace_id])
    if (!member || !isEligibleMentionMember(ctx, member, board)) return false
  }
  return true
}

async function deliverSingleWebhook(
  ctx: Ctx,
  webhook: BoardWebhookRow,
  eventType: WebhookEventType,
  data: Record<string, unknown>,
  opts: WebhookDeliveryOptions = {},
): Promise<WebhookDelivery | typeof SKIPPED_DELIVERY> {
  const effectiveOpts = { ...(testTransportOverride ?? {}), ...opts }
  const deliveryId = newId('whd')
  const nowDate = ctx.now()
  const timestamp = nowDate.toISOString()
  const started = Date.now()

  const payload = formatWebhookPayload(webhook.preset, eventType, webhook.board_id, timestamp, data)
  const rawBody = JSON.stringify(payload)
  const secret = decryptSecret(webhook.secret_enc) ?? ''
  const signature = signWebhookPayload(secret, timestamp, rawBody)

  let statusCode: number | null = null
  let ok = false
  let errorMsg: string | null = null

  try {
    await assertSafePublicUrl(webhook.url, {
      allowHttp: effectiveOpts.allowHttp ?? false,
      lookup: effectiveOpts.lookup,
    })
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'Woodstack-Webhooks/1.0',
      'x-woodstack-event': eventType,
      'x-woodstack-timestamp': timestamp,
      'x-woodstack-signature': signature,
      'x-woodstack-delivery': deliveryId,
    }
    // Sign the exact bytes of every attempt, as late as possible, with a fresh timestamp.
    const bodyBytes = Buffer.from(rawBody, 'utf8')
    if (webhook.signature_format === 'stripe') {
      headers['x-woodstack-stripe-signature'] = signStripeWebhookPayload(secret, Math.floor(ctx.now().getTime() / 1000), bodyBytes)
    }
    if (!personDeliveryAllowed(ctx, webhook, eventType, data)) return SKIPPED_DELIVERY
    const fetchFn: WebhookFetchLike = effectiveOpts.fetchImpl ?? (fetch as unknown as WebhookFetchLike)
    const timeoutMs = effectiveOpts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const res = await fetchFn(webhook.url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers,
      body: webhook.signature_format === 'stripe' ? new Uint8Array(bodyBytes) : rawBody,
    })
    statusCode = res.status
    if (res.status >= 300 && res.status < 400) {
      ok = false
      errorMsg = `Redirect (${res.status}) blocked for security`
    } else if (res.ok) {
      ok = true
    } else {
      ok = false
      errorMsg = `HTTP ${res.status}`
    }
  } catch (err) {
    ok = false
    errorMsg = (err instanceof Error ? err.message : String(err)).slice(0, 300)
  }

  const durationMs = Math.max(0, Date.now() - started)
  try {
    return recordDelivery(ctx, {
      id: deliveryId,
      webhookId: webhook.id,
      boardId: webhook.board_id,
      eventType,
      statusCode,
      ok,
      durationMs,
      error: errorMsg,
      createdAt: timestamp,
    })
  } catch {
    // DB may be closed in short-lived test teardown
    return {
      id: deliveryId,
      webhookId: webhook.id,
      boardId: webhook.board_id,
      eventType,
      statusCode,
      ok,
      durationMs,
      error: errorMsg,
      createdAt: timestamp,
    }
  }
}

export async function sendTestWebhook(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  webhookId: string,
  opts: WebhookDeliveryOptions = {},
): Promise<WebhookDelivery> {
  requireBoardAccess(ctx, actor.member, boardId, 'admin')
  const existing = ctx.db.get<BoardWebhookRow>(
    'SELECT * FROM board_webhooks WHERE id = ? AND board_id = ?',
    [webhookId, boardId],
  )
  if (!existing) throw notFound('Webhook')
  return (await deliverSingleWebhook(
    ctx,
    existing,
    'webhook.test',
    {
      webhookId: existing.id,
      webhookName: existing.name,
      triggeredBy: actor.member.display_name,
    },
    opts,
  )) as WebhookDelivery
}

export async function dispatchBoardWebhookEventAsync(
  ctx: Ctx,
  boardId: string,
  eventType: WebhookEventType,
  data: Record<string, unknown>,
  opts: WebhookDeliveryOptions = {},
): Promise<WebhookDelivery[]> {
  let rows: BoardWebhookRow[]
  try {
    rows = ctx.db.all<BoardWebhookRow>(
      'SELECT * FROM board_webhooks WHERE board_id = ? AND enabled = 1',
      [boardId],
    )
  } catch {
    return []
  }
  const matching = rows.filter((row) => {
    if (!parseEvents(row.events_json).includes(eventType)) return false
    if (isAssignmentEvent(eventType) && row.mentioned_user_id) {
      return assigneeId(data) === row.mentioned_user_id
    }
    if (eventType === 'mention.created' && row.mentioned_user_id) {
      const mentioned = data.mentionedMembers
      return Array.isArray(mentioned) && mentioned.some((m) => !!m && typeof m === 'object' && (m as { id?: unknown }).id === row.mentioned_user_id)
    }
    return true
  })
  if (matching.length === 0) return []
  const deliveries = await Promise.all(matching.map((row) => deliverSingleWebhook(ctx, row, eventType, data, opts)))
  return deliveries.filter((delivery): delivery is WebhookDelivery => delivery !== SKIPPED_DELIVERY)
}

/** Fire-and-forget async webhook dispatch; never throws or blocks card mutations. */
export function dispatchBoardWebhookEvent(
  ctx: Ctx,
  boardId: string,
  eventType: WebhookEventType,
  data: Record<string, unknown>,
  opts: WebhookDeliveryOptions = {},
): void {
  void dispatchBoardWebhookEventAsync(ctx, boardId, eventType, data, opts).catch(() => {
    /* never crash main request path */
  })
}
