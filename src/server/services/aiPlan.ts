import type { Ctx } from '../context'
import type { BoardDefaultView, BoardViewPreset, CustomFieldType, CustomFieldValue, DependencyType } from '../../shared/types'
import { badRequest, notFound } from '../util/errors'
import { newId } from '../util/ids'
import { createList } from './lists'
import { createChecklist, createCheckItem } from './checklists'
import { createLabel } from './boards'
import { setCardLabel, updateCard } from './cards'
import { createCustomField, setCardCustomValue } from './customFields'
import { createDependency, createTimelineTask } from './timeline'
import { requireBoardAccess } from './permissions'
import { enforceGate, maybeGateApplyAiPlan } from './approvals'
import { getAiPmBoardContext } from './aiPm'
import type { Actor, BoardRow, ListRow, MemberRow } from './rows'
import {
  AiProviderError,
  generateWithProvider,
  providerMeta,
  resolveAiProvider,
  type AiCallOptions,
  type DirectAiProviderId,
} from './aiProviders'

/**
 * In-app BYOAI generation for the AI Project Builder. When a direct provider (Gemini, OpenAI,
 * Anthropic, xAI, or Ollama) is active, Woodstack asks that provider for a strict JSON board schema
 * (lists, labels, custom fields, cards, dependencies, and view preset) and applies it atomically
 * with one-click undo support.
 */

export const AI_PLAN_LIMITS = {
  lists: 20,
  cardsPerList: 100,
  cards: 200,
  checklistItems: 50,
  dependencies: 400,
  labels: 40,
  customFields: 30,
}

const VALID_FIELD_TYPES = new Set<CustomFieldType>([
  'text',
  'number',
  'date',
  'checkbox',
  'select',
  'multi_select',
  'people',
  'url',
])

const VALID_VIEW_PRESETS = new Set<BoardViewPreset>([
  'trello',
  'asana',
  'monday',
  'jira',
  'clickup',
  'smartsheet',
  'airtable',
])

const VALID_DEFAULT_VIEWS = new Set<BoardDefaultView>(['board', 'table', 'timeline', 'gantt', 'calendar'])

const VALID_LABEL_COLORS = new Set(['green', 'yellow', 'orange', 'red', 'purple', 'blue', 'sky', 'lime', 'pink', 'black'])

export interface AiPlanLabel {
  name: string
  color?: string
}

export interface AiPlanCustomField {
  name: string
  fieldType: CustomFieldType
  options?: string[]
}

export interface AiPlanCard {
  title: string
  description?: string
  startDate?: string
  dueDate?: string
  priority?: string
  labels?: string[]
  customValues?: Record<string, CustomFieldValue>
  checklist?: string[]
}

export interface AiPlanList {
  title: string
  cards: AiPlanCard[]
}

export interface AiPlanDependency {
  fromTitle?: string
  toTitle?: string
  fromIndex?: number
  toIndex?: number
  type: DependencyType
  lagDays: number
}

export interface AiPlan {
  summary: string | null
  lists: AiPlanList[]
  labels?: AiPlanLabel[]
  customFields?: AiPlanCustomField[]
  dependencies: AiPlanDependency[]
  viewPreset?: BoardViewPreset | null
  defaultView?: BoardDefaultView | null
}

export const AI_PLAN_SYSTEM_PROMPT = [
  'You are the Woodstack AI Project Builder. Turn the user request into a complete project board schema with lists, labels, custom fields, tasks, dates, dependencies, and a view preset.',
  'Respond with ONE JSON object and nothing else: no markdown, no code fences, no commentary.',
  'The JSON must match this shape exactly:',
  '{',
  '  "summary": string,',
  '  "viewPreset": "trello" | "asana" | "monday" | "jira" | "clickup" | "smartsheet" | "airtable" (optional),',
  '  "defaultView": "board" | "table" | "timeline" | "gantt" | "calendar" (optional),',
  '  "labels": [ { "name": string, "color": "green"|"yellow"|"orange"|"red"|"purple"|"blue"|"sky"|"lime"|"pink"|"black" } ] (optional),',
  '  "customFields": [ { "name": string, "fieldType": "text"|"number"|"date"|"checkbox"|"select"|"multi_select"|"people"|"url", "options": [string] (optional) } ] (optional),',
  '  "lists": [',
  '    {',
  '      "title": string,',
  '      "cards": [',
  '        {',
  '          "title": string,',
  '          "description": string (optional),',
  '          "startDate": "YYYY-MM-DD" (optional),',
  '          "dueDate": "YYYY-MM-DD" (optional),',
  '          "priority": "low" | "medium" | "high" | "urgent" (optional),',
  '          "labels": [string] (optional),',
  '          "customValues": { "<fieldName>": string | number | boolean | [string] } (optional),',
  '          "checklist": [string] (optional)',
  '        }',
  '      ]',
  '    }',
  '  ],',
  '  "dependencies": [',
  '    { "fromTitle": string, "toTitle": string, "type": "FS" | "SS" | "FF" | "SF" (optional, default "FS"), "lagDays": integer (optional, default 0) }',
  '  ] (optional)',
  '}',
  'Rules:',
  '- Each list is a phase or column. Reuse an existing list title from the board context when it fits.',
  '- Every card title must be unique across the whole plan, because dependencies refer to cards by title.',
  '- "fromTitle" is the predecessor card and "toTitle" is the successor card. Both must be titles of cards in "lists" or of existing cards on the board.',
  '- Dependencies must not form a loop.',
  '- Dates must be real calendar dates in YYYY-MM-DD form, and startDate must not be after dueDate.',
  '- Keep the plan focused: at most 12 lists and 60 cards.',
].join('\n')

export function buildAiPlanUserPrompt(
  prompt: string,
  board: { title: string; lists: { title: string }[]; cards: { title: string }[] },
  today: string,
): string {
  const lists = board.lists.map((l) => l.title).slice(0, 50)
  const cards = board.cards.map((c) => c.title).slice(0, 150)
  return [
    `Today is ${today}.`,
    `Board: ${board.title}`,
    `Existing lists: ${lists.length ? JSON.stringify(lists) : '(none)'}`,
    `Existing cards: ${cards.length ? JSON.stringify(cards) : '(none)'}`,
    '',
    'User request:',
    prompt,
  ].join('\n')
}

/** Removes markdown code fences and surrounding prose, returning the JSON object text. */
export function extractJsonObject(raw: string): string {
  let s = String(raw ?? '').trim()
  const fence = s.match(/```(?:json|JSON)?\s*([\s\S]*?)```/)
  if (fence) s = fence[1].trim()
  if (s.startsWith('{') && s.endsWith('}')) return s
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start >= 0 && end > start) return s.slice(start, end + 1)
  return s
}

function fail(path: string, why: string): never {
  throw badRequest(`The AI response was not a valid project plan: ${path} ${why}`)
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function reqTitle(v: unknown, path: string, max = 512): string {
  if (typeof v !== 'string') fail(path, 'must be a string')
  const s = v.trim()
  if (!s) fail(path, 'must not be empty')
  if (s.length > max) fail(path, `must be at most ${max} characters`)
  return s
}

function optString(v: unknown, path: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') fail(path, 'must be a string')
  const s = v.trim()
  if (!s) return undefined
  if (s.length > max) fail(path, `must be at most ${max} characters`)
  return s
}

function optDate(v: unknown, path: string): string | undefined {
  const s = optString(v, path, 40)
  if (s === undefined) return undefined
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/)
  if (!m) fail(path, 'must be a date in YYYY-MM-DD form')
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const dt = new Date(Date.UTC(y, mo - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) fail(path, 'is not a real calendar date')
  return `${m[1]}-${m[2]}-${m[3]}`
}

const PRIORITIES = new Set(['low', 'medium', 'high', 'urgent'])

/** Parses and strictly validates a model response into an AiPlan. Throws a 400 HttpError on any problem. */
export function parseAiPlan(raw: string): AiPlan {
  let data: unknown
  try {
    data = JSON.parse(extractJsonObject(raw))
  } catch {
    throw badRequest('The AI response was not valid JSON')
  }
  if (!isObj(data)) fail('response', 'must be a JSON object')
  const summary = optString(data.summary, 'summary', 2000) ?? null
  if (!Array.isArray(data.lists)) fail('lists', 'must be an array')
  if (data.lists.length === 0) fail('lists', 'must contain at least one list')
  if (data.lists.length > AI_PLAN_LIMITS.lists) fail('lists', `must contain at most ${AI_PLAN_LIMITS.lists} lists`)

  // Optional viewPreset / defaultView
  let viewPreset: BoardViewPreset | null | undefined = undefined
  if (data.viewPreset !== undefined && data.viewPreset !== null && data.viewPreset !== '') {
    const vp = String(data.viewPreset).trim().toLowerCase()
    if (VALID_VIEW_PRESETS.has(vp as BoardViewPreset)) viewPreset = vp as BoardViewPreset
  }
  let defaultView: BoardDefaultView | null | undefined = undefined
  if (data.defaultView !== undefined && data.defaultView !== null && data.defaultView !== '') {
    const dv = String(data.defaultView).trim().toLowerCase()
    if (VALID_DEFAULT_VIEWS.has(dv as BoardDefaultView)) defaultView = dv as BoardDefaultView
  }

  // Optional board-level labels
  const labels: AiPlanLabel[] = []
  if (data.labels !== undefined && data.labels !== null) {
    if (!Array.isArray(data.labels)) fail('labels', 'must be an array')
    if (data.labels.length > AI_PLAN_LIMITS.labels) fail('labels', `must contain at most ${AI_PLAN_LIMITS.labels} labels`)
    data.labels.forEach((lb: unknown, i: number) => {
      const p = `labels[${i}]`
      if (typeof lb === 'string') {
        const name = reqTitle(lb, p, 80)
        labels.push({ name, color: 'blue' })
        return
      }
      if (!isObj(lb)) fail(p, 'must be an object')
      const name = reqTitle(lb.name, `${p}.name`, 80)
      const rawColor = optString(lb.color, `${p}.color`, 30)?.toLowerCase()
      const color = rawColor && VALID_LABEL_COLORS.has(rawColor) ? rawColor : 'blue'
      labels.push({ name, color })
    })
  }

  // Optional board-level custom fields
  const customFields: AiPlanCustomField[] = []
  if (data.customFields !== undefined && data.customFields !== null) {
    if (!Array.isArray(data.customFields)) fail('customFields', 'must be an array')
    if (data.customFields.length > AI_PLAN_LIMITS.customFields) {
      fail('customFields', `must contain at most ${AI_PLAN_LIMITS.customFields} custom fields`)
    }
    data.customFields.forEach((cf: unknown, i: number) => {
      const p = `customFields[${i}]`
      if (!isObj(cf)) fail(p, 'must be an object')
      const name = reqTitle(cf.name, `${p}.name`, 80)
      const rawType = optString(cf.fieldType ?? cf.type, `${p}.fieldType`, 30)?.toLowerCase() ?? 'text'
      if (!VALID_FIELD_TYPES.has(rawType as CustomFieldType)) {
        fail(`${p}.fieldType`, 'must be text, number, date, checkbox, select, multi_select, people, or url')
      }
      let options: string[] | undefined
      if (cf.options !== undefined && cf.options !== null) {
        if (!Array.isArray(cf.options)) fail(`${p}.options`, 'must be an array of strings')
        options = cf.options
          .map((o: unknown, k: number) => reqTitle(o, `${p}.options[${k}]`, 120))
          .slice(0, 50)
      }
      customFields.push({ name, fieldType: rawType as CustomFieldType, ...(options?.length ? { options } : {}) })
    })
  }

  let cardTotal = 0
  const lists: AiPlanList[] = data.lists.map((l: unknown, i: number) => {
    const lp = `lists[${i}]`
    if (!isObj(l)) fail(lp, 'must be an object')
    const title = reqTitle(l.title, `${lp}.title`)
    const rawCards = l.cards === undefined || l.cards === null ? [] : l.cards
    if (!Array.isArray(rawCards)) fail(`${lp}.cards`, 'must be an array')
    if (rawCards.length > AI_PLAN_LIMITS.cardsPerList) fail(`${lp}.cards`, `must contain at most ${AI_PLAN_LIMITS.cardsPerList} cards`)
    const cards: AiPlanCard[] = rawCards.map((c: unknown, j: number) => {
      const cp = `${lp}.cards[${j}]`
      if (!isObj(c)) fail(cp, 'must be an object')
      cardTotal++
      const card: AiPlanCard = { title: reqTitle(c.title, `${cp}.title`) }
      const description = optString(c.description, `${cp}.description`, 20000)
      if (description) card.description = description
      const startDate = optDate(c.startDate ?? c.startAt, `${cp}.startDate`)
      if (startDate) card.startDate = startDate
      const dueDate = optDate(c.dueDate ?? c.dueAt, `${cp}.dueDate`)
      if (dueDate) card.dueDate = dueDate
      if (startDate && dueDate && startDate > dueDate) fail(cp, 'has startDate after dueDate')
      const priority = optString(c.priority, `${cp}.priority`, 20)
      if (priority) {
        const p = priority.toLowerCase()
        if (!PRIORITIES.has(p)) fail(`${cp}.priority`, 'must be low, medium, high, or urgent')
        card.priority = p
      }
      if (c.labels !== undefined && c.labels !== null) {
        if (!Array.isArray(c.labels)) fail(`${cp}.labels`, 'must be an array of strings')
        const cardLabels = c.labels
          .map((lb: unknown, k: number) => reqTitle(lb, `${cp}.labels[${k}]`, 80))
          .slice(0, 12)
        if (cardLabels.length) card.labels = cardLabels
      }
      if (c.customValues !== undefined && c.customValues !== null) {
        if (!isObj(c.customValues)) fail(`${cp}.customValues`, 'must be an object')
        const cv: Record<string, CustomFieldValue> = {}
        for (const [k, v] of Object.entries(c.customValues)) {
          const key = k.trim()
          if (!key) continue
          if (
            v === null ||
            typeof v === 'string' ||
            typeof v === 'number' ||
            typeof v === 'boolean' ||
            (Array.isArray(v) && v.every((x) => typeof x === 'string'))
          ) {
            cv[key] = v as CustomFieldValue
          }
        }
        if (Object.keys(cv).length) card.customValues = cv
      }
      if (c.checklist !== undefined && c.checklist !== null) {
        if (!Array.isArray(c.checklist)) fail(`${cp}.checklist`, 'must be an array of strings')
        if (c.checklist.length > AI_PLAN_LIMITS.checklistItems) fail(`${cp}.checklist`, `must contain at most ${AI_PLAN_LIMITS.checklistItems} items`)
        const items = c.checklist.map((it: unknown, k: number) => reqTitle(it, `${cp}.checklist[${k}]`, 1000))
        if (items.length) card.checklist = items
      }
      return card
    })
    return { title, cards }
  })
  if (cardTotal === 0) fail('lists', 'must contain at least one card')
  if (cardTotal > AI_PLAN_LIMITS.cards) fail('lists', `must contain at most ${AI_PLAN_LIMITS.cards} cards in total`)

  const dependencies: AiPlanDependency[] = []
  if (data.dependencies !== undefined && data.dependencies !== null) {
    if (!Array.isArray(data.dependencies)) fail('dependencies', 'must be an array')
    if (data.dependencies.length > AI_PLAN_LIMITS.dependencies) fail('dependencies', `must contain at most ${AI_PLAN_LIMITS.dependencies} entries`)
    data.dependencies.forEach((d: unknown, i: number) => {
      const dp = `dependencies[${i}]`
      if (!isObj(d)) fail(dp, 'must be an object')
      const hasIdx = typeof d.fromIndex === 'number' && typeof d.toIndex === 'number'
      let fromTitle: string | undefined
      let toTitle: string | undefined
      let fromIndex: number | undefined
      let toIndex: number | undefined
      if (hasIdx) {
        if (!Number.isInteger(d.fromIndex) || (d.fromIndex as number) < 0) fail(`${dp}.fromIndex`, 'must be a non-negative integer')
        if (!Number.isInteger(d.toIndex) || (d.toIndex as number) < 0) fail(`${dp}.toIndex`, 'must be a non-negative integer')
        fromIndex = d.fromIndex as number
        toIndex = d.toIndex as number
      } else {
        fromTitle = reqTitle(d.fromTitle, `${dp}.fromTitle`)
        toTitle = reqTitle(d.toTitle, `${dp}.toTitle`)
      }
      let type: DependencyType = 'FS'
      if (d.type !== undefined && d.type !== null && d.type !== '') {
        const t = String(d.type).trim().toUpperCase()
        if (!['FS', 'SS', 'FF', 'SF'].includes(t)) fail(`${dp}.type`, 'must be FS, SS, FF, or SF')
        type = t as DependencyType
      }
      let lagDays = 0
      if (d.lagDays !== undefined && d.lagDays !== null) {
        if (typeof d.lagDays !== 'number' || !Number.isInteger(d.lagDays)) fail(`${dp}.lagDays`, 'must be an integer')
        if (Math.abs(d.lagDays) > 3650) fail(`${dp}.lagDays`, 'is out of range')
        lagDays = d.lagDays
      }
      dependencies.push({
        ...(fromTitle !== undefined ? { fromTitle } : {}),
        ...(toTitle !== undefined ? { toTitle } : {}),
        ...(fromIndex !== undefined ? { fromIndex } : {}),
        ...(toIndex !== undefined ? { toIndex } : {}),
        type,
        lagDays,
      })
    })
  }
  return {
    summary,
    lists,
    ...(labels.length ? { labels } : {}),
    ...(customFields.length ? { customFields } : {}),
    dependencies,
    ...(viewPreset !== undefined ? { viewPreset } : {}),
    ...(defaultView !== undefined ? { defaultView } : {}),
  }
}

const PRIORITY_COLORS: Record<string, string> = { urgent: 'red', high: 'orange', medium: 'yellow', low: 'green' }
const PRIORITY_NAMES: Record<string, string> = { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' }

interface AiPlanRollbackRecord {
  boardId: string
  createdListIds: string[]
  createdCardIds: string[]
  createdLabelIds: string[]
  createdCustomFieldIds: string[]
  createdDependencyIds: string[]
  prevViewPreset: string | null
  prevDefaultView: string | null
  changedView: boolean
}

const rollbackBatches = new Map<string, AiPlanRollbackRecord>()
const MAX_ROLLBACK_BATCHES = 100

function storeRollbackBatch(batchId: string, record: AiPlanRollbackRecord) {
  rollbackBatches.set(batchId, record)
  if (rollbackBatches.size > MAX_ROLLBACK_BATCHES) {
    const oldest = rollbackBatches.keys().next().value
    if (oldest) rollbackBatches.delete(oldest)
  }
}

export interface ApplyAiPlanResult {
  batchId: string
  listCount: number
  createdCount: number
  checklistCount: number
  labelCount: number
  customFieldCount: number
  dependencyCount: number
  skippedDependencies: number
  viewPreset: BoardViewPreset | null
  defaultView: BoardDefaultView | null
  summary: string
}

function actorForMember(ctx: Ctx, memberId: string): Actor {
  const m = ctx.db.get<MemberRow>('SELECT * FROM members WHERE id = ?', [memberId])
  if (!m) throw badRequest('The member who started this AI job no longer exists')
  return { member: m, clientId: null }
}

/**
 * Creates the plan's lists, labels, custom fields, cards, checklists, custom values, dependencies,
 * and optional view preset on the board inside one SQLite transaction, returning a batchId for
 * one-click undo. Any failure rolls everything back.
 */
export function applyAiPlan(ctx: Ctx, boardId: string, memberId: string, plan: AiPlan, opts?: { bypassApprovalGates?: boolean }): ApplyAiPlanResult {
  const board = ctx.db.get<BoardRow>('SELECT * FROM boards WHERE id = ?', [boardId])
  if (!board) throw badRequest('Board not found')
  const actor: Actor = { ...actorForMember(ctx, memberId), bypassApprovalGates: opts?.bypassApprovalGates }
  enforceGate(maybeGateApplyAiPlan(ctx, actor, boardId, plan))
  const batchId = newId('apb')

  const rollback: AiPlanRollbackRecord = {
    boardId,
    createdListIds: [],
    createdCardIds: [],
    createdLabelIds: [],
    createdCustomFieldIds: [],
    createdDependencyIds: [],
    prevViewPreset: board.view_preset ?? null,
    prevDefaultView: board.default_view ?? null,
    changedView: false,
  }

  const result = ctx.db.tx(() => {
    const openLists = ctx.db.all<ListRow>(
      'SELECT * FROM lists WHERE board_id = ? AND archived_at IS NULL ORDER BY position, id',
      [boardId],
    )
    const listByTitle = new Map<string, string>()
    for (const l of openLists) {
      const k = l.title.trim().toLowerCase()
      if (!listByTitle.has(k)) listByTitle.set(k, l.id)
    }

    // Existing labels by lowercased name
    const labelByName = new Map<string, string>()
    for (const lb of ctx.db.all<{ id: string; name: string }>('SELECT id, name FROM labels WHERE board_id = ?', [boardId])) {
      if (lb.name.trim()) labelByName.set(lb.name.trim().toLowerCase(), lb.id)
    }

    let labelCount = 0
    const ensureLabel = (name: string, color = 'blue'): string => {
      const k = name.trim().toLowerCase()
      const existing = labelByName.get(k)
      if (existing) return existing
      const created = createLabel(ctx, actor, boardId, { name: name.trim(), color }) as { id: string }
      labelByName.set(k, created.id)
      rollback.createdLabelIds.push(created.id)
      labelCount++
      return created.id
    }

    for (const lb of plan.labels ?? []) {
      ensureLabel(lb.name, lb.color ?? 'blue')
    }

    // Existing custom fields by lowercased name
    const fieldByName = new Map<string, { id: string; fieldType: CustomFieldType }>()
    for (const cf of ctx.db.all<{ id: string; name: string; field_type: CustomFieldType }>(
      'SELECT id, name, field_type FROM custom_field_defs WHERE board_id = ?',
      [boardId],
    )) {
      fieldByName.set(cf.name.trim().toLowerCase(), { id: cf.id, fieldType: cf.field_type })
    }

    let customFieldCount = 0
    for (const cf of plan.customFields ?? []) {
      const k = cf.name.trim().toLowerCase()
      if (!fieldByName.has(k)) {
        const created = createCustomField(ctx, actor, boardId, {
          name: cf.name,
          fieldType: cf.fieldType,
          options: cf.options,
        })
        fieldByName.set(k, { id: created.id, fieldType: created.fieldType })
        rollback.createdCustomFieldIds.push(created.id)
        customFieldCount++
      }
    }

    // Existing cards can be dependency endpoints too.
    const cardByTitle = new Map<string, string>()
    for (const c of ctx.db.all<{ id: string; title: string }>(
      'SELECT id, title FROM cards WHERE board_id = ? AND archived_at IS NULL ORDER BY created_at, id',
      [boardId],
    )) {
      const k = c.title.trim().toLowerCase()
      if (!cardByTitle.has(k)) cardByTitle.set(k, c.id)
    }

    let listCount = 0
    let createdCount = 0
    let checklistCount = 0
    let dependencyCount = 0
    let skippedDependencies = 0
    const createdCardsInOrder: string[] = []

    for (const list of plan.lists) {
      const key = list.title.toLowerCase()
      let listId = listByTitle.get(key)
      if (!listId) {
        listId = createList(ctx, actor, boardId, { title: list.title }).id
        listByTitle.set(key, listId)
        rollback.createdListIds.push(listId)
        listCount++
      }
      for (const c of list.cards) {
        const card = createTimelineTask(ctx, actor, boardId, {
          title: c.title,
          listId,
          startAt: c.startDate,
          dueAt: c.dueDate,
        })
        createdCount++
        rollback.createdCardIds.push(card.id)
        createdCardsInOrder.push(card.id)
        if (c.description) updateCard(ctx, actor, card.id, { description: c.description })
        const titleKey = c.title.toLowerCase()
        cardByTitle.set(titleKey, card.id)
        if (c.priority) {
          const name = PRIORITY_NAMES[c.priority]
          const lid = ensureLabel(name, PRIORITY_COLORS[c.priority])
          setCardLabel(ctx, actor, card.id, lid, true)
        }
        if (c.labels?.length) {
          for (const lbName of c.labels) {
            const lid = ensureLabel(lbName)
            setCardLabel(ctx, actor, card.id, lid, true)
          }
        }
        if (c.customValues) {
          for (const [fieldName, val] of Object.entries(c.customValues)) {
            const def = fieldByName.get(fieldName.trim().toLowerCase())
            if (!def) continue
            try {
              setCardCustomValue(ctx, actor, card.id, def.id, val)
            } catch {
              // Ignore mismatched individual values from AI rather than failing whole plan
            }
          }
        }
        if (c.checklist?.length) {
          const cl = createChecklist(ctx, actor, card.id, { title: 'Checklist' })
          for (const item of c.checklist) createCheckItem(ctx, actor, cl.id, { text: item })
          checklistCount++
        }
      }
    }

    const seen = new Set<string>()
    for (const d of plan.dependencies) {
      const pred =
        d.fromIndex !== undefined
          ? createdCardsInOrder[d.fromIndex]
          : d.fromTitle
            ? cardByTitle.get(d.fromTitle.toLowerCase())
            : undefined
      const succ =
        d.toIndex !== undefined
          ? createdCardsInOrder[d.toIndex]
          : d.toTitle
            ? cardByTitle.get(d.toTitle.toLowerCase())
            : undefined
      if (!pred || !succ || pred === succ) {
        skippedDependencies++
        continue
      }
      const sig = pred + '>' + succ
      if (seen.has(sig)) {
        skippedDependencies++
        continue
      }
      seen.add(sig)
      try {
        const dep = createDependency(ctx, actor, boardId, {
          predecessorCardId: pred,
          successorCardId: succ,
          depType: d.type,
          lagDays: d.lagDays,
          autoSchedule: false,
        })
        rollback.createdDependencyIds.push(dep.dependency.id)
        dependencyCount++
      } catch (err) {
        // Duplicate or circular links from the model are skipped rather than failing the whole plan.
        if (err && typeof err === 'object' && (err as { status?: number }).status === 400) skippedDependencies++
        else throw err
      }
    }

    if (plan.viewPreset !== undefined || plan.defaultView !== undefined) {
      const nextVp = plan.viewPreset !== undefined ? plan.viewPreset : board.view_preset ?? null
      const nextDv = plan.defaultView !== undefined ? plan.defaultView : board.default_view ?? null
      ctx.db.run('UPDATE boards SET view_preset = ?, default_view = ? WHERE id = ?', [nextVp, nextDv, boardId])
      rollback.changedView = true
    }

    const parts: string[] = []
    if (listCount) parts.push(`${listCount} ${listCount === 1 ? 'list' : 'lists'}`)
    parts.push(`${createdCount} ${createdCount === 1 ? 'card' : 'cards'}`)
    if (customFieldCount) parts.push(`${customFieldCount} ${customFieldCount === 1 ? 'custom field' : 'custom fields'}`)
    if (labelCount) parts.push(`${labelCount} ${labelCount === 1 ? 'label' : 'labels'}`)
    if (checklistCount) parts.push(`${checklistCount} ${checklistCount === 1 ? 'checklist' : 'checklists'}`)
    if (dependencyCount) parts.push(`${dependencyCount} ${dependencyCount === 1 ? 'dependency' : 'dependencies'}`)
    const counts = 'Created ' + parts.join(', ')
    const summary = plan.summary ? `${plan.summary} (${counts})` : counts
    return {
      batchId,
      listCount,
      createdCount,
      checklistCount,
      labelCount,
      customFieldCount,
      dependencyCount,
      skippedDependencies,
      viewPreset: plan.viewPreset ?? null,
      defaultView: plan.defaultView ?? null,
      summary,
    }
  })

  storeRollbackBatch(batchId, rollback)
  ctx.bus.publish({ type: 'board', boardId, clientId: null })
  return result
}

export interface UndoAiPlanResult {
  batchId: string
  removedCards: number
  removedLists: number
  removedLabels: number
  removedCustomFields: number
  removedDependencies: number
  restoredView: boolean
}

/** Reverts an applied AI plan batch atomically in one click. */
export function undoAiPlanBatch(ctx: Ctx, actor: Actor, boardId: string, batchId: string): UndoAiPlanResult {
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  const rec = rollbackBatches.get(batchId)
  if (!rec || rec.boardId !== boardId) throw notFound('AI plan batch not found or already undone')

  const undone = ctx.db.tx(() => {
    let removedDependencies = 0
    for (const id of rec.createdDependencyIds) {
      removedDependencies += ctx.db.run('DELETE FROM card_dependencies WHERE id = ? AND board_id = ?', [id, boardId]).changes
    }
    let removedCards = 0
    for (const id of rec.createdCardIds) {
      removedCards += ctx.db.run('DELETE FROM cards WHERE id = ? AND board_id = ?', [id, boardId]).changes
    }
    let removedLists = 0
    for (const id of rec.createdListIds) {
      removedLists += ctx.db.run('DELETE FROM lists WHERE id = ? AND board_id = ?', [id, boardId]).changes
    }
    let removedLabels = 0
    for (const id of rec.createdLabelIds) {
      removedLabels += ctx.db.run('DELETE FROM labels WHERE id = ? AND board_id = ?', [id, boardId]).changes
    }
    let removedCustomFields = 0
    for (const id of rec.createdCustomFieldIds) {
      removedCustomFields += ctx.db.run('DELETE FROM custom_field_defs WHERE id = ? AND board_id = ?', [id, boardId]).changes
    }
    if (rec.changedView) {
      ctx.db.run('UPDATE boards SET view_preset = ?, default_view = ? WHERE id = ?', [
        rec.prevViewPreset,
        rec.prevDefaultView,
        boardId,
      ])
    }
    return {
      batchId,
      removedCards,
      removedLists,
      removedLabels,
      removedCustomFields,
      removedDependencies,
      restoredView: rec.changedView,
    }
  })

  rollbackBatches.delete(batchId)
  ctx.bus.publish({ type: 'board', boardId, clientId: actor.clientId })
  return undone
}

export interface AiPlanPreviewResult {
  plan: AiPlan
  source: 'ai' | 'heuristic'
  diff: {
    newLists: string[]
    reusedLists: string[]
    newLabels: string[]
    newCustomFields: Array<{ name: string; fieldType: CustomFieldType }>
    cardCount: number
    dependencyCount: number
    viewPreset: BoardViewPreset | null
    defaultView: BoardDefaultView | null
  }
}

export function buildAiPlanDiff(ctx: Ctx, boardId: string, plan: AiPlan): AiPlanPreviewResult['diff'] {
  const existingLists = new Set(
    ctx.db
      .all<{ title: string }>('SELECT title FROM lists WHERE board_id = ? AND archived_at IS NULL', [boardId])
      .map((l) => l.title.trim().toLowerCase()),
  )
  const existingLabels = new Set(
    ctx.db
      .all<{ name: string }>('SELECT name FROM labels WHERE board_id = ?', [boardId])
      .map((l) => l.name.trim().toLowerCase()),
  )
  const existingFields = new Set(
    ctx.db
      .all<{ name: string }>('SELECT name FROM custom_field_defs WHERE board_id = ?', [boardId])
      .map((f) => f.name.trim().toLowerCase()),
  )

  const newLists: string[] = []
  const reusedLists: string[] = []
  for (const l of plan.lists) {
    if (existingLists.has(l.title.trim().toLowerCase())) reusedLists.push(l.title)
    else newLists.push(l.title)
  }
  const newLabelSet = new Set<string>()
  for (const lb of plan.labels ?? []) {
    if (!existingLabels.has(lb.name.trim().toLowerCase())) newLabelSet.add(lb.name)
  }
  for (const l of plan.lists) {
    for (const c of l.cards) {
      for (const lb of c.labels ?? []) {
        if (!existingLabels.has(lb.trim().toLowerCase())) newLabelSet.add(lb)
      }
      if (c.priority) {
        const pn = PRIORITY_NAMES[c.priority]
        if (pn && !existingLabels.has(pn.toLowerCase())) newLabelSet.add(pn)
      }
    }
  }
  const newCustomFields = (plan.customFields ?? [])
    .filter((f) => !existingFields.has(f.name.trim().toLowerCase()))
    .map((f) => ({ name: f.name, fieldType: f.fieldType }))

  const cardCount = plan.lists.reduce((sum, l) => sum + l.cards.length, 0)
  return {
    newLists,
    reusedLists,
    newLabels: [...newLabelSet],
    newCustomFields,
    cardCount,
    dependencyCount: plan.dependencies.length,
    viewPreset: plan.viewPreset ?? null,
    defaultView: plan.defaultView ?? null,
  }
}

/** Deterministic fallback board schema generator when no external BYOAI provider is configured. */
export function buildHeuristicAiPlan(prompt: string, today: string): AiPlan {
  const cleanPrompt = prompt.trim() || 'New Project'
  const addDaysStr = (base: string, days: number) => {
    const dt = new Date(`${base}T00:00:00Z`)
    dt.setUTCDate(dt.getUTCDate() + days)
    return dt.toISOString().slice(0, 10)
  }
  const lower = cleanPrompt.toLowerCase()
  const defaultView: BoardDefaultView =
    lower.includes('gantt') || lower.includes('timeline') || lower.includes('schedule')
      ? 'timeline'
      : lower.includes('table') || lower.includes('sheet') || lower.includes('tracker')
        ? 'table'
        : 'board'

  return {
    summary: `Starter board schema for: ${cleanPrompt.slice(0, 120)}`,
    defaultView,
    labels: [
      { name: 'Milestone', color: 'orange' },
      { name: 'Core', color: 'blue' },
      { name: 'Review', color: 'purple' },
    ],
    customFields: [
      { name: 'Effort (hrs)', fieldType: 'number' },
      { name: 'Status', fieldType: 'select', options: ['Not Started', 'In Progress', 'Blocked', 'Done'] },
      { name: 'Approved', fieldType: 'checkbox' },
    ],
    lists: [
      {
        title: 'Planning',
        cards: [
          {
            title: 'Define scope & success criteria',
            startDate: addDaysStr(today, 0),
            dueDate: addDaysStr(today, 3),
            priority: 'high',
            labels: ['Core'],
            customValues: { 'Effort (hrs)': 8, Status: 'In Progress', Approved: false },
          },
          {
            title: 'Stakeholder kickoff & sign-off',
            startDate: addDaysStr(today, 4),
            dueDate: addDaysStr(today, 5),
            priority: 'medium',
            labels: ['Milestone'],
            customValues: { 'Effort (hrs)': 4, Status: 'Not Started', Approved: false },
          },
        ],
      },
      {
        title: 'Execution',
        cards: [
          {
            title: 'Build core deliverables',
            startDate: addDaysStr(today, 6),
            dueDate: addDaysStr(today, 14),
            priority: 'high',
            labels: ['Core'],
            customValues: { 'Effort (hrs)': 24, Status: 'Not Started', Approved: false },
          },
          {
            title: 'QA & readiness review',
            startDate: addDaysStr(today, 15),
            dueDate: addDaysStr(today, 18),
            priority: 'medium',
            labels: ['Review'],
            customValues: { 'Effort (hrs)': 10, Status: 'Not Started', Approved: false },
          },
        ],
      },
      {
        title: 'Launch',
        cards: [
          {
            title: 'Production launch & handoff',
            startDate: addDaysStr(today, 19),
            dueDate: addDaysStr(today, 21),
            priority: 'urgent',
            labels: ['Milestone'],
            customValues: { 'Effort (hrs)': 6, Status: 'Not Started', Approved: false },
          },
        ],
      },
    ],
    dependencies: [
      { fromTitle: 'Define scope & success criteria', toTitle: 'Stakeholder kickoff & sign-off', type: 'FS', lagDays: 0 },
      { fromTitle: 'Stakeholder kickoff & sign-off', toTitle: 'Build core deliverables', type: 'FS', lagDays: 0 },
      { fromTitle: 'Build core deliverables', toTitle: 'QA & readiness review', type: 'FS', lagDays: 0 },
      { fromTitle: 'QA & readiness review', toTitle: 'Production launch & handoff', type: 'FS', lagDays: 0 },
    ],
  }
}

/** Generates a full-board schema preview (via active BYOAI provider or deterministic heuristic fallback). */
export async function previewAiPlan(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  prompt: string,
  opts: AiCallOptions & { env?: NodeJS.ProcessEnv } = {},
): Promise<AiPlanPreviewResult> {
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  const trimmed = prompt.trim()
  if (!trimmed) throw badRequest('Please enter a prompt to preview a board plan')
  const today = ctx.now().toISOString().slice(0, 10)
  const env = opts.env ?? process.env
  const resolved = resolveAiProvider(ctx, env)
  const provider = resolved.provider

  if (
    (provider === 'gemini' || provider === 'openai' || provider === 'anthropic' || provider === 'xai' || provider === 'ollama') &&
    resolved.ready &&
    !resolved.keyUnreadable
  ) {
    const board = getAiPmBoardContext(ctx, boardId)
    const text = await generateWithProvider(
      {
        provider,
        model: resolved.model,
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
        system: AI_PLAN_SYSTEM_PROMPT,
        user: buildAiPlanUserPrompt(trimmed, board, today),
      },
      { fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs ?? 120_000 },
    )
    const plan = parseAiPlan(text)
    return { plan, source: 'ai', diff: buildAiPlanDiff(ctx, boardId, plan) }
  }

  const plan = buildHeuristicAiPlan(trimmed, today)
  return { plan, source: 'heuristic', diff: buildAiPlanDiff(ctx, boardId, plan) }
}

export interface DirectGenerationResult extends ApplyAiPlanResult {
  provider: DirectAiProviderId
  model: string | null
}

/** Calls the active direct provider for a plan and applies it to the board. */
export async function runDirectAiPlan(
  ctx: Ctx,
  boardId: string,
  memberId: string,
  prompt: string,
  opts: AiCallOptions & { env?: NodeJS.ProcessEnv } = {},
): Promise<DirectGenerationResult> {
  const env = opts.env ?? process.env
  const resolved = resolveAiProvider(ctx, env)
  const provider = resolved.provider
  if (provider !== 'gemini' && provider !== 'openai' && provider !== 'anthropic' && provider !== 'xai' && provider !== 'ollama') {
    throw new AiProviderError('No direct AI provider is active')
  }
  if (resolved.keyUnreadable) {
    throw new AiProviderError('The saved AI API key could not be decrypted. An admin should save it again in AI Connectors.')
  }
  if (!resolved.ready) {
    throw new AiProviderError(`${providerMeta(provider).label} is selected but no API key is saved`)
  }
  const board = getAiPmBoardContext(ctx, boardId)
  const today = ctx.now().toISOString().slice(0, 10)
  const text = await generateWithProvider(
    {
      provider,
      model: resolved.model,
      baseUrl: resolved.baseUrl,
      apiKey: resolved.apiKey,
      system: AI_PLAN_SYSTEM_PROMPT,
      user: buildAiPlanUserPrompt(prompt, board, today),
    },
    { fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs ?? 120_000 },
  )
  const plan = parseAiPlan(text)
  const applied = applyAiPlan(ctx, boardId, memberId, plan)
  return { ...applied, provider, model: resolved.model }
}
