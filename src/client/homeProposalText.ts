import type { AgentProposal, BoardSummary, Member } from '../shared/types'
import { parseDisplayDate } from './controlTowerFormat'

const webhookEventNames: Record<string, string> = {
  'card.created': 'card created',
  'card.moved': 'card moved',
  'card.updated': 'card updated',
  'card.completed': 'card completed',
  'card.assigned': 'card assigned',
  'card.unassigned': 'card unassigned',
  'intake.submitted': 'intake submitted',
  'comment.created': 'comment posted',
  'mention.created': 'mention in comment',
}

const DELETE_OPERATIONS = new Set(['delete_card', 'delete_list', 'delete_board'])

export function isDestructiveProposal(p: AgentProposal): boolean {
  return DELETE_OPERATIONS.has(p.operation) || (p.actionType === 'delete_card' && p.operation !== 'archive_card')
}

/** Only these known content operations may be approved directly from a home row. */
const ONE_CLICK_OPERATIONS = new Set([
  'update_card', 'move_card', 'archive_card', 'create_card', 'copy_card',
  'bulk_update', 'bulk_move_cards', 'bulk_copy_cards', 'apply_schedule',
  'create_dependency', 'delete_dependency', 'replace_predecessors',
])

const ONE_CLICK_CHANGES = new Set([
  'add_card_member', 'remove_card_member', 'set_card_label',
  'create_checklist', 'update_checklist', 'restore_checklist',
  'create_check_item', 'update_check_item', 'restore_check_item', 'add_checklist_item_new',
  'create_list', 'update_list', 'move_list',
  'create_label', 'update_label',
  'create_custom_field', 'update_custom_field', 'set_custom_value',
  'create_saved_view', 'create_baseline', 'restore_cards',
  'add_file', 'restore_attachment', 'add_card_link', 'remove_card_link',
  'save_card_template', 'create_card_from_template', 'create_timeline_task', 'edit_comment',
])

function hasIntegrationLink(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object') return false
  if (depth > 20) return true
  if (Array.isArray(value)) return value.some((item) => hasIntegrationLink(item, depth + 1))
  return Object.entries(value).some(([key, item]) => key === 'miroUrl' || hasIntegrationLink(item, depth + 1))
}

export function canApproveProposalInline(p: AgentProposal): boolean {
  if (isDestructiveProposal(p)) return false
  if (!['schedule_shift', 'move_done_blocked', 'delete_card', 'bulk_update', 'agent_write'].includes(p.actionType)) return false
  if (hasIntegrationLink(p.payload) || hasIntegrationLink(p.after)) return false
  if (p.operation === 'agent_change') {
    return typeof p.payload?.kind === 'string' && ONE_CLICK_CHANGES.has(p.payload.kind)
  }
  return ONE_CLICK_OPERATIONS.has(p.operation)
}

export function canDecideProposal(p: AgentProposal, me: Member | null | undefined, boards: BoardSummary[]): boolean {
  if (!me || me.memberType === 'agent' || me.deactivated || me.status === 'suspended') return false
  if (me.role === 'viewer' || me.role === 'observer') return false
  if (!p.boardId) return me.role === 'admin'
  const board = boards.find((b) => b.id === p.boardId)
  if (!board) return false
  return p.operation === 'delete_board' || p.operation === 'archive_board' ? board.canAdmin : board.canEdit
}

function str(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

export function proposalDate(value: unknown): string {
  const d = parseDisplayDate(value)
  if (!d) return value == null || value === '' ? 'No date' : ''
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

function proposalSchedule(beforeValue: unknown, afterValue: unknown): string {
  const before = proposalDate(beforeValue)
  const after = proposalDate(afterValue)
  const start = parseDisplayDate(beforeValue)
  const end = parseDisplayDate(afterValue)
  if (
    start && end &&
    start.getFullYear() === end.getFullYear() &&
    start.getMonth() === end.getMonth() &&
    start.getDate() === end.getDate()
  ) {
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/
    const startDateOnly = typeof beforeValue === 'string' && dateOnly.test(beforeValue)
    const endDateOnly = typeof afterValue === 'string' && dateOnly.test(afterValue)
    const day = start.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    if (startDateOnly && endDateOnly) return day

    const options: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' }
    let from = start.toLocaleTimeString(undefined, options)
    let to = end.toLocaleTimeString(undefined, options)
    if (!startDateOnly && !endDateOnly && from === to && start.getTime() !== end.getTime()) {
      options.second = '2-digit'
      from = start.toLocaleTimeString(undefined, options)
      to = end.toLocaleTimeString(undefined, options)
      if (from === to) {
        // During the daylight-saving fallback, different instants can share the same clock time.
        options.timeZoneName = 'short'
        from = start.toLocaleTimeString(undefined, options)
        to = end.toLocaleTimeString(undefined, options)
      }
    }
    if (startDateOnly) return day + ' → ' + day + ', ' + to
    if (endDateOnly) return day + ', ' + from + ' → ' + day
    return day + ', ' + from + ' → ' + to
  }
  return before || after ? (before || 'No date') + ' → ' + (after || 'No date') : ''
}

export function plainProposalSummary(value: string): string {
  return value
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g, (match) => {
      const normalized = match.replace(' ', 'T')
      return proposalDate(normalized) || 'another date'
    })
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\b(?:pr|ws|bd|cd|ls|li|mb|ag|us|wh|rl|cr)_[A-Za-z0-9_-]+\b/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .trim()
}

function countCards(p: AgentProposal): number | null {
  for (const candidate of [p.payload.cardIds, p.payload.updates, p.payload.items, p.before?.items, p.after?.items]) {
    if (Array.isArray(candidate)) return candidate.length
  }
  for (const candidate of [p.payload.count, p.before?.count, p.after?.count]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  }
  const match = p.summary.match(/(\d+) cards?\b/)
  return match ? Number(match[1]) : null
}

const quote = (value: string) => '“' + plainProposalSummary(value) + '”'

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {}
const named = (noun: string, ...names: unknown[]) => {
  const name = str(...names)
  const clean = name ? plainProposalSummary(name) : ''
  return noun + (clean ? ' “' + clean + '”' : '')
}
const plural = (n: number | null, noun: string) => n === null ? noun + 's' : String(n) + ' ' + noun + (n === 1 ? '' : 's')

type NameResolver = (id: unknown) => string

function nameResolver(members?: Member[]): NameResolver | undefined {
  if (!members) return undefined
  return (id: unknown) => {
    const member = typeof id === 'string' ? members.find((m) => m.id === id) : undefined
    if (!member || !member.displayName.trim()) return 'an unknown member'
    const duplicate = members.some((m) => m.id !== member.id && m.displayName.trim() === member.displayName.trim())
    return member.displayName.trim() + (duplicate && member.username ? ' (@' + member.username + ')' : '')
  }
}

function assignedSuffix(ids: unknown, resolve?: NameResolver): string {
  if (!resolve || !Array.isArray(ids) || ids.length === 0) return ''
  return ', assigned to ' + [...new Set(ids)].map(resolve).join(', ')
}

function genericAction(p: AgentProposal, resolve?: NameResolver): string | null {
  const b = obj(p.before), a = obj(p.after), payload = obj(p.payload)
  const input = obj(payload.input ?? payload.patch)
  const card = str(p.cardTitle, b.cardTitle, a.cardTitle)
  const onCard = card ? ' on “' + plainProposalSummary(card) + '”' : ' on a card'
  const toCard = card ? ' to “' + plainProposalSummary(card) + '”' : ' to a card'
  const fromCard = card ? ' from “' + plainProposalSummary(card) + '”' : ' from a card'
  const n = (noun: string) => named(noun, b.name, b.title, b.checklist, b.text, a.name, a.title, a.checklist, a.text, input.name, input.title, input.text)
  const created = (noun: string) => named(noun, a.name, a.title, a.checklist, a.text, input.name, input.title, input.text, payload.name, payload.text)
  const kind = typeof payload.kind === 'string' ? payload.kind : ''
  const checklistInput = obj(payload.input ?? payload)
  const checklistSuffix = () => {
    if (!resolve || !Object.prototype.hasOwnProperty.call(checklistInput, 'assigneeId')) return ''
    return checklistInput.assigneeId ? ', assigned to ' + resolve(checklistInput.assigneeId) : ', removing the assignee'
  }
  const actions: Record<string, () => string> = {
    add_card_member: () => 'assign ' + (resolve ? resolve(payload.memberId) : 'a member') + toCard,
    remove_card_member: () => 'remove ' + (resolve ? resolve(payload.memberId) : 'an assignee') + fromCard,
    set_card_label: () => (payload.on === false ? 'remove a label' + fromCard : 'add a label' + toCard),
    create_checklist: () => 'add ' + created('a checklist') + toCard,
    update_checklist: () => 'update ' + n('the checklist') + (card ? onCard : ''),
    delete_checklist: () => 'delete ' + n('the checklist') + (card ? onCard : ''),
    restore_checklist: () => 'restore a checklist' + onCard,
    restore_check_item: () => 'restore a checklist item' + onCard,
    add_checklist_item_new: () => 'add ' + created('a checklist item') + toCard,
    create_check_item: () => 'add ' + created('a checklist item') + toCard,
    update_check_item: () => 'update ' + n('the checklist item') + (card ? onCard : '') + checklistSuffix(),
    delete_check_item: () => 'delete ' + n('the checklist item') + (card ? onCard : ''),
    create_list: () => 'create ' + created('a list'),
    update_list: () => 'update ' + n('the list'),
    move_list: () => 'move ' + n('the list'),
    create_label: () => 'create ' + created('a label'),
    update_label: () => 'update ' + n('the label'),
    delete_label: () => 'delete ' + n('a label'),
    create_custom_field: () => 'create ' + created('a custom field'),
    update_custom_field: () => 'update ' + n('the custom field'),
    delete_custom_field: () => 'delete ' + n('the custom field'),
    set_custom_value: () => 'update a custom field' + onCard,
    create_saved_view: () => 'create ' + created('a saved view'),
    delete_saved_view: () => 'delete a saved view',
    create_baseline: () => 'create ' + created('a baseline'),
    delete_baseline: () => 'delete a baseline',
    create_board: () => 'create ' + created('a board'),
    create_timeline_task: () => 'create ' + created('a timeline task') + assignedSuffix(input.memberIds, resolve),
    remove_board_member: () => 'remove a member from ' + named('the board', p.boardTitle),
    save_card_template: () => 'save ' + (card ? '“' + plainProposalSummary(card) + '”' : 'a card') + ' as a template',
    update_board: () => 'update settings for ' + named('the board', b.title, p.boardTitle),
    copy_board: () => 'copy ' + named('the board', b.title, p.boardTitle),
    add_board_member: () => 'add a member to ' + named('the board', p.boardTitle),
    update_board_member: () => 'change a member’s access to ' + named('the board', p.boardTitle),
    restore_cards: () => 'restore ' + plural(Array.isArray(payload.cardIds) ? payload.cardIds.length : null, 'archived card'),
    add_file: () => 'attach ' + named('a file', a.file, payload.name) + toCard,
    add_link: () => 'attach a link' + toCard,
    remove_attachment: () => 'remove an attachment' + fromCard,
    restore_attachment: () => 'restore an attachment' + onCard,
    add_card_link: () => 'add a link' + toCard,
    remove_card_link: () => 'remove a link between cards',
    create_card_from_template: () => 'create ' + created('a card') + ' from a template',
    upsert_intake_form: () => 'configure the intake form for ' + named('the board', p.boardTitle),
    edit_comment: () => 'edit a comment' + onCard,
    delete_comment: () => 'delete a comment' + onCard,
  }
  return Object.prototype.hasOwnProperty.call(actions, kind) ? actions[kind]() : null
}

export function proposalAction(p: AgentProposal, members?: Member[]): string | null {
  const resolve = nameResolver(members)
  const b = obj(p.before), a = obj(p.after), payload = obj(p.payload)
  const safe = { ...p, before: b, after: a, payload, summary: p.summary || '' } as AgentProposal
  const card = str(p.cardTitle, b.cardTitle, a.cardTitle, b.title)
  const cardText = card ? quote(card) : 'a card'
  const list = str(b.listTitle, a.listTitle, b.title, payload.title)
  const board = str(b.boardTitle, a.boardTitle, p.boardTitle)
  const target = str(a.targetListTitle, a.listTitle, payload.targetListTitle)
  const targetText = target ? ' to “' + plainProposalSummary(target) + '”' : ''
  const webhook = named('the webhook', b.name, a.name, obj(payload.input).name)
  const rule = named('the automation rule', b.name, a.name, obj(payload.input).name)
  const archive = p.payload?.archived === false || p.after?.archived === false ? 'restore ' : 'archive '

  switch (p.operation) {
    case 'update_card': {
      if (p.actionType === 'schedule_shift') {
        const hasStart = payloadDateChange(p, 'startAt')
        const hasDue = payloadDateChange(p, 'dueAt')
        if (hasStart && hasDue) return 'change the start and due dates on ' + cardText
        if (hasStart) return 'move the start date on ' + cardText
        if (hasDue) return 'move the due date on ' + cardText
        return 'update the schedule of ' + cardText
      }
      if (p.actionType === 'move_done_blocked') return 'update the progress of ' + cardText
      return 'update ' + cardText
    }
    case 'move_card':
      return 'move ' + cardText + (targetText || ' to another stage')
    case 'archive_card':
      return archive + cardText
    case 'delete_card':
      return 'delete ' + cardText
    case 'archive_list_cards': {
      const n = typeof b.openCardCount === 'number' ? b.openCardCount : Array.isArray(b.cardIds) ? b.cardIds.length : null
      return 'archive ' + (n === null ? 'all cards' : plural(n, 'card')) + ' in ' + named('the list', list)
    }
    case 'archive_list':
      return archive + named('the list', list)
    case 'delete_list':
      return 'delete ' + named('the list', list)
    case 'archive_board':
      return archive + named('the board', board)
    case 'delete_board':
      return 'delete ' + named('the board', board)
    case 'apply_ai_plan': {
      const lists = typeof a.listCount === 'number' ? a.listCount : null
      const cards = typeof a.cardCount === 'number' ? a.cardCount : null
      return 'apply an AI plan' + (lists !== null && cards !== null ? ' with ' + plural(lists, 'list') + ' and ' + plural(cards, 'card') : '')
    }
    case 'create_webhook':
    case 'update_webhook': {
      const input = obj(p.operation === 'create_webhook' ? payload.input : payload.patch)
      const base = p.operation === 'create_webhook'
        ? 'create ' + named('a webhook', a.name, input.name)
        : 'update ' + webhook
      const events = Array.isArray(input.events) ? input.events : Array.isArray(a.events) ? a.events : []
      const assignments = events.includes('card.assigned') || events.includes('card.unassigned')
      const eventText = assignments
        ? ' for ' + events.map((e) => webhookEventNames[String(e)] ?? plainProposalSummary(String(e))).join(', ')
        : ''
      const source = ['assignedUserId', 'mentionedUserId'].find((key) => key in input && input[key] !== undefined)
      let filter = ''
      if (source) {
        const id = input[source]
        const currentAssignments = assignments || (Array.isArray(a.events) && a.events.some((e) => e === 'card.assigned' || e === 'card.unassigned'))
        const currentMentions = events.includes('mention.created') || (Array.isArray(a.events) && a.events.includes('mention.created'))
        const scope = currentAssignments ? (currentMentions ? 'mentions and assignments' : 'assignments') : 'mentions'
        filter = id === null || id === ''
          ? ', delivering ' + scope + ' for everyone'
          : ', delivering ' + scope + ' only for ' + (resolve ? resolve(id) : 'a selected member')
      }
      return base + eventText + filter
    }
    case 'delete_webhook':
      return 'delete ' + webhook
    case 'create_rule':
      return 'create ' + named('an automation rule', a.name, obj(payload.input).name)
    case 'update_rule':
      return 'update ' + rule
    case 'delete_rule':
      return 'delete ' + rule
    case 'create_dependency': {
      const pred = str(a.predecessor), succ = str(a.successor, p.cardTitle)
      return pred && succ ? 'add a dependency between ' + quote(pred) + ' and ' + quote(succ) : 'add a dependency to ' + cardText
    }
    case 'delete_dependency': {
      const pred = str(b.predecessor), succ = str(b.successor, p.cardTitle)
      return pred && succ ? 'remove the dependency between ' + quote(pred) + ' and ' + quote(succ) : 'remove a dependency from ' + cardText
    }
    case 'replace_predecessors':
      return 'replace the predecessors of ' + cardText
    case 'apply_schedule': {
      const n = Array.isArray(payload.changes) ? payload.changes.length : Array.isArray(a.cards) ? a.cards.length : typeof a.count === 'number' ? a.count : null
      return 'apply schedule changes to ' + plural(n, 'card')
    }
    case 'bulk_update':
      return 'update ' + plural(countCards(safe), 'card')
    case 'create_card':
      return 'create ' + named('a card', a.title, obj(payload.input).title) + (a.listTitle ? ' in ' + quote(String(a.listTitle)) : '') + assignedSuffix(obj(payload.input).memberIds, resolve)
    case 'copy_card':
      return 'copy ' + cardText + targetText
    case 'bulk_move_cards':
      return 'move ' + plural(countCards(safe), 'card') + targetText
    case 'bulk_copy_cards':
      return 'copy ' + plural(countCards(safe), 'card') + targetText
    case 'agent_change':
      return genericAction(p, resolve)
    default:
      return null
  }
}

function payloadDateChange(p: AgentProposal, field: 'startAt' | 'dueAt'): boolean {
  const patch = obj(p.payload?.patch)
  if (Object.keys(patch).length > 0) return field in patch
  if (p.after && field in p.after) {
    if (p.before && field in p.before) return p.before[field] !== p.after[field]
    return true
  }
  return false
}

export function proposalSentence(p: AgentProposal, members?: Member[]): string {
  const agent = p.agentName || 'An agent'
  const action = proposalAction(p, members)
  return action ? agent + ' wants to ' + action : agent + ' wants to perform an unrecognized action'
}

export function proposalMetadata(p: AgentProposal, time: string): string {
  let detail = ''
  const hasDates = !!(p.before && ('dueAt' in p.before || 'startAt' in p.before) || p.after && ('dueAt' in p.after || 'startAt' in p.after))
  if (p.operation === 'update_card' && p.actionType === 'schedule_shift' && hasDates) {
    const field = p.before && !('dueAt' in p.before) && ('startAt' in p.before) || (p.after && !('dueAt' in p.after) && 'startAt' in p.after)
      ? 'startAt'
      : 'dueAt'
    detail = proposalSchedule(p.before?.[field], p.after?.[field])
  } else if (p.operation === 'delete_card') {
    detail = 'Delete card'
  } else if (p.operation === 'delete_list') {
    detail = 'Delete list'
  } else if (p.operation === 'delete_board') {
    detail = 'Delete board'
  } else if (p.operation === 'move_card') {
    const before = str(p.before?.listTitle)
    const after = str(p.after?.listTitle)
    detail = before && after ? plainProposalSummary(before) + ' → ' + plainProposalSummary(after) : 'Move card'
  } else {
    if (p.operation === 'agent_change') {
      const kind = p.payload?.kind
      const labels: Record<string, string> = {
        add_card_member: 'Assign member', remove_card_member: 'Remove assignee', set_card_label: 'Change label',
        add_checklist_item_new: 'Add checklist item', create_check_item: 'Add checklist item',
        update_check_item: 'Update checklist item', delete_check_item: 'Delete checklist item', restore_check_item: 'Restore checklist item',
        set_custom_value: 'Update custom field', add_file: 'Attach file', add_link: 'Attach link',
        add_board_member: 'Add board member', update_board_member: 'Change board access', remove_board_member: 'Remove board member',
        update_board: 'Update board settings', upsert_intake_form: 'Configure intake form',
      }
      detail = typeof kind === 'string' && proposalAction(p)
        ? (Object.prototype.hasOwnProperty.call(labels, kind) ? labels[kind] : kind.replace(/_/g, ' '))
        : 'Unrecognized action'
    } else if (proposalAction(p) === null) {
      detail = 'Unrecognized action'
    } else if (p.operation === 'create_rule' || p.operation === 'update_rule' || p.operation === 'delete_rule') {
      detail = p.operation.replace('_rule', ' automation rule').replace(/_/g, ' ')
    } else if (p.operation === 'apply_ai_plan') {
      detail = 'Apply AI plan'
    } else if (p.operation === 'bulk_update') {
      detail = 'Update cards'
    } else {
      detail = p.operation.replace(/_/g, ' ')
    }
    detail = detail.charAt(0).toUpperCase() + detail.slice(1)
  }
  return [plainProposalSummary(p.boardTitle || (p.boardId ? 'Board' : 'Workspace')), detail, time].filter(Boolean).join(' · ')
}
