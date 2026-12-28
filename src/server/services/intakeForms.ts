import { enforceGate, maybeGateAgentWrite } from './approvals'
import crypto from 'node:crypto'
import type { Ctx } from '../context'
import type { BoardIntakeForm, CustomFieldValue, PublicIntakeField, PublicIntakeForm } from '../../shared/types'
import { badRequest, HttpError, notFound } from '../util/errors'
import { newId } from '../util/ids'
import { requireBoardAccess } from './permissions'
import { listCustomFieldsForBoard, normalizeCustomFieldValue } from './customFields'
import { evaluateBoardRules } from './rules'
import { dispatchBoardWebhookEvent } from './webhooks'
import type { Actor, BoardIntakeFormRow, BoardRow, ListRow, MemberRow } from './rows'

const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,62}[a-z0-9]$/
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g

// In-memory per-IP sliding-window rate limiter for public intake submissions
const INTAKE_RATE_WINDOW_MS = 60_000
const INTAKE_RATE_MAX = 15
const intakeHits = new Map<string, number[]>()

export function resetIntakeRateLimit(): void {
  intakeHits.clear()
}

export function assertIntakeSubmissionAllowed(ip: string, nowMs: number, max = INTAKE_RATE_MAX, windowMs = INTAKE_RATE_WINDOW_MS): void {
  const key = ip || 'unknown'
  const cutoff = nowMs - windowMs
  const existing = (intakeHits.get(key) ?? []).filter((t) => t > cutoff)
  if (existing.length >= max) {
    intakeHits.set(key, existing)
    throw new HttpError(429, 'rate_limited', 'Too many form submissions. Please wait a minute and try again.')
  }
  existing.push(nowMs)
  intakeHits.set(key, existing)
}

function sanitizePlainText(raw: string, maxLen: number): string {
  return raw.replace(CONTROL_CHARS_RE, '').trim().slice(0, maxLen)
}

function generateSlug(boardTitle: string): string {
  const prefix = boardTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  const suffix = crypto.randomBytes(4).toString('hex')
  const candidate = prefix ? `${prefix}-${suffix}` : `form-${suffix}`
  return candidate.length >= 4 ? candidate : `form-${suffix}`
}

function parseFieldIds(json: string): string[] {
  try {
    const parsed = JSON.parse(json)
    if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string')
  } catch {
    // ignore malformed json
  }
  return []
}

function formDto(row: BoardIntakeFormRow): BoardIntakeForm {
  return {
    id: row.id,
    boardId: row.board_id,
    slug: row.slug,
    enabled: !!row.enabled,
    targetListId: row.target_list_id,
    title: row.title,
    description: row.description,
    allowDueDate: !!row.allow_due_date,
    fieldIds: parseFieldIds(row.field_ids_json),
    submitCount: row.submit_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function getBoardIntakeForm(ctx: Ctx, actor: Actor, boardId: string): BoardIntakeForm {
  requireBoardAccess(ctx, actor.member, boardId, 'admin')
  const board = ctx.db.get<BoardRow>('SELECT * FROM boards WHERE id = ?', [boardId])
  if (!board) throw notFound('Board not found')

  const existing = ctx.db.get<BoardIntakeFormRow>('SELECT * FROM board_intake_forms WHERE board_id = ?', [boardId])
  if (existing) return formDto(existing)

  const firstList = ctx.db.get<ListRow>(
    'SELECT * FROM lists WHERE board_id = ? AND archived_at IS NULL ORDER BY position ASC LIMIT 1',
    [boardId],
  )
  return {
    id: null,
    boardId,
    slug: generateSlug(board.title),
    enabled: false,
    targetListId: firstList?.id ?? null,
    title: `${board.title} Intake`,
    description: '',
    allowDueDate: true,
    fieldIds: [],
    submitCount: 0,
    createdAt: null,
    updatedAt: null,
  }
}

export function upsertBoardIntakeForm(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  input: {
    enabled?: boolean
    targetListId?: string | null
    title?: string
    description?: string
    allowDueDate?: boolean
    fieldIds?: string[]
    slug?: string
    regenerateSlug?: boolean
  },
): BoardIntakeForm {
  requireBoardAccess(ctx, actor.member, boardId, 'admin')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId,
      operation: 'agent_change',
      summary: 'Configure intake form',
      payload: { kind: 'upsert_intake_form', boardId, input },
      before: null,
      after: { boardId, input },
      access: 'admin',
    }),
  )
  const board = ctx.db.get<BoardRow>('SELECT * FROM boards WHERE id = ?', [boardId])
  if (!board) throw notFound('Board not found')

  const existing = ctx.db.get<BoardIntakeFormRow>('SELECT * FROM board_intake_forms WHERE board_id = ?', [boardId])
  const now = ctx.now().toISOString()

  const enabled = input.enabled !== undefined ? !!input.enabled : existing ? !!existing.enabled : false
  let targetListId = input.targetListId !== undefined ? input.targetListId : (existing?.target_list_id ?? null)
  if (!targetListId) {
    const firstList = ctx.db.get<ListRow>(
      'SELECT * FROM lists WHERE board_id = ? AND archived_at IS NULL ORDER BY position ASC LIMIT 1',
      [boardId],
    )
    targetListId = firstList?.id ?? null
  }
  if (targetListId) {
    const list = ctx.db.get<ListRow>(
      'SELECT * FROM lists WHERE id = ? AND board_id = ? AND archived_at IS NULL',
      [targetListId, boardId],
    )
    if (!list) throw badRequest('Target list not found on this board')
  } else if (enabled) {
    throw badRequest('Choose an open target list before enabling the intake form')
  }

  const title =
    input.title !== undefined
      ? sanitizePlainText(input.title, 160) || `${board.title} Intake`
      : existing?.title || `${board.title} Intake`
  const description =
    input.description !== undefined ? sanitizePlainText(input.description, 1000) : (existing?.description ?? '')
  const allowDueDate =
    input.allowDueDate !== undefined ? !!input.allowDueDate : existing ? !!existing.allow_due_date : true

  // Validate custom field IDs belong to this board and exclude 'people' fields so member PII is never exposed publicly
  const boardFields = listCustomFieldsForBoard(ctx, boardId).filter((f) => f.fieldType !== 'people')
  const allowedFieldSet = new Set(boardFields.map((f) => f.id))
  const rawFieldIds = input.fieldIds !== undefined ? input.fieldIds : existing ? parseFieldIds(existing.field_ids_json) : []
  const fieldIds = [...new Set(rawFieldIds.filter((id) => typeof id === 'string' && allowedFieldSet.has(id)))]

  let slug = existing?.slug || generateSlug(board.title)
  if (input.regenerateSlug) {
    slug = generateSlug(board.title)
  } else if (typeof input.slug === 'string' && input.slug.trim()) {
    const candidate = input.slug.trim().toLowerCase()
    if (!SLUG_RE.test(candidate)) {
      throw badRequest('Form slug must be 4–64 lowercase letters, numbers, or hyphens')
    }
    slug = candidate
  }

  const conflict = ctx.db.get<{ id: string }>('SELECT id FROM board_intake_forms WHERE slug = ? AND board_id != ?', [
    slug,
    boardId,
  ])
  if (conflict) throw badRequest('That intake form slug is already in use')

  if (existing) {
    ctx.db.run(
      `UPDATE board_intake_forms
       SET slug = ?, enabled = ?, target_list_id = ?, title = ?, description = ?, allow_due_date = ?, field_ids_json = ?, updated_at = ?
       WHERE id = ?`,
      [slug, enabled ? 1 : 0, targetListId, title, description, allowDueDate ? 1 : 0, JSON.stringify(fieldIds), now, existing.id],
    )
  } else {
    const id = newId('ifm')
    ctx.db.run(
      `INSERT INTO board_intake_forms
       (id, board_id, slug, enabled, target_list_id, title, description, allow_due_date, field_ids_json, submit_count, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      [id, boardId, slug, enabled ? 1 : 0, targetListId, title, description, allowDueDate ? 1 : 0, JSON.stringify(fieldIds), actor.member.id, now, now],
    )
  }

  ctx.db.run(
    'INSERT INTO admin_audit_log (workspace_id, actor_id, actor_name, action, target_id, target_name, summary, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      ctx.workspaceId,
      actor.member.id,
      actor.member.display_name,
      'intake_form.updated',
      boardId,
      board.title,
      `${enabled ? 'Enabled' : 'Disabled'} public intake form (${slug})`,
      JSON.stringify({ enabled, slug, targetListId, allowDueDate, fieldCount: fieldIds.length }),
      now,
    ],
  )

  ctx.bus.publish({ type: 'board', boardId, clientId: actor.clientId })
  const saved = ctx.db.get<BoardIntakeFormRow>('SELECT * FROM board_intake_forms WHERE board_id = ?', [boardId])!
  return formDto(saved)
}

export function getPublicIntakeForm(ctx: Ctx, slug: string): PublicIntakeForm {
  const cleanSlug = (slug ?? '').trim().toLowerCase()
  if (!cleanSlug) throw notFound('Intake form not found')

  const row = ctx.db.get<BoardIntakeFormRow>(
    `SELECT f.* FROM board_intake_forms f
     JOIN boards b ON b.id = f.board_id
     WHERE f.slug = ? AND f.enabled = 1 AND b.archived_at IS NULL`,
    [cleanSlug],
  )
  if (!row || !row.target_list_id) throw notFound('Intake form not found')

  const targetList = ctx.db.get<{ id: string }>(
    'SELECT id FROM lists WHERE id = ? AND board_id = ? AND archived_at IS NULL',
    [row.target_list_id, row.board_id],
  )
  if (!targetList) throw notFound('Intake form not found')

  const allowedIds = new Set(parseFieldIds(row.field_ids_json))
  const fields: PublicIntakeField[] = listCustomFieldsForBoard(ctx, row.board_id)
    .filter((f) => f.fieldType !== 'people' && allowedIds.has(f.id))
    .map((f) => ({
      id: f.id,
      name: f.name,
      fieldType: f.fieldType,
      options: f.options,
    }))

  return {
    slug: row.slug,
    title: row.title,
    description: row.description,
    allowDueDate: !!row.allow_due_date,
    fields,
  }
}

export function submitPublicIntakeForm(
  ctx: Ctx,
  slug: string,
  input: {
    title?: unknown
    description?: unknown
    dueAt?: unknown
    customValues?: unknown
  },
  ip: string,
): { ok: true; cardNumber: number; submittedAt: string } {
  assertIntakeSubmissionAllowed(ip, ctx.now().getTime())

  const cleanSlug = (slug ?? '').trim().toLowerCase()
  const row = ctx.db.get<BoardIntakeFormRow>(
    `SELECT f.* FROM board_intake_forms f
     JOIN boards b ON b.id = f.board_id
     WHERE f.slug = ? AND f.enabled = 1 AND b.archived_at IS NULL`,
    [cleanSlug],
  )
  if (!row || !row.target_list_id) throw notFound('Intake form not found')

  const targetList = ctx.db.get<ListRow>(
    'SELECT * FROM lists WHERE id = ? AND board_id = ? AND archived_at IS NULL',
    [row.target_list_id, row.board_id],
  )
  if (!targetList) throw notFound('Intake form not found')

  if (typeof input.title !== 'string') throw badRequest('Title is required')
  const title = sanitizePlainText(input.title, 200)
  if (!title) throw badRequest('Title is required')

  let description = ''
  if (input.description !== undefined && input.description !== null) {
    if (typeof input.description !== 'string') throw badRequest('Description must be text')
    description = sanitizePlainText(input.description, 5000)
  }

  let dueAt: string | null = null
  if (row.allow_due_date && input.dueAt !== undefined && input.dueAt !== null && input.dueAt !== '') {
    if (typeof input.dueAt !== 'string') throw badRequest('Due date must be a valid date string')
    const trimmedDue = input.dueAt.trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmedDue)) {
      dueAt = `${trimmedDue}T17:00:00.000Z`
    } else {
      const parsed = Date.parse(trimmedDue)
      if (Number.isNaN(parsed)) throw badRequest('Due date is not valid')
      dueAt = new Date(parsed).toISOString()
    }
  }

  // Validate allowed custom field values
  const allowedIds = new Set(parseFieldIds(row.field_ids_json))
  const boardFields = new Map(
    listCustomFieldsForBoard(ctx, row.board_id)
      .filter((f) => f.fieldType !== 'people' && allowedIds.has(f.id))
      .map((f) => [f.id, f]),
  )
  const normalizedValues: Array<{ fieldId: string; value: CustomFieldValue }> = []
  if (input.customValues && typeof input.customValues === 'object' && !Array.isArray(input.customValues)) {
    for (const [fieldId, rawVal] of Object.entries(input.customValues as Record<string, unknown>)) {
      const def = boardFields.get(fieldId)
      if (!def) continue // silently ignore fields not exposed on the public form
      const normalized = normalizeCustomFieldValue(def.fieldType, rawVal)
      if (normalized !== null) {
        normalizedValues.push({ fieldId, value: normalized })
      }
    }
  }

  const now = ctx.now().toISOString()
  const cardId = newId('cd')
  let cardNumber = 1

  ctx.db.tx(() => {
    const nextNum =
      (ctx.db.get<{ n: number | null }>('SELECT MAX(number) AS n FROM cards WHERE board_id = ?', [row.board_id])?.n ?? 0) + 1
    cardNumber = nextNum
    const nextPos =
      (ctx.db.get<{ p: number | null }>(
        'SELECT MAX(position) AS p FROM cards WHERE list_id = ? AND archived_at IS NULL',
        [targetList.id],
      )?.p ?? 0) + 1024

    ctx.db.run(
      `INSERT INTO cards (id, board_id, list_id, number, title, description, position, due_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [cardId, row.board_id, targetList.id, cardNumber, title, description, nextPos, dueAt, row.created_by, now, now],
    )

    for (const item of normalizedValues) {
      ctx.db.run(
        'INSERT INTO card_custom_values (card_id, field_id, value_json) VALUES (?, ?, ?) ON CONFLICT(card_id, field_id) DO UPDATE SET value_json = excluded.value_json',
        [cardId, item.fieldId, JSON.stringify(item.value)],
      )
    }

    ctx.db.run('UPDATE board_intake_forms SET submit_count = submit_count + 1, updated_at = ? WHERE id = ?', [now, row.id])
  })

  // Trigger local deterministic card_created rules
  const ruleMember =
    (row.created_by ? ctx.db.get<MemberRow>('SELECT * FROM members WHERE id = ?', [row.created_by]) : undefined) ??
    ctx.db.get<MemberRow>('SELECT * FROM members WHERE workspace_id = ? ORDER BY created_at ASC LIMIT 1', [ctx.workspaceId])
  if (ruleMember) {
    try {
      evaluateBoardRules(ctx, { member: ruleMember, clientId: 'public-intake' }, row.board_id, 'card_created', cardId)
    } catch {
      // Never fail a public submission if a board rule throws
    }
  }

  ctx.bus.publish({ type: 'board', boardId: row.board_id, cardId, clientId: 'public-intake' })
  dispatchBoardWebhookEvent(ctx, row.board_id, 'intake.submitted', {
    cardId,
    cardNumber,
    title,
    slug: row.slug,
    targetListId: targetList.id,
    submittedAt: now,
  })
  return { ok: true, cardNumber, submittedAt: now }
}
