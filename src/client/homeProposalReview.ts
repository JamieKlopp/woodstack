import type { AgentProposal, Member } from '../shared/types'
import { startBeforeDue } from './controlTowerFormat'

type Obj = Record<string, unknown>

function isObj(v: unknown): v is Obj {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}
const record = (v: unknown): Obj => isObj(v) ? v : {}
const normalize = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '')

const HIDDEN = 'Hidden'
const CREDENTIALS = new Set([
  'secret', 'secrets', 'secretenc', 'signingsecret', 'webhooksecret', 'clientsecret',
  'password', 'passwd', 'pwd', 'apikey', 'apisecret', 'privatekey', 'accesskey', 'secretkey',
  'token', 'accesstoken', 'refreshtoken', 'authtoken', 'bearertoken', 'apitoken',
  'authorization', 'credentials', 'credential', 'headers',
])

function credential(key: string): boolean {
  const k = normalize(key)
  return CREDENTIALS.has(k) || /(secret|password|passwd|apikey|privatekey|accesstoken|refreshtoken|authtoken)$/.test(k)
}

const MEMBER_KEYS = new Set([
  'memberid', 'memberids', 'mentioneduserid', 'assigneduserid', 'userid', 'userids', 'assigneeid', 'assigneeids',
])

function internalId(key: string): boolean {
  return key === 'id' || key === 'ids' || /[a-z0-9](Id|Ids)$/.test(key) || /_(id|ids)$/.test(key) || key === 'sourceId'
}

function redactUrl(raw: string): string {
  try {
    const url = new URL(raw)
    let changed = false
    if (url.username || url.password) {
      url.username = ''
      url.password = ''
      changed = true
    }
    for (const key of [...new Set(url.searchParams.keys())]) {
      if (credential(key) || ['key', 'sig', 'signature'].includes(normalize(key))) {
        url.searchParams.set(key, HIDDEN)
        changed = true
      }
    }
    return changed ? url.toString() : raw
  } catch {
    return raw
  }
}

export function sanitizeReviewText(text: string): string {
  return text.replace(/https?:\/\/[^\s"<>“”]+/g, (url) => redactUrl(url))
}

const memberLabel: Record<string, string> = {
  mentioneduserid: 'mentionedMember',
  assigneduserid: 'mentionedMember',
}

export interface ReviewData {
  before: Obj | null
  after: Obj | null
  additional: Obj
}

export function homeProposalReview(p: AgentProposal, members: Member[] = []): ReviewData {
  const memberName = (id: unknown) => members.find((m) => m.id === id)?.displayName ?? 'Unknown member'

  const clean = (value: unknown, depth = 0): unknown => {
    if (depth > 30) return '…'
    if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1))
    if (typeof value === 'string') return sanitizeReviewText(value)
    if (!isObj(value)) return value
    const entries: Array<[string, unknown]> = []
    for (const [key, item] of Object.entries(value)) {
      if (key.startsWith('_') || key === 'bytesBase64' || item === undefined) continue
      if (credential(key)) {
        entries.push([key, HIDDEN])
        continue
      }
      const k = normalize(key)
      if (MEMBER_KEYS.has(k)) {
        if (item === null || item === '') {
          entries.push([memberLabel[k] ?? (k.startsWith('assignee') ? 'assignee' : 'member'), (k === 'mentioneduserid' || k === 'assigneduserid') ? 'Everyone' : null])
        } else if (Array.isArray(item)) {
          entries.push([k.startsWith('assignee') ? 'assignees' : 'members', item.map(memberName).join(', ')])
        } else {
          entries.push([memberLabel[k] ?? (k.startsWith('assignee') ? 'assignee' : 'member'), memberName(item)])
        }
        continue
      }
      if (internalId(key)) {
        // Keep a meaningful count when an array of internal IDs describes the affected items.
        if (Array.isArray(item)) {
          const base = key.replace(/(Ids|_ids|ids)$/, '')
          const countKey = base === 'card' ? 'affectedCards' : base === 'list' ? 'affectedLists' : ''
          if (countKey && !('count' in value) && !('openCardCount' in value)) {
            entries.push([countKey, item.length])
          }
        }
        continue
      }
      if (key === 'targetRef' && typeof item === 'string') {
        entries.push([key, 'Another card'])
        continue
      }
      entries.push([key, clean(item, depth + 1)])
    }
    return Object.fromEntries(entries)
  }

  const cleanObject = (v: unknown): Obj | null => isObj(v) ? clean(v) as Obj : null
  const before = cleanObject(p.before)
  const after = cleanObject(p.after)

  if (p.operation === 'create_webhook' || p.operation === 'update_webhook') {
    for (const [view, original] of [[before, p.before], [after, p.after]] as const) {
      const rawEvents = original?.events ?? p.after?.events ?? p.before?.events
      if (view && Array.isArray(rawEvents)) {
        const events = rawEvents as unknown[]
        const assignments = events.includes('card.assigned') || events.includes('card.unassigned')
        if (assignments && 'mentionedMember' in view) {
          const selected = view.mentionedMember
          delete view.mentionedMember
          view[events.includes('mention.created') ? 'mentionAndAssignmentFilter' : 'assignmentFilter'] = selected
        }
      }
    }
  }
  const payload = record(p.payload)
  const additional: Array<[string, unknown]> = []

  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  const add = (key: string, value: unknown) => {
    const cleaned = cleanObject({ [key]: value })
    if (!cleaned) return
    for (const [k, v] of Object.entries(cleaned)) {
      if (v === undefined) continue
      if (after && Object.prototype.hasOwnProperty.call(after, k) && same(after[k], v)) continue
      if ((!after || !Object.prototype.hasOwnProperty.call(after, k)) && before && Object.prototype.hasOwnProperty.call(before, k) && same(before[k], v)) continue
      if (additional.some(([existing, val]) => existing === k && same(val, v))) continue
      additional.push([k, v])
    }
  }

  for (const container of ['input', 'patch', 'opts']) {
    const data = payload[container]
    if (isObj(data)) {
      for (const [key, value] of Object.entries(data)) {
        if (key === 'kind') continue
        if ((p.operation === 'create_webhook' || p.operation === 'update_webhook') && (key === 'mentionedUserId' || key === 'assignedUserId')) {
          const reviewEvents: unknown[] = Array.isArray(p.after?.events) ? p.after!.events as unknown[] : Array.isArray(data.events) ? data.events as unknown[] : []
          if (reviewEvents.includes('card.assigned') || reviewEvents.includes('card.unassigned')) {
            const label = reviewEvents.includes('mention.created') ? 'mentionAndAssignmentFilter' : 'assignmentFilter'
            const selected = value === null || value === '' ? 'Everyone' : memberName(value)
            if (!after || after[label] !== selected) additional.push([label, selected])
            continue
          }
        }
        add(key, value)
      }
    }
  }

  if (p.operation === 'create_webhook') {
    const input = record(payload.input)
    if (typeof input.url !== 'string' && !(p.after && typeof p.after.url === 'string')) {
      additional.push(['url', 'No destination URL provided'])
    }
    additional.push(['signingSecret', payload.customSecret === true || credentialPresent(input) ? 'Provided (hidden)' : 'Generated when approved (hidden)'])
    if (payload.customSecretUnavailable === true) {
      additional.push(['signingSecretStatus', 'Unavailable. Reject this request.'])
    }
  }

  if (p.operation === 'apply_ai_plan' && isObj(payload.plan)) add('plan', payload.plan)
  if (p.operation === 'bulk_update' && Array.isArray(payload.updates)) {
    const items = Array.isArray(p.before?.items) ? p.before!.items as unknown[] : []
    const changes = payload.updates.flatMap((update, index) => {
      if (!isObj(update)) return []
      const patch = record(update.patch)
      const extra: Obj = {}
      for (const [key, value] of Object.entries(patch)) {
        if (key === 'title' || key === 'startAt' || key === 'dueAt') continue
        extra[key] = value
      }
      if (Object.keys(extra).length === 0) return []
      const found = items.find((item) => isObj(item) && item.cardId === update.cardId) ?? items[index]
      return [{ card: isObj(found) && typeof found.title === 'string' ? found.title : 'Card ' + String(index + 1), ...extra }]
    })
    if (changes.length) add('additionalCardChanges', changes)
  }

  if (!Object.values({ ...record(p.before), ...record(p.after) }).length || p.operation === 'agent_change') {
    for (const key of ['body', 'rawValue', 'text', 'url', 'role', 'name']) {
      if (key in payload) add(key, payload[key])
    }
  }

  const known = new Set([
    'update_card', 'move_card', 'archive_card', 'delete_card', 'archive_list_cards', 'archive_list',
    'delete_list', 'archive_board', 'delete_board', 'apply_ai_plan', 'create_webhook', 'update_webhook',
    'delete_webhook', 'create_rule', 'update_rule', 'delete_rule', 'create_dependency', 'delete_dependency',
    'replace_predecessors', 'apply_schedule', 'bulk_update', 'create_card', 'copy_card',
    'bulk_move_cards', 'bulk_copy_cards', 'agent_change',
  ])
  if (!known.has(p.operation) || (p.operation === 'agent_change' && typeof payload.kind !== 'string')) {
    for (const [key, value] of Object.entries(payload)) {
      if (['input', 'patch', 'opts', 'kind', 'customSecret', 'customSecretUnavailable'].includes(key)) continue
      add(key, value)
    }
  }

  // Format readable values for the additional-details list.
  return { before, after, additional: Object.fromEntries(additional) }
}

function credentialPresent(input: Obj): boolean {
  return Object.keys(input).some(credential)
}

export function formatReviewDetail(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.length ? value.map(formatReviewDetail).join(', ') : 'None'
  if (isObj(value)) {
    return startBeforeDue(Object.entries(value), ([key]) => key).map(([key, item]) => {
      const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ')
      return words.charAt(0).toUpperCase() + words.slice(1) + ': ' + formatReviewDetail(item)
    }).join('; ')
  }
  return String(value)
}
