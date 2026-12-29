import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { CardDependency, CardSummary, DependencyType } from '../shared/types'

export interface UndoEntry {
  label: string
  undo: () => Promise<void>
  redo: () => Promise<void>
}

export interface BoardUndoSnapshot {
  canUndo: boolean
  canRedo: boolean
  undoLabel: string | null
  redoLabel: string | null
  undoCount: number
  redoCount: number
  busy: boolean
}

export interface CardScheduleSnapshot {
  cardId: string
  startAt: string | null
  dueAt: string | null
  isMilestone?: boolean
}

interface BoardUndoState {
  undoStack: UndoEntry[]
  redoStack: UndoEntry[]
  busy: boolean
  replaying: boolean
  snapshot: BoardUndoSnapshot
}

const EMPTY_SNAPSHOT: BoardUndoSnapshot = Object.freeze({
  canUndo: false,
  canRedo: false,
  undoLabel: null,
  redoLabel: null,
  undoCount: 0,
  redoCount: 0,
  busy: false,
})

function buildSnapshot(state: Pick<BoardUndoState, 'undoStack' | 'redoStack' | 'busy'>): BoardUndoSnapshot {
  return {
    canUndo: state.undoStack.length > 0,
    canRedo: state.redoStack.length > 0,
    undoLabel: state.undoStack.length > 0 ? state.undoStack[state.undoStack.length - 1].label : null,
    redoLabel: state.redoStack.length > 0 ? state.redoStack[state.redoStack.length - 1].label : null,
    undoCount: state.undoStack.length,
    redoCount: state.redoStack.length,
    busy: state.busy,
  }
}

export class TimelineUndoManager {
  private readonly maxEntries: number
  private readonly boards = new Map<string, BoardUndoState>()
  private readonly listeners = new Set<() => void>()

  constructor(maxEntries = 50) {
    this.maxEntries = Math.max(1, maxEntries)
  }

  private ensureBoard(boardId: string): BoardUndoState {
    let state = this.boards.get(boardId)
    if (!state) {
      state = {
        undoStack: [],
        redoStack: [],
        busy: false,
        replaying: false,
        snapshot: EMPTY_SNAPSHOT,
      }
      this.boards.set(boardId, state)
    }
    return state
  }

  private emit(state?: BoardUndoState) {
    if (state) {
      state.snapshot = buildSnapshot(state)
    }
    for (const listener of this.listeners) {
      listener()
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot(boardId: string): BoardUndoSnapshot {
    return this.boards.get(boardId)?.snapshot ?? EMPTY_SNAPSHOT
  }

  isReplaying(boardId: string): boolean {
    return this.boards.get(boardId)?.replaying ?? false
  }

  push(boardId: string, entry: UndoEntry): void {
    const state = this.ensureBoard(boardId)
    if (state.replaying) return
    state.undoStack.push(entry)
    if (state.undoStack.length > this.maxEntries) {
      state.undoStack.splice(0, state.undoStack.length - this.maxEntries)
    }
    state.redoStack = []
    this.emit(state)
  }

  peek(boardId: string): UndoEntry | null {
    const stack = this.boards.get(boardId)?.undoStack
    return stack && stack.length ? stack[stack.length - 1] : null
  }

  /** Undo a specific entry, for example from its toast, without leaving a duplicate in the stack. */
  async undoEntry(boardId: string, entry: UndoEntry): Promise<void> {
    const state = this.ensureBoard(boardId)
    if (state.busy || state.replaying) throw new Error('Another undo is still in progress.')
    if (state.undoStack[state.undoStack.length - 1] === entry) {
      await this.undo(boardId)
      return
    }
    const index = state.undoStack.indexOf(entry)
    if (index < 0) return
    state.undoStack.splice(index, 1)
    state.busy = true
    state.replaying = true
    this.emit(state)
    try {
      await entry.undo()
      state.redoStack.push(entry)
    } catch (err) {
      state.undoStack.splice(Math.min(index, state.undoStack.length), 0, entry)
      throw err
    } finally {
      state.busy = false
      state.replaying = false
      this.emit(state)
    }
  }

  async undo(boardId: string): Promise<UndoEntry | null> {
    const state = this.boards.get(boardId)
    if (!state || state.busy || state.replaying || state.undoStack.length === 0) return null
    const entry = state.undoStack.pop()!
    state.busy = true
    state.replaying = true
    this.emit(state)
    try {
      await entry.undo()
      state.redoStack.push(entry)
      if (state.redoStack.length > this.maxEntries) {
        state.redoStack.splice(0, state.redoStack.length - this.maxEntries)
      }
      return entry
    } catch (err) {
      state.undoStack.push(entry)
      throw err
    } finally {
      state.busy = false
      state.replaying = false
      this.emit(state)
    }
  }

  async redo(boardId: string): Promise<UndoEntry | null> {
    const state = this.boards.get(boardId)
    if (!state || state.busy || state.replaying || state.redoStack.length === 0) return null
    const entry = state.redoStack.pop()!
    state.busy = true
    state.replaying = true
    this.emit(state)
    try {
      await entry.redo()
      state.undoStack.push(entry)
      if (state.undoStack.length > this.maxEntries) {
        state.undoStack.splice(0, state.undoStack.length - this.maxEntries)
      }
      return entry
    } catch (err) {
      state.redoStack.push(entry)
      throw err
    } finally {
      state.busy = false
      state.replaying = false
      this.emit(state)
    }
  }

  clear(boardId?: string): void {
    if (boardId === undefined) {
      this.boards.clear()
      this.emit()
      return
    }
    if (this.boards.delete(boardId)) {
      this.emit()
    }
  }
}

export const timelineUndoManager = new TimelineUndoManager(50)

export function captureCardSchedules(
  cards: readonly Pick<CardSummary, 'id' | 'startAt' | 'dueAt' | 'isMilestone'>[],
): Map<string, CardScheduleSnapshot> {
  const map = new Map<string, CardScheduleSnapshot>()
  for (const card of cards) {
    map.set(card.id, {
      cardId: card.id,
      startAt: card.startAt ?? null,
      dueAt: card.dueAt ?? null,
      isMilestone: card.isMilestone,
    })
  }
  return map
}

export function diffCardSchedules(
  before: ReadonlyMap<string, CardScheduleSnapshot>,
  afterCards: readonly Pick<CardSummary, 'id' | 'startAt' | 'dueAt' | 'isMilestone'>[],
): { beforeChanged: CardScheduleSnapshot[]; afterChanged: CardScheduleSnapshot[] } {
  const beforeChanged: CardScheduleSnapshot[] = []
  const afterChanged: CardScheduleSnapshot[] = []
  for (const card of afterCards) {
    const prev = before.get(card.id)
    if (!prev) continue
    const nextStart = card.startAt ?? null
    const nextDue = card.dueAt ?? null
    const nextMilestone = card.isMilestone
    if (prev.startAt !== nextStart || prev.dueAt !== nextDue || prev.isMilestone !== nextMilestone) {
      beforeChanged.push(prev)
      afterChanged.push({
        cardId: card.id,
        startAt: nextStart,
        dueAt: nextDue,
        isMilestone: nextMilestone,
      })
    }
  }
  return { beforeChanged, afterChanged }
}

export function createMultiCardScheduleUndoEntry(opts: {
  label: string
  beforeChanged: CardScheduleSnapshot[]
  afterChanged: CardScheduleSnapshot[]
  applySchedule: (item: CardScheduleSnapshot) => Promise<void>
}): UndoEntry {
  return {
    label: opts.label,
    async undo() {
      for (const item of opts.beforeChanged) {
        await opts.applySchedule(item)
      }
    },
    async redo() {
      for (const item of opts.afterChanged) {
        await opts.applySchedule(item)
      }
    },
  }
}

export function createAddDependencyUndoEntry(opts: {
  label?: string
  initialDepId: string
  predecessorCardId: string
  successorCardId: string
  depType: DependencyType
  lagDays: number
  beforeChanged?: CardScheduleSnapshot[]
  afterChanged?: CardScheduleSnapshot[]
  createDep: (input: {
    predecessorCardId: string
    successorCardId: string
    depType: DependencyType
    lagDays: number
  }) => Promise<{ dependency: Pick<CardDependency, 'id'> }>
  deleteDep: (depId: string) => Promise<void>
  applySchedule?: (item: CardScheduleSnapshot) => Promise<void>
}): UndoEntry {
  let currentDepId = opts.initialDepId
  const beforeChanged = opts.beforeChanged ?? []
  const afterChanged = opts.afterChanged ?? []
  return {
    label: opts.label ?? 'Add dependency',
    async undo() {
      await opts.deleteDep(currentDepId)
      if (opts.applySchedule) {
        for (const item of beforeChanged) {
          await opts.applySchedule(item)
        }
      }
    },
    async redo() {
      const res = await opts.createDep({
        predecessorCardId: opts.predecessorCardId,
        successorCardId: opts.successorCardId,
        depType: opts.depType,
        lagDays: opts.lagDays,
      })
      currentDepId = res.dependency.id
      if (opts.applySchedule) {
        for (const item of afterChanged) {
          await opts.applySchedule(item)
        }
      }
    },
  }
}

export function createRemoveDependencyUndoEntry(opts: {
  label?: string
  initialDepId: string
  predecessorCardId: string
  successorCardId: string
  depType: DependencyType
  lagDays: number
  createDep: (input: {
    predecessorCardId: string
    successorCardId: string
    depType: DependencyType
    lagDays: number
  }) => Promise<{ dependency: Pick<CardDependency, 'id'> }>
  deleteDep: (depId: string) => Promise<void>
}): UndoEntry {
  let currentDepId = opts.initialDepId
  return {
    label: opts.label ?? 'Remove dependency',
    async undo() {
      const res = await opts.createDep({
        predecessorCardId: opts.predecessorCardId,
        successorCardId: opts.successorCardId,
        depType: opts.depType,
        lagDays: opts.lagDays,
      })
      currentDepId = res.dependency.id
    },
    async redo() {
      await opts.deleteDep(currentDepId)
    },
  }
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as HTMLElement
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.isContentEditable) return true
  if (typeof el.closest === 'function') {
    if (el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
      return true
    }
  }
  return false
}

export interface UseTimelineUndoOptions {
  enabled: boolean
  onAfterReplay?: () => Promise<void>
  onToast?: (text: string) => void
  onError?: (err: unknown) => void
}

export function useTimelineUndo(boardId: string, opts: UseTimelineUndoOptions) {
  const { enabled, onAfterReplay, onToast, onError } = opts

  const snapshot = useSyncExternalStore(
    useCallback((listener) => timelineUndoManager.subscribe(listener), []),
    useCallback(() => timelineUndoManager.getSnapshot(boardId), [boardId]),
    useCallback(() => EMPTY_SNAPSHOT, []),
  )

  const push = useCallback(
    (entry: UndoEntry) => {
      timelineUndoManager.push(boardId, entry)
    },
    [boardId],
  )

  const undo = useCallback(async () => {
    if (!enabled) return
    try {
      const entry = await timelineUndoManager.undo(boardId)
      if (!entry) return
      if (onAfterReplay) await onAfterReplay()
      onToast?.(`Undid: ${entry.label}`)
    } catch (err) {
      onError?.(err)
    }
  }, [boardId, enabled, onAfterReplay, onToast, onError])

  const redo = useCallback(async () => {
    if (!enabled) return
    try {
      const entry = await timelineUndoManager.redo(boardId)
      if (!entry) return
      if (onAfterReplay) await onAfterReplay()
      onToast?.(`Redid: ${entry.label}`)
    } catch (err) {
      onError?.(err)
    }
  }, [boardId, enabled, onAfterReplay, onToast, onError])

  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('.date-picker')) return
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      if (isEditableTarget(e.target)) return
      const key = e.key.toLowerCase()
      if (key === 'z') {
        e.preventDefault()
        if (e.shiftKey) void redo()
        else void undo()
      } else if (key === 'y' && !e.shiftKey) {
        e.preventDefault()
        void redo()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enabled, undo, redo])

  return {
    ...snapshot,
    push,
    undo,
    redo,
  }
}
