import type { AgentProposal, BoardSummary, Member } from '../shared/types'
import { parseDisplayDate } from './controlTowerFormat'

const DELETE_OPERATIONS = new Set(['delete_card', 'delete_list', 'delete_board'])

export function isDestructiveProposal(p: AgentProposal): boolean {
  return DELETE_OPERATIONS.has(p.operation) || (p.actionType === 'delete_card' && p.operation !== 'archive_card')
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

export function proposalSentence(p: AgentProposal): string {
  const agent = p.agentName || 'An agent'
  const card = str(p.cardTitle, p.before?.cardTitle, p.after?.cardTitle, p.before?.title)
  const cardText = card ? quote(card) : 'a card'

  if (p.operation === 'delete_list') {
    const name = str(p.before?.listTitle, p.before?.title, p.payload.title)
    return agent + ' wants to delete the list ' + (name ? quote(name) : 'on this board')
  }
  if (p.operation === 'delete_board') {
    const name = str(p.before?.boardTitle, p.boardTitle)
    return agent + ' wants to delete the board ' + (name ? quote(name) : 'and its contents')
  }
  if (p.operation === 'delete_card' || (p.actionType === 'delete_card' && p.operation !== 'archive_card')) {
    return agent + ' wants to delete ' + cardText
  }
  if (p.operation === 'archive_card') {
    return agent + ' wants to ' + (p.after?.archived === false || p.payload.archived === false ? 'restore ' : 'archive ') + cardText
  }
  if (p.actionType === 'schedule_shift') {
    if ('startAt' in (p.after ?? {}) && !('dueAt' in (p.after ?? {}))) {
      return agent + ' wants to move the start date on ' + cardText
    }
    return agent + ' wants to move the due date on ' + cardText
  }
  if (p.actionType === 'move_done_blocked') {
    const target = str(p.after?.listTitle, p.after?.targetListTitle, p.payload.targetListTitle)
    return agent + ' wants to move ' + cardText + ' to ' + (target ? plainProposalSummary(target) : 'another stage')
  }
  if (p.actionType === 'bulk_update') {
    const n = countCards(p)
    if (n !== null) return agent + ' wants to update ' + String(n) + (n === 1 ? ' card' : ' cards')
    return agent + ' wants to update several cards'
  }
  const summary = plainProposalSummary(p.summary || '')
  if (!summary) return agent + ' asks to update ' + cardText
  return agent + ' asks to ' + summary.charAt(0).toLowerCase() + summary.slice(1)
}

export function proposalMetadata(p: AgentProposal, time: string): string {
  let detail = ''
  if (p.actionType === 'schedule_shift') {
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
    detail = p.operation === 'agent_change' ? 'Proposed change' : p.operation.replace(/_/g, ' ')
    detail = detail.charAt(0).toUpperCase() + detail.slice(1)
  }
  return [plainProposalSummary(p.boardTitle || (p.boardId ? 'Board' : 'Workspace')), detail, time].filter(Boolean).join(' · ')
}
