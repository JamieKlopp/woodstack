import type { BoardSnapshot, CardDetail } from '../shared/types'
import { api, ApiError } from './api'
import { useStore } from './store'
import {
  captureCardSchedules,
  createMultiCardScheduleUndoEntry,
  diffCardSchedules,
  isEditableTarget,
  timelineUndoManager,
  type CardScheduleSnapshot,
  type UndoEntry,
} from './timelineUndo'

export interface DatePatch {
  startAt?: string | null
  dueAt?: string | null
  dueComplete?: boolean
}

export interface DateValues {
  startAt: string | null
  dueAt: string | null
  dueComplete?: boolean
}

export interface DateTarget {
  kind: 'card' | 'check'
  id: string
  boardId: string
  /** Parent card of a checklist item. */
  cardId?: string
  autoSchedule?: boolean
  refresh?: () => Promise<void>
}

export interface DateSaveResult extends DateValues {
  pendingApproval?: boolean
  message?: string
  moved?: number
  undo?: () => Promise<void>
}

type ResponseData = { pending_approval?: boolean; message?: string } | undefined

export function targetKey(target: DateTarget): string {
  return target.kind + '-' + target.id
}

export function sameInstant(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  if (a === b) return true
  const ta = new Date(a).getTime()
  const tb = new Date(b).getTime()
  return Number.isFinite(ta) && ta === tb
}

export async function readDateTarget(target: DateTarget): Promise<DateValues> {
  if (target.kind === 'card') {
    const card = await api<CardDetail>('api/cards/' + target.id)
    return { startAt: card.startAt ?? null, dueAt: card.dueAt ?? null, dueComplete: card.dueComplete }
  }
  const parent = await api<CardDetail>('api/cards/' + (target.cardId ?? ''))
  for (const list of parent.checklists ?? []) {
    const item = (list.items ?? []).find((entry) => entry.id === target.id)
    if (item) return { startAt: item.startAt ?? null, dueAt: item.dueAt ?? null }
  }
  throw new ApiError(404, 'not_found', 'Checklist item not found')
}

async function refreshTarget(target: DateTarget): Promise<void> {
  try {
    if (target.refresh) {
      await target.refresh()
      return
    }
    const state = useStore.getState()
    const jobs: Promise<void>[] = []
    if (state.snapshot?.board.id === target.boardId) jobs.push(state.loadBoard(target.boardId))
    const cardId = target.kind === 'card' ? target.id : target.cardId
    if (cardId && state.card?.id === cardId) jobs.push(state.loadCard(cardId))
    await Promise.all(jobs)
  } catch {
    // The write itself succeeded. A later refresh will pick up the confirmed values.
  }
}

function endpoint(target: DateTarget): string {
  return (target.kind === 'card' ? 'api/cards/' : 'api/check-items/') + target.id
}

async function writePatch(target: DateTarget, patch: DatePatch, undo = false): Promise<ResponseData> {
  const body: Record<string, unknown> = {}
  if (patch.startAt !== undefined) body.startAt = patch.startAt
  if (patch.dueAt !== undefined) body.dueAt = patch.dueAt
  if (target.kind === 'card') {
    if (patch.dueComplete !== undefined) body.dueComplete = patch.dueComplete
    if (undo) body.autoSchedule = false
    else if (target.autoSchedule !== undefined) body.autoSchedule = target.autoSchedule
  }
  return api<ResponseData>(endpoint(target), { method: 'PATCH', body: JSON.stringify(body) })
}

interface DateHistoryEntry extends UndoEntry {
  datePicker: true
  boardId: string
  state: 'saved' | 'undone'
}

function isDateEntry(entry: UndoEntry | null | undefined): entry is DateHistoryEntry {
  return !!entry && (entry as DateHistoryEntry).datePicker === true
}

/** History for card details, which may be open when no Timeline or Gantt view is mounted. */
let lastEntry: DateHistoryEntry | null = null

export async function saveTargetDates(target: DateTarget, patch: DatePatch, previous: DateValues): Promise<DateSaveResult> {
  installDateUndoKeyboard()
  const cached = useStore.getState().snapshot
  let before: BoardSnapshot | null = cached?.board.id === target.boardId ? cached : null
  if (target.kind === 'card' && !before) {
    try {
      before = await api<BoardSnapshot>('api/boards/' + target.boardId)
    } catch {
      before = null
    }
  }

  const response = await writePatch(target, patch)
  if (response?.pending_approval) {
    await refreshTarget(target)
    return { ...previous, pendingApproval: true, message: response.message || 'Sent for approval' }
  }

  await refreshTarget(target)
  let after: BoardSnapshot | null = null
  if (target.kind === 'card') {
    const current = useStore.getState().snapshot
    if (current?.board.id === target.boardId && current !== cached) after = current
    if (!after) {
      try {
        after = await api<BoardSnapshot>('api/boards/' + target.boardId)
      } catch {
        after = null
      }
    }
  }

  const saved: DateValues = {
    startAt: patch.startAt !== undefined ? patch.startAt : previous.startAt,
    dueAt: patch.dueAt !== undefined ? patch.dueAt : previous.dueAt,
  }
  const savedCard = after?.cards.find((card) => card.id === target.id)
  if (savedCard) {
    saved.startAt = savedCard.startAt ?? null
    saved.dueAt = savedCard.dueAt ?? null
    saved.dueComplete = savedCard.dueComplete
  }

  const beforeMap = captureCardSchedules(before?.cards ?? [])
  const diff = before && after && target.kind === 'card'
    ? diffCardSchedules(beforeMap, after.cards)
    : { beforeChanged: [] as CardScheduleSnapshot[], afterChanged: [] as CardScheduleSnapshot[] }

  // Make sure the edited card is included even if the board refresh was unavailable.
  const primary: CardScheduleSnapshot = { cardId: target.id, startAt: previous.startAt, dueAt: previous.dueAt }
  const primaryAfter: CardScheduleSnapshot = { cardId: target.id, startAt: saved.startAt, dueAt: saved.dueAt }
  const othersBefore = diff.beforeChanged.filter((item) => item.cardId !== target.id || target.kind !== 'card')
  const othersAfter = diff.afterChanged.filter((item) => item.cardId !== target.id || target.kind !== 'card')
  const beforeItems = [primary, ...othersBefore]
  const afterItems = [primaryAfter, ...othersAfter]
  const moved = target.kind === 'card' ? othersBefore.length : 0

  const beforeComplete = new Map((before?.cards ?? []).map((card) => [card.id, card.dueComplete]))
  const afterComplete = new Map((after?.cards ?? []).map((card) => [card.id, card.dueComplete]))
  if (target.kind === 'card' && previous.dueComplete !== undefined) beforeComplete.set(target.id, previous.dueComplete)

  const apply = async (from: CardScheduleSnapshot[], to: CardScheduleSnapshot[], direction: 'undo' | 'redo') => {
    const board = await api<BoardSnapshot>('api/boards/' + target.boardId)
    const restored = direction === 'undo' ? undoneItems : redoneItems
    for (let i = 0; i < from.length; i++) {
      const expected = from[i]
      if (restored.has(i)) continue
      let current: DateValues | undefined
      if (i === 0 && target.kind === 'check') {
        const item = board.checks.find((check) => check.id === target.id)
        current = item ? { startAt: item.startAt ?? null, dueAt: item.dueAt ?? null } : await readDateTarget(target)
      } else {
        const card = board.cards.find((c) => c.id === expected.cardId)
        current = card ? { startAt: card.startAt ?? null, dueAt: card.dueAt ?? null } : i === 0 ? await readDateTarget(target) : undefined
      }
      if (!current || !sameInstant(current.startAt, expected.startAt) || !sameInstant(current.dueAt, expected.dueAt)) {
        throw new Error("Couldn't undo because these dates changed again.")
      }
    }

    const sourceComplete = direction === 'undo' ? afterComplete : beforeComplete
    const destComplete = direction === 'undo' ? beforeComplete : afterComplete
    const applyOne = async (index: number) => {
      if (restored.has(index)) return
      const item = to[index]
      const body: DatePatch = { startAt: item.startAt, dueAt: item.dueAt }
      if (target.kind === 'card' || index > 0) {
        const wanted = destComplete.get(item.cardId)
        if (wanted !== undefined && wanted !== sourceComplete.get(item.cardId)) body.dueComplete = wanted
      }
      const itemTarget: DateTarget = index === 0 ? target : { kind: 'card', id: item.cardId, boardId: target.boardId }
      const result = await writePatch(itemTarget, body, true)
      if (result?.pending_approval) {
        useStore.getState().showToast({ text: result.message || 'Sent for approval' })
        throw new PendingUndoError(result.message || 'Sent for approval')
      }
      restored.add(index)
    }
    try {
      // Primary item first, then dependent cards through the existing multi-card undo entry.
      await applyOne(0)
      const rest = createMultiCardScheduleUndoEntry({
        label: 'Edit card dates',
        beforeChanged: to.slice(1).map((item, i) => ({ ...item, cardId: String(i + 1) })),
        afterChanged: [],
        applySchedule: async (item) => applyOne(Number(item.cardId)),
      })
      await rest.undo()
      restored.clear()
      // A later redo/undo starts from scratch.
    } finally {
      await refreshTarget(target)
    }
  }

  const undoneItems = new Set<number>()
  const redoneItems = new Set<number>()

  const entry: DateHistoryEntry = {
    label: target.kind === 'check' ? 'Edit task dates' : 'Edit card dates',
    datePicker: true,
    boardId: target.boardId,
    state: 'saved',
    async undo() {
      await apply(afterItems, beforeItems, 'undo')
      entry.state = 'undone'
      dismissEntryToast(entry)
    },
    async redo() {
      await apply(beforeItems, afterItems, 'redo')
      entry.state = 'saved'
    },
  }
  timelineUndoManager.push(target.boardId, entry)
  lastEntry = entry

  const undo = async () => {
    if (entry.state !== 'saved') return
    await timelineUndoManager.undoEntry(target.boardId, entry)
  }
  undoEntries.set(undo, entry)
  return { ...saved, moved, undo }
}

const undoEntries = new WeakMap<() => Promise<void>, DateHistoryEntry>()


class PendingUndoError extends Error {}

const entryToasts = new WeakMap<DateHistoryEntry, object>()

function dismissEntryToast(entry: DateHistoryEntry) {
  const toast = entryToasts.get(entry)
  if (toast && useStore.getState().toast === toast) useStore.getState().showToast(null)
}

export function bindDateToast(result: DateSaveResult, toast: object) {
  const entry = result.undo ? undoEntries.get(result.undo) : undefined
  if (entry) entryToasts.set(entry, toast)
}

let keyboardInstalled = false

export function installDateUndoKeyboard() {
  if (keyboardInstalled || typeof window === 'undefined') return
  keyboardInstalled = true
  window.addEventListener(
    'keydown',
    (event) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== 'z' || event.defaultPrevented) return
      if (isEditableTarget(event.target)) return
      if (document.querySelector('.date-picker')) return
      const boardId = useStore.getState().snapshot?.board.id
      if (!boardId || !lastEntry) return
      const top = timelineUndoManager.peek(boardId)
      if (!isDateEntry(top)) return
      // An existing Timeline or Gantt undo handler already listens on window for this board.
      // Handle the date entry here once, and stop it from being undone a second time.
      event.preventDefault()
      event.stopImmediatePropagation()
      void timelineUndoManager
        .undo(boardId)
        .then((entry) => {
          if (entry) useStore.getState().showToast({ text: 'Undid: ' + entry.label })
        })
        .catch((err) => {
          if (err instanceof PendingUndoError) return
          useStore.getState().showToast({ text: err instanceof Error ? err.message : 'Could not undo the date change.' })
        })
    },
    true,
  )
}
