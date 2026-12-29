/** Display-only labels and times for Control Tower. Stored proposals and audit records stay unchanged. */

const FIELD_LABELS: Record<string, string> = {
  cardTitle: 'Card',
  title: 'Title',
  dueAt: 'Due date',
  startAt: 'Start date',
  due_at: 'Due date',
  start_at: 'Start date',
  dueComplete: 'Completed',
  percentComplete: 'Progress',
  isMilestone: 'Milestone',
  listId: 'List',
  listTitle: 'List name',
  boardId: 'Board',
  boardTitle: 'Board name',
  cardId: 'Card',
  cardIds: 'Cards',
  parentCardId: 'Parent card',
  assigneeId: 'Assignee',
  mentionedUserId: 'Person filter',
  assignedUserId: 'Person filter',
  mentionedMember: 'Mention filter',
  assignmentFilter: 'Assignment filter',
  mentionAndAssignmentFilter: 'Mention and assignment filter',
  assigneeIds: 'Assignees',
  index: 'Position',
  depType: 'Dependency type',
  lagDays: 'Lag (days)',
  schedule_shift: 'Schedule shift',
  move_done_blocked: 'Move to Done / Blocked',
  delete_card: 'Delete / Archive',
  bulk_update: 'Bulk update',
  agent_write: 'Agent write',
  all_call: 'Everyone',
  wipLimit: 'WIP limit',
  url: 'URL',
  id: 'ID',
}

/** Display Start before Due, keeping Due next to its related fields. */
export function startBeforeDue<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const result = [...items]
  const start = result.findIndex((item) => ['startAt', 'start_at'].includes(keyOf(item)))
  const due = result.findIndex((item) => ['dueAt', 'due_at'].includes(keyOf(item)))
  if (due >= 0 && start > due) {
    const [item] = result.splice(start, 1)
    result.splice(due, 0, item)
  }
  return result
}

export function formatFieldLabel(key: string): string {
  if (Object.prototype.hasOwnProperty.call(FIELD_LABELS, key)) return FIELD_LABELS[key]
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_.:-]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
  if (!words) return ''
  const lower = words
    .split(' ')
    .map((w) => {
      if (/^(id|ids)$/i.test(w)) return w.toUpperCase()
      if (/^(url|api|mcp|wip)$/i.test(w)) return w.toUpperCase()
      return w.toLowerCase()
    })
    .join(' ')
  return lower.charAt(0).toUpperCase() + lower.slice(1)
}

const ISO_DATETIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/

export function parseDisplayDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null
  const day = DATE_ONLY.exec(value)
  let d: Date
  if (day) {
    d = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
    if (d.getFullYear() !== Number(day[1]) || d.getMonth() !== Number(day[2]) - 1 || d.getDate() !== Number(day[3])) return null
  } else {
    const whole = new RegExp('^(?:' + ISO_DATETIME.source + ')$')
    if (!whole.test(value)) return null
    d = new Date(value)
  }
  return Number.isNaN(d.getTime()) ? null : d
}

export interface TimeFormatOptions {
  now?: number
  locale?: string
  timeZone?: string
}

/** Full timestamp in the user's locale and time zone, including the zone abbreviation. */
export function formatFullTimestamp(value: string | null | undefined, opts: TimeFormatOptions = {}): string {
  if (!value) return ''
  const d = parseDisplayDate(value)
  if (!d) return value
  if (DATE_ONLY.test(value)) {
    return new Intl.DateTimeFormat(opts.locale, { dateStyle: 'full' }).format(d)
  }
  return new Intl.DateTimeFormat(opts.locale, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
    ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
  }).format(d)
}

export function formatRelativeTime(value: string | null | undefined, opts: TimeFormatOptions = {}): string {
  if (!value) return '—'
  const d = parseDisplayDate(value)
  if (!d) return value
  const now = opts.now ?? Date.now()
  const diff = d.getTime() - now
  const abs = Math.abs(diff)
  if (abs < 45_000) return 'just now'
  const minutes = Math.round(abs / 60_000)
  let amount: number
  let unit: Intl.RelativeTimeFormatUnit
  if (minutes < 60) {
    amount = Math.max(1, minutes)
    unit = 'minute'
  } else if (Math.round(abs / 3_600_000) < 24) {
    amount = Math.round(abs / 3_600_000)
    unit = 'hour'
  } else if (Math.round(abs / 86_400_000) < 30) {
    amount = Math.round(abs / 86_400_000)
    unit = 'day'
  } else if (Math.round(abs / 86_400_000) < 365) {
    amount = Math.max(1, Math.round(abs / (30 * 86_400_000)))
    unit = 'month'
  } else {
    amount = Math.max(1, Math.round(abs / (365 * 86_400_000)))
    unit = 'year'
  }
  return new Intl.RelativeTimeFormat(opts.locale, { numeric: 'auto' }).format(diff < 0 ? -amount : amount, unit)
}

export function formatSummaryText(text: string, opts: TimeFormatOptions = {}): string {
  return text.replace(ISO_DATETIME, (match) => {
    const d = parseDisplayDate(match)
    return d ? formatRelativeTime(match, opts) : match
  })
}

/** Tooltip for a summary: original date values expanded into full local timestamps. */
export function formatSummaryTitle(text: string, opts: TimeFormatOptions = {}): string {
  return text.replace(ISO_DATETIME, (match) => formatFullTimestamp(match, opts))
}

const ENUM_FIELDS = new Set(['actionType', 'operation', 'triggerType', 'intent'])
const DATE_FIELD = /(At|_at|Date|_date|Day|deadline|nextTarget)$/i

export function isDateValue(value: unknown, field = ''): value is string {
  if (typeof value !== 'string' || !parseDisplayDate(value)) return false
  return !DATE_ONLY.test(value) || DATE_FIELD.test(field) || ['from', 'to', 'before', 'after'].includes(field)
}

export function formatDiffValue(value: unknown, field = '', opts: TimeFormatOptions = {}): string {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (isDateValue(value, field)) return formatRelativeTime(value, opts)
  if (typeof value === 'string') {
    if (ENUM_FIELDS.has(field) && /^[a-z]+(?:_[a-z0-9]+)+$/.test(value)) return formatFieldLabel(value)
    return formatSummaryText(value, opts)
  }
  if (typeof value === 'number') return String(value)
  try {
    return formatSummaryText(JSON.stringify(value), opts)
  } catch {
    return String(value)
  }
}

export function formatDiffTitle(value: unknown, field = '', opts: TimeFormatOptions = {}): string | undefined {
  if (value === null || value === undefined || value === '') return undefined
  if (isDateValue(value, field)) return formatFullTimestamp(value, opts)
  try {
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
    return formatSummaryTitle(text, opts)
  } catch {
    return String(value)
  }
}

export function diffValuesChanged(before: unknown, after: unknown): boolean {
  return JSON.stringify(before) !== JSON.stringify(after)
}

/** Compact overdue label: "Overdue · just now" during the first minute, then "Overdue · 3m". */
export function formatOverdue(value: string | null | undefined, opts: TimeFormatOptions = {}): string {
  if (!value) return 'Overdue'
  const d = parseDisplayDate(value)
  if (!d) return 'Overdue'
  const elapsed = Math.max(0, (opts.now ?? Date.now()) - d.getTime())
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 1) return 'Overdue · just now'
  if (minutes < 60) return 'Overdue · ' + minutes + 'm'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return 'Overdue · ' + hours + 'h'
  return 'Overdue · ' + Math.floor(hours / 24) + 'd'
}

const AUDIT_VERBS = /^(created|updated|moved|archived|restored|deleted|commented|added|removed|applied|proposed|approved|rejected|held|cancelled|canceled|started|stopped|completed|assigned|uploaded|changed|sent|mentioned|imported|joined|left|set|scheduled|marked|paused|resumed|dispatched|declined|edited|transmitted|broadcast|reopened|closed)\b/i

/** Remove the actor already shown in its own audit-tape column and use plain action labels. */
export function formatAuditSummary(summary: string, actorName: string): string {
  let text = summary.trim()
  const actor = actorName.trim()
  let removed = false
  if (actor) {
    for (let i = 0; i < 2; i++) {
      if (!text.toLowerCase().startsWith(actor.toLowerCase())) break
      const rest = text.slice(actor.length)
      const colon = /^\s*:\s+/.exec(rest)
      if (colon && rest.slice(colon[0].length).trim()) {
        text = rest.slice(colon[0].length).trim()
        removed = true
      } else if (/^\s+/.test(rest) && AUDIT_VERBS.test(rest.trimStart())) {
        text = rest.trimStart()
        removed = true
      } else {
        break
      }
    }
  }
  const fallback = /^card (start|due|complete)(?=\s|$)/i.exec(text)
  if (removed && fallback) {
    const labels: Record<string, string> = {
      start: 'changed start date',
      due: 'changed due date',
      complete: 'changed completion',
    }
    text = labels[fallback[1].toLowerCase()] + text.slice(fallback[0].length)
  }
  // Normalize previously stored system-generated audit messages for display only.
  if (text.startsWith('[ALL-CALL]')) text = '[Everyone]' + text.slice('[ALL-CALL]'.length)
  if (text.startsWith('Readback from ')) text = 'Confirm from ' + text.slice('Readback from '.length)
  return removed && text ? text.charAt(0).toUpperCase() + text.slice(1) : text
}
