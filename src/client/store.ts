import { getBranding } from '../shared/branding'
const appName = () => getBranding().appName
import { create } from 'zustand'
import type { CustomTheme } from '../shared/customTheme'
import type { ActiveWorkSession, BoardSnapshot, BoardSummary, CardDetail, CardSummary, Notification, SessionInfo } from '../shared/types'
import { api, ApiError, clientId, href } from './api'
import { eventsUrl } from './serverUrl'
import { checkToggleEpoch, reconcileLoadedBoard, reconcileLoadedCard } from './checkToggle'

export interface Toast {
  text: string
  undo?: () => Promise<void>
}

interface Store {
  session: SessionInfo | null
  status: 'loading' | 'signed-out' | 'identity' | 'ready' | 'error'
  error: string
  boards: BoardSummary[]
  customThemes: CustomTheme[]
  snapshot: BoardSnapshot | null
  card: CardDetail | null
  notifications: Notification[]
  toast: Toast | null
  loadSession: () => Promise<void>
  loadBoards: () => Promise<void>
  loadBoard: (id: string) => Promise<void>
  loadCard: (id: string) => Promise<void>
  closeCard: () => void
  resetForWorkspaceSwitch: () => void
  loadNotifications: () => Promise<void>
  showToast: (toast: Toast | null) => void
  reorderCard: (cardId: string, listId: string, index: number) => void
  reorderList: (listId: string, index: number) => void
  applyCheckItemState: (cardId: string, itemId: string, checked: boolean) => void
  applyActiveWorkUpsert: (session: ActiveWorkSession) => void
  applyActiveWorkStop: (boardId: string, cardId: string, actorMemberId: string) => void
}

let events: EventSource | null = null

function ensureEvents() {
  if (events && events.readyState !== EventSource.CLOSED) return
  connectEvents()
}

export const useStore = create<Store>((set, get) => ({
  session: null,
  status: 'loading',
  error: '',
  boards: [],
  customThemes: [],
  snapshot: null,
  card: null,
  notifications: [],
  toast: null,
  async loadSession() {
    try {
      const session = await api<SessionInfo>('api/session')
      set({ session, status: session.me ? 'ready' : 'identity', error: '' })
      if (session.me) {
        ensureEvents()
        await get().loadNotifications()
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && err.code !== 'identity_required') {
        events?.close()
        set({ session: null, status: 'signed-out', card: null, snapshot: null })
        return
      }
      if (err instanceof ApiError && err.code === 'identity_required') {
        set({ status: 'identity' })
        return
      }
      set({ status: 'error', error: err instanceof Error ? err.message : 'Could not reach ' + appName() })
    }
  },
  async loadBoards() {
    const data = await api<{ boards: BoardSummary[]; customThemes?: CustomTheme[] }>('api/boards?archived=include')
    set({ boards: data.boards, customThemes: data.customThemes ?? [] })
  },
  async loadBoard(id) {
    const epoch = checkToggleEpoch()
    const snapshot = await api<BoardSnapshot>(`api/boards/${id}`)
    set({ snapshot: reconcileLoadedBoard(snapshot, get().snapshot, epoch) })
  },
  async loadCard(id) {
    const epoch = checkToggleEpoch()
    const card = await api<CardDetail>(`api/cards/${id}`)
    set({ card: reconcileLoadedCard(card, get().card, epoch) })
  },
  closeCard() {
    set({ card: null })
  },
  resetForWorkspaceSwitch() {
    events?.close()
    events = null
    set({
      session: null,
      status: 'loading',
      error: '',
      boards: [],
      customThemes: [],
      snapshot: null,
      card: null,
      notifications: [],
      toast: null,
    })
  },
  async loadNotifications() {
    const me = get().session?.me
    if (!me) return
    const data = await api<{ notifications: Notification[]; unread?: number }>('api/notifications')
    const unread = typeof data.unread === 'number' ? data.unread : data.notifications.filter((n) => !n.readAt).length
    set({ notifications: data.notifications, session: get().session ? { ...get().session!, unreadNotifications: unread } : null })
  },
  showToast(toast) {
    set({ toast })
  },
  reorderCard(cardId, listId, index) {
    const snapshot = get().snapshot
    if (!snapshot) return
    const moving = snapshot.cards.find((card) => card.id === cardId)
    if (!moving) return
    const archived = snapshot.cards.filter((card) => card.archivedAt && card.id !== cardId)
    const buckets = new Map<string, CardSummary[]>(snapshot.lists.map((list) => [list.id, []]))
    for (const card of snapshot.cards) {
      if (card.archivedAt || card.id === cardId) continue
      buckets.get(card.listId)?.push(card)
    }
    const target = buckets.get(listId)
    if (!target) return
    target.splice(Math.max(0, Math.min(index, target.length)), 0, { ...moving, listId })
    const cards = [...snapshot.lists.flatMap((list) => buckets.get(list.id) ?? []), ...archived]
    set({ snapshot: { ...snapshot, cards } })
  },
  applyCheckItemState(cardId, itemId, checked) {
    const state = get()
    const next: Partial<Store> = {}
    let previous: boolean | null = null
    if (state.card && state.card.id === cardId) {
      let found = false
      const checklists = state.card.checklists.map((list) => {
        let hit = false
        const items = list.items.map((item) => {
          if (item.id !== itemId) return item
          hit = true
          found = true
          previous = item.checked
          return item.checked === checked ? item : { ...item, checked }
        })
        return hit ? { ...list, items } : list
      })
      if (found) next.card = { ...state.card, checklists }
    }
    const snapshot = state.snapshot
    if (snapshot) {
      const summary = snapshot.cards.find((card) => card.id === cardId)
      if (summary) {
        if (previous === null) {
          // Card detail not loaded: infer the change from the requested state.
          previous = !checked
        }
        if (previous !== checked) {
          const delta = checked ? 1 : -1
          const count = Math.max(0, Math.min(summary.counts.checkItems, summary.counts.checkItemsChecked + delta))
          next.snapshot = {
            ...snapshot,
            cards: snapshot.cards.map((card) => (card.id === cardId ? { ...card, counts: { ...card.counts, checkItemsChecked: count } } : card)),
          }
        }
      }
    }
    if (next.card || next.snapshot) set(next)
  },
  reorderList(listId, index) {
    const snapshot = get().snapshot
    if (!snapshot) return
    const lists = snapshot.lists.filter((list) => list.id !== listId)
    const moving = snapshot.lists.find((list) => list.id === listId)
    if (!moving) return
    lists.splice(Math.max(0, Math.min(index, lists.length)), 0, moving)
    set({ snapshot: { ...snapshot, lists } })
  },
  applyActiveWorkUpsert(session) {
    const snapshot = get().snapshot
    if (!snapshot || snapshot.board.id !== session.boardId) return
    const nowIso = new Date().toISOString()
    const current = (snapshot.activeWork ?? []).filter(
      (s) => s.expiresAt > nowIso && !(s.cardId === session.cardId && s.actorMemberId === session.actorMemberId),
    )
    set({ snapshot: { ...snapshot, activeWork: [session, ...current] } })
  },
  applyActiveWorkStop(boardId, cardId, actorMemberId) {
    const snapshot = get().snapshot
    if (!snapshot || snapshot.board.id !== boardId) return
    const current = (snapshot.activeWork ?? []).filter(
      (s) => !(s.cardId === cardId && s.actorMemberId === actorMemberId),
    )
    set({ snapshot: { ...snapshot, activeWork: current } })
  },
}))

function connectEvents() {
  events?.close()
  const source = new EventSource(eventsUrl())
  events = source
  if (typeof document !== 'undefined' && !(window as unknown as { __waypointVisHook?: boolean }).__waypointVisHook) {
    ;(window as unknown as { __waypointVisHook?: boolean }).__waypointVisHook = true
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return
      const state = useStore.getState()
      if (state.snapshot?.board.id) void state.loadBoard(state.snapshot.board.id).catch(() => {})
      if (state.card?.id) void state.loadCard(state.card.id).catch(() => {})
    })
  }
  source.onmessage = (event) => {
    let msg: { type?: string; boardId?: string | null; cardId?: string | null; clientId?: string | null; memberId?: string | null; miroSync?: unknown; job?: { status?: string } | null; notificationId?: string | null; reason?: string | null; activeWork?: ActiveWorkSession | null; activeWorkAction?: 'upsert' | 'stop' }
    try {
      msg = JSON.parse(event.data)
    } catch {
      return
    }
    if (msg.clientId && msg.clientId === clientId) return
    const state = useStore.getState()
    if (msg.type === 'boards' || msg.type === 'members') void state.loadBoards().catch(() => {})
    if (msg.type === 'members' || msg.type === 'notification') void state.loadSession().catch(() => {})
    if (msg.type === 'notification') void state.loadNotifications().catch(() => {})
    if (msg.type === 'notification' && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('waypoint-notification', { detail: msg }))
    }
    if (msg.type === 'board' && msg.boardId && state.snapshot?.board.id === msg.boardId) void state.loadBoard(msg.boardId).catch(() => {})
    if (msg.type === 'board' && msg.cardId && state.card?.id === msg.cardId) void state.loadCard(msg.cardId).catch(() => {})
    if (msg.type === 'active_work' && msg.boardId) {
      if (msg.activeWorkAction === 'stop' && msg.cardId && msg.memberId) {
        state.applyActiveWorkStop(msg.boardId, msg.cardId, msg.memberId)
      } else if (msg.activeWork) {
        state.applyActiveWorkUpsert(msg.activeWork)
      } else if (state.snapshot?.board.id === msg.boardId) {
        void state.loadBoard(msg.boardId).catch(() => {})
      }
    }
    if (msg.type === 'proposals' && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('waypoint-proposals', { detail: { boardId: msg.boardId ?? null, cardId: msg.cardId ?? null } }))
    }
    if (msg.type === 'miro-sync' && msg.boardId && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('waypoint-miro-sync', { detail: { boardId: msg.boardId, status: msg.miroSync ?? null } }))
    }
    if (msg.type === 'ai_pm_update' && msg.boardId && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('waypoint-ai-pm', { detail: { boardId: msg.boardId, job: msg.job ?? null } }))
      if (msg.job?.status === 'done' && state.snapshot?.board.id === msg.boardId) {
        void state.loadBoard(msg.boardId).catch(() => {})
      }
    }
  }
}

export function memberName(id: string | null | undefined): string {
  if (!id) return 'Someone'
  return useStore.getState().session?.members.find((member) => member.id === id)?.displayName ?? 'Someone'
}
