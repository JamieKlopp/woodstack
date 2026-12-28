import type { Ctx } from '../context'
import type { CustomFieldDef, CustomFieldType, CustomFieldValue } from '../../shared/types'
import { badRequest, notFound } from '../util/errors'
import { newId } from '../util/ids'
import { requireBoardAccess } from './permissions'
import { enforceGate, maybeGateAgentWrite } from './approvals'
import type { Actor, CardRow, CustomFieldDefRow, MemberRow } from './rows'

export const CUSTOM_FIELD_TYPES: readonly CustomFieldType[] = [
  'text',
  'number',
  'date',
  'checkbox',
  'select',
  'multi_select',
  'people',
  'url',
]

export function isCustomFieldType(v: unknown): v is CustomFieldType {
  return typeof v === 'string' && (CUSTOM_FIELD_TYPES as readonly string[]).includes(v)
}

export function customFieldDefDto(row: CustomFieldDefRow): CustomFieldDef {
  let options: string[] = []
  try {
    const parsed = JSON.parse(row.options_json)
    if (Array.isArray(parsed)) options = parsed.filter((x): x is string => typeof x === 'string')
  } catch {
    options = []
  }
  return {
    id: row.id,
    boardId: row.board_id,
    name: row.name,
    fieldType: row.field_type,
    options,
    position: row.position,
    sourceId: row.source_id,
    createdAt: row.created_at,
  }
}

export function listCustomFieldsForBoard(ctx: Ctx, boardId: string): CustomFieldDef[] {
  const rows = ctx.db.all<CustomFieldDefRow>(
    'SELECT * FROM custom_field_defs WHERE board_id = ? ORDER BY position, created_at, id',
    [boardId],
  )
  return rows.map(customFieldDefDto)
}

export function listCustomFields(ctx: Ctx, member: MemberRow, boardId: string): CustomFieldDef[] {
  requireBoardAccess(ctx, member, boardId, 'view')
  return listCustomFieldsForBoard(ctx, boardId)
}

function cleanOptions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim().slice(0, 120)
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= 100) break
  }
  return out
}

export function createCustomField(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  input: { name: string; fieldType: CustomFieldType; options?: string[]; position?: number },
): CustomFieldDef {
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: boardId,
      cardId: null,
      operation: 'agent_change',
      summary: 'Create custom field "' + String(input.name ?? '').slice(0, 120) + '"',
      payload: { kind: 'create_custom_field', boardId, input },
      before: null,
      after: { name: input.name, fieldType: input.fieldType },
    }),
  )
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  const name = input.name.trim().slice(0, 120)
  if (!name) throw badRequest('Custom field name cannot be empty')
  if (!isCustomFieldType(input.fieldType)) throw badRequest('Invalid custom field type')
  const options = cleanOptions(input.options)
  const maxPos = ctx.db.get<{ p: number | null }>('SELECT MAX(position) AS p FROM custom_field_defs WHERE board_id = ?', [boardId])
  const position = typeof input.position === 'number' && Number.isFinite(input.position) ? input.position : (maxPos?.p ?? 0) + 1024
  const now = ctx.now().toISOString()
  const id = newId('cf')
  ctx.db.run(
    'INSERT INTO custom_field_defs (id, board_id, name, field_type, options_json, position, source_id, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)',
    [id, boardId, name, input.fieldType, JSON.stringify(options), position, now],
  )
  ctx.bus.publish({ type: 'board', boardId, clientId: actor.clientId })
  const row = ctx.db.get<CustomFieldDefRow>('SELECT * FROM custom_field_defs WHERE id = ?', [id])!
  return customFieldDefDto(row)
}

export function updateCustomField(
  ctx: Ctx,
  actor: Actor,
  fieldId: string,
  patch: { name?: string; fieldType?: CustomFieldType; options?: string[]; position?: number },
): CustomFieldDef {
  {
    const existing = ctx.db.get<CustomFieldDefRow>('SELECT * FROM custom_field_defs WHERE id = ?', [fieldId])
    if (existing) {
  enforceGate(
      maybeGateAgentWrite(ctx, actor, {
        boardId: existing.board_id,
        cardId: null,
        operation: 'agent_change',
        summary: 'Update custom field "' + existing.name + '"',
        payload: { kind: 'update_custom_field', fieldId, patch },
        before: { fieldId, name: existing.name },
        after: { fieldId, name: patch.name ?? existing.name },
      }),
    )
    }
  }
  const row = ctx.db.get<CustomFieldDefRow>('SELECT * FROM custom_field_defs WHERE id = ?', [fieldId])
  if (!row) throw notFound('Custom field not found')
  requireBoardAccess(ctx, actor.member, row.board_id, 'edit')
  const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 120) : row.name
  if (!nextName) throw badRequest('Custom field name cannot be empty')
  const nextType = patch.fieldType !== undefined ? patch.fieldType : row.field_type
  if (!isCustomFieldType(nextType)) throw badRequest('Invalid custom field type')
  const nextOptions = patch.options !== undefined ? JSON.stringify(cleanOptions(patch.options)) : row.options_json
  const nextPos = patch.position !== undefined && Number.isFinite(patch.position) ? patch.position : row.position
  ctx.db.run(
    'UPDATE custom_field_defs SET name = ?, field_type = ?, options_json = ?, position = ? WHERE id = ?',
    [nextName, nextType, nextOptions, nextPos, fieldId],
  )
  ctx.bus.publish({ type: 'board', boardId: row.board_id, clientId: actor.clientId })
  return customFieldDefDto(ctx.db.get<CustomFieldDefRow>('SELECT * FROM custom_field_defs WHERE id = ?', [fieldId])!)
}

export function deleteCustomField(ctx: Ctx, actor: Actor, fieldId: string): void {
  const row = ctx.db.get<CustomFieldDefRow>('SELECT * FROM custom_field_defs WHERE id = ?', [fieldId])
  if (!row) throw notFound('Custom field not found')
  requireBoardAccess(ctx, actor.member, row.board_id, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: row.board_id,
      cardId: null,
      operation: 'agent_change',
      summary: 'Delete custom field "' + row.name + '"',
      payload: { kind: 'delete_custom_field', fieldId },
      before: { fieldId, name: row.name },
      after: { fieldId, deleted: true },
    }),
  )
  ctx.db.run('DELETE FROM custom_field_defs WHERE id = ?', [fieldId])
  ctx.bus.publish({ type: 'board', boardId: row.board_id, clientId: actor.clientId })
}

export function normalizeCustomFieldValue(fieldType: CustomFieldType, raw: unknown): CustomFieldValue {
  if (raw === null || raw === undefined) return null
  if (fieldType === 'checkbox') {
    if (typeof raw === 'boolean') return raw
    if (typeof raw === 'number') return raw !== 0
    if (typeof raw === 'string') {
      const s = raw.trim().toLowerCase()
      if (!s) return null
      if (['true', 'yes', '1', 'x', 'checked', 'done'].includes(s)) return true
      if (['false', 'no', '0', 'unchecked'].includes(s)) return false
    }
    throw badRequest('Checkbox field requires a boolean value')
  }
  if (fieldType === 'number') {
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) throw badRequest('Number field requires a finite number')
      return raw
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (!trimmed) return null
      const cleaned = trimmed.replace(/[$,%\s]/g, '').replace(/,/g, '')
      const n = Number(cleaned)
      if (!Number.isFinite(n)) throw badRequest('Number field requires a numeric value')
      return n
    }
    throw badRequest('Number field requires a numeric value')
  }
  if (fieldType === 'multi_select' || fieldType === 'people') {
    if (Array.isArray(raw)) {
      const arr = raw.map((x) => String(x).trim().slice(0, 120)).filter(Boolean)
      return arr.length ? arr : null
    }
    if (typeof raw === 'string') {
      const arr = raw.split(',').map((s) => s.trim().slice(0, 120)).filter(Boolean)
      return arr.length ? arr : null
    }
    throw badRequest(fieldType + ' field requires a list of values')
  }
  if (typeof raw !== 'string') throw badRequest(fieldType + ' field requires text')
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (fieldType === 'url') {
    if (!/^https?:\/\//i.test(trimmed)) throw badRequest('URL field must start with http:// or https://')
    return trimmed.slice(0, 2000)
  }
  if (fieldType === 'date') {
    const parsed = Date.parse(trimmed)
    if (Number.isNaN(parsed)) throw badRequest('Date field requires a valid date')
    return trimmed.slice(0, 64)
  }
  return trimmed.slice(0, 2000)
}

export function setCardCustomValue(
  ctx: Ctx,
  actor: Actor,
  cardId: string,
  fieldId: string,
  rawValue: unknown,
): Record<string, CustomFieldValue> {
  const card = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [cardId])
  if (!card) throw notFound('Card not found')
  requireBoardAccess(ctx, actor.member, card.board_id, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Update custom field on "' + card.title + '"',
      payload: { kind: 'set_custom_value', cardId, fieldId, rawValue },
      before: { cardTitle: card.title, fieldId },
      after: { cardTitle: card.title, fieldId, value: rawValue ?? null },
    }),
  )
  const field = ctx.db.get<CustomFieldDefRow>('SELECT * FROM custom_field_defs WHERE id = ?', [fieldId])
  if (!field || field.board_id !== card.board_id) throw notFound('Custom field not found on this board')
  const value = normalizeCustomFieldValue(field.field_type, rawValue)
  const now = ctx.now().toISOString()
  ctx.db.tx(() => {
    if (value === null) {
      ctx.db.run('DELETE FROM card_custom_values WHERE card_id = ? AND field_id = ?', [cardId, fieldId])
    } else {
      ctx.db.run(
        'INSERT INTO card_custom_values (card_id, field_id, value_json) VALUES (?, ?, ?) ON CONFLICT(card_id, field_id) DO UPDATE SET value_json = excluded.value_json',
        [cardId, fieldId, JSON.stringify(value)],
      )
    }
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [now, cardId])
  })
  ctx.bus.publish({ type: 'board', boardId: card.board_id, cardId, clientId: actor.clientId })
  const rows = ctx.db.all<{ field_id: string; value_json: string }>(
    'SELECT field_id, value_json FROM card_custom_values WHERE card_id = ?',
    [cardId],
  )
  const out: Record<string, CustomFieldValue> = {}
  for (const r of rows) {
    try {
      out[r.field_id] = JSON.parse(r.value_json) as CustomFieldValue
    } catch {
      out[r.field_id] = r.value_json
    }
  }
  return out
}
