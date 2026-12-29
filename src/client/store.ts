import { getBranding } from '../shared/branding'
const appName = () => getBranding().appName
import { create } from 'zustand'
import type { CustomTheme } from '../shared/customTheme'
import type {
  ActiveWorkSession,
  AgentProposal,
  AuditLogEntry,
  BoardSnapshot,
  BoardSummary,
  CardDetail,
  CardSummary,
  CommsEvent,
  CommsFrequency,
  CommsIntentClass,
  CommsTransmission,
  CommsVoiceMode,
  ControlTowerSnapshot,
  Member,
  Notification,
  SessionInfo,
} from '../shared/types'
import { api, ApiError, clientId, href } from './api'
import { eventsUrl } from './serverUrl'
import { checkToggleEpoch, reconcileLoadedBoard, reconcileLoadedCard } from './checkToggle'

/**
 * Module-level stable empty arrays for Zustand 5 selectors.
 * Returning a freshly allocated `[]` inside `useStore((s) => ...)` violates
 * `useSyncExternalStore` snapshot referential stability and triggers React #185.
 */
export const EMPTY_MEMBERS: Member[] = []
export const EMPTY_ACTIVE_WORK: ActiveWorkSession[] = []
export const EMPTY_TEMPLATES: NonNullable<BoardSnapshot['templates']> = []
export const EMPTY_CUSTOM_THEMES: CustomTheme[] = []

export interface Toast {
  text: string
  undo?: () => Promise<void>
  retry?: () => Promise<void>
  persistent?: boolean
  pauseOnInteraction?: boolean
}

export interface QueuedReadback {
  transmissionId: string
  agentMemberId: string
  agentName: string
  boardId?: string | null
  cardId?: string | null
  text: string
  intent: CommsIntentClass
  proposalId?: string | null
  proposal?: AgentProposal | null
}

export interface ActiveReadbackGate {
  transmissionId: string
  agentMemberId: string
  agentName: string
  text: string
  intent: CommsIntentClass
  proposal: AgentProposal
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
  controlTower: ControlTowerSnapshot | null
  controlTowerLoading: boolean
  commsFrequency: CommsFrequency
  commsVoiceMode: CommsVoiceMode
  commsTranscript: CommsTransmission[]
  commsReadbackQueue: QueuedReadback[]
  commsActiveReadbackGate: ActiveReadbackGate | null
  commsLastSpokenText: string | null
  loadSession: () => Promise<void>
  loadControlTower: () => Promise<void>
  setCommsFrequency: (freq: CommsFrequency) => void
  setCommsVoiceMode: (mode: CommsVoiceMode) => void
  dismissReadbackGate: () => void
  popQueuedReadback: () => QueuedReadback | null
  setCommsLastSpokenText: (text: string | null) => void
  applyCommsEvent: (event: CommsEvent) => void
  applyAuditEntry: (entry: AuditLogEntry) => void
  applyAgentStatus: (memberId: string, paused: boolean) => void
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

let controlTowerLifecycleManaged = false
let controlTowerActive = false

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
  controlTower: null,
  controlTowerLoading: false,
  commsFrequency: { kind: 'all' },
  commsVoiceMode: 'alert_only',
  commsTranscript: [],
  commsReadbackQueue: [],
  commsActiveReadbackGate: null,
  commsLastSpokenText: null,
  async loadControlTower() {
    set({ controlTowerLoading: true })
    try {
      const ct = await api<ControlTowerSnapshot>('api/control-tower')
      if (controlTowerLifecycleManaged && !controlTowerActive) {
        set({ controlTowerLoading: false })
        return
      }
      const prevFreq = get().commsFrequency
      let nextFreq = prevFreq
      // If still on default 'all' and we have an active/gated agent, keep user choice or honor URL param
      if (typeof window !== 'undefined' && prevFreq.kind === 'all' && get().controlTower === null) {
        const params = new URLSearchParams(window.location.search)
        const freqParam = params.get('freq')
        const cardParam = params.get('card') ?? undefined
        if (freqParam?.startsWith('@')) {
          const handle = freqParam.slice(1).toLowerCase()
          const matched = ct.agentFleet.find((a) => a.username.toLowerCase() === handle || a.memberId === handle)
          if (matched) nextFreq = { kind: 'directed', agentMemberId: matched.memberId, cardId: cardParam ?? matched.activeCardId ?? undefined }
        } else if (freqParam?.startsWith('#')) {
          const bId = freqParam.slice(1)
          const matched = ct.sectors.find((s) => s.id === bId || s.title.toLowerCase() === bId.toLowerCase())
          if (matched) nextFreq = { kind: 'sector', boardId: matched.id }
        } else if (ct.agentFleet.length > 0) {
          const activeAgent = ct.agentFleet.find((a) => a.state === 'waiting_gate' || a.state === 'working') ?? ct.agentFleet[0]
          if (activeAgent) {
            nextFreq = { kind: 'directed', agentMemberId: activeAgent.memberId, cardId: activeAgent.activeCardId ?? undefined }
          }
        }
      }
      // Clear active readback gate if its proposal is no longer pending
      const curGate = get().commsActiveReadbackGate
      const stillPending = curGate ? ct.pendingGates.find((g) => g.id === curGate.proposal.id) : null
      set({
        controlTower: ct,
        controlTowerLoading: false,
        commsFrequency: nextFreq,
        commsTranscript: ct.recentComms.slice().reverse(),
        commsActiveReadbackGate: curGate && stillPending ? { ...curGate, proposal: stillPending } : null,
      })
    } catch {
      set({ controlTowerLoading: false })
    }
  },
  setCommsFrequency(freq) {
    set({ commsFrequency: freq })
    if (typeof window !== 'undefined') {
      const ct = get().controlTower
      const url = new URL(window.location.href)
      if (freq.kind === 'directed') {
        const ag = ct?.agentFleet.find((a) => a.memberId === freq.agentMemberId)
        url.searchParams.set('freq', '@' + (ag?.username ?? freq.agentMemberId))
        if (freq.cardId) url.searchParams.set('card', freq.cardId)
        else url.searchParams.delete('card')
      } else if (freq.kind === 'sector') {
        url.searchParams.set('freq', '#' + freq.boardId)
        url.searchParams.delete('card')
      } else {
        url.searchParams.delete('freq')
        url.searchParams.delete('card')
      }
      window.history.replaceState(null, '', url.pathname + (url.search || '') + url.hash)
    }
  },
  setCommsVoiceMode(mode) {
    set({ commsVoiceMode: mode })
  },
  dismissReadbackGate() {
    set({ commsActiveReadbackGate: null })
  },
  popQueuedReadback() {
    const q = get().commsReadbackQueue
    if (q.length === 0) return null
    const [head, ...rest] = q
    set({ commsReadbackQueue: rest })
    return head
  },
  setCommsLastSpokenText(text) {
    set({ commsLastSpokenText: text })
  },
  applyCommsEvent(ev) {
    if (ev.type === 'comms.tx') {
      const cur = get().commsTranscript
      if (cur.some((t) => t.id === ev.transmission.id)) return
      set({ commsTranscript: [...cur.slice(-39), ev.transmission] })
    } else if (ev.type === 'comms.readback') {
      const cur = get().commsTranscript
      const nextTranscript =
        ev.transmission && !cur.some((t) => t.id === ev.transmission!.id)
          ? [...cur.slice(-39), ev.transmission]
          : cur
      const queued: QueuedReadback = {
        transmissionId: ev.transmissionId,
        agentMemberId: ev.agentMemberId,
        agentName: ev.agentName ?? 'Agent',
        boardId: ev.boardId ?? null,
        cardId: ev.cardId ?? null,
        text: ev.text,
        intent: ev.intent,
        proposalId: ev.proposalId ?? null,
        proposal: ev.proposal ?? null,
      }
      const nextGate: ActiveReadbackGate | null =
        ev.proposal && ev.proposal.status === 'pending'
          ? {
              transmissionId: ev.transmissionId,
              agentMemberId: ev.agentMemberId,
              agentName: ev.agentName ?? ev.proposal.agentName,
              text: ev.text,
              intent: ev.intent,
              proposal: ev.proposal,
            }
          : get().commsActiveReadbackGate
      set({
        commsTranscript: nextTranscript,
        commsReadbackQueue: [...get().commsReadbackQueue.slice(-19), queued],
        commsActiveReadbackGate: nextGate,
      })
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('waypoint-comms', { detail: ev }))
      }
    } else if (ev.type === 'comms.resolved') {
      const curGate = get().commsActiveReadbackGate
      if (curGate && (curGate.transmissionId === ev.transmissionId || (ev.proposalId && curGate.proposal.id === ev.proposalId))) {
        set({ commsActiveReadbackGate: null })
      }
    }
  },
  applyAuditEntry(entry) {
    const ct = get().controlTower
    if (!ct) return
    if (ct.auditTape.some((e) => e.id === entry.id)) return
    set({
      controlTower: {
        ...ct,
        auditTape: [entry, ...ct.auditTape].slice(0, 50),
      },
    })
  },
  applyAgentStatus(memberId, paused) {
    const ct = get().controlTower
    if (!ct) return
    const nextFleet = ct.agentFleet.map((a) =>
      a.memberId === memberId ? { ...a, paused, state: paused ? ('paused' as const) : a.state === 'paused' ? ('idle' as const) : a.state } : a,
    )
    set({
      controlTower: {
        ...ct,
        agentFleet: nextFleet,
        telemetry: {
          ...ct.telemetry,
          activeMcpCount: nextFleet.filter((a) => !a.paused).length,
        },
      },
    })
  },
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
      controlTower: null,
      controlTowerLoading: false,
      commsFrequency: { kind: 'all' },
      commsTranscript: [],
      commsReadbackQueue: [],
      commsActiveReadbackGate: null,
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
    let msg: {
      type?: string
      boardId?: string | null
      cardId?: string | null
      clientId?: string | null
      memberId?: string | null
      miroSync?: unknown
      job?: { status?: string } | null
      notificationId?: string | null
      reason?: string | null
      activeWork?: ActiveWorkSession | null
      activeWorkAction?: 'upsert' | 'stop'
      auditEntry?: AuditLogEntry | null
      commsEvent?: CommsEvent | null
      agentStatus?: { memberId?: string; paused?: boolean } | null
    }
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
    if (msg.type === 'active_work' && state.controlTower) {
      void state.loadControlTower().catch(() => {})
    }
    if (msg.type === 'proposals') {
      if (state.controlTower) void state.loadControlTower().catch(() => {})
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('waypoint-proposals', { detail: { boardId: msg.boardId ?? null, cardId: msg.cardId ?? null } }))
      }
    }
    if (msg.type === 'audit' && msg.auditEntry) {
      state.applyAuditEntry(msg.auditEntry)
    }
    if (msg.type === 'comms' && msg.commsEvent) {
      state.applyCommsEvent(msg.commsEvent)
    }
    if (msg.type === 'agent_status' && msg.agentStatus?.memberId && typeof msg.agentStatus.paused === 'boolean') {
      state.applyAgentStatus(msg.agentStatus.memberId, msg.agentStatus.paused)
    }
    if ((msg.type === 'board' || msg.type === 'boards') && state.controlTower && !state.snapshot) {
      void state.loadControlTower().catch(() => {})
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

/** Control Tower is optional; stop refreshing its data after leaving that view. */
export function setControlTowerActive(active: boolean) {
  controlTowerLifecycleManaged = true
  controlTowerActive = active
  if (!active) useStore.setState({ controlTower: null, controlTowerLoading: false })
}
