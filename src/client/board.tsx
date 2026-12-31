const appName = () => getBranding().appName
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { getBranding, themeFallbackCanvas } from '../shared/branding'
import { BOARD_THEMES } from '../shared/palette'
import { boardHex, boardTheme, labelHex, onColor } from '../shared/palette'
import { ThemePicker } from './themePicker'
import { boardThemeAttr, customThemeDark, customThemeKind, customThemeStyle, resolveBoardTheme, useRootAccent, useRootCustomTheme } from './customThemeView'
import type { CustomTheme } from '../shared/customTheme'
import { isCustomThemeKey } from '../shared/customTheme'
import { parseMiroUrl } from '../shared/miro'
import { parseHex, SURFACE_SWATCHES } from '../shared/color'
import { cardMatches, sortCards, type BoardFilters, type CardSort } from '../shared/boardView'
import type { DueState } from '../shared/due'
import type { ActivityEntry, BoardSummary, CardSummary, List, SavedView, Visibility } from '../shared/types'
import { dueOf, formatWhen } from './format'
import { api, asset } from './api'
import { boardPath, go } from './route'
import { viewPresetLabels } from '../shared/viewPresets'
import { EMPTY_ACTIVE_WORK, EMPTY_CUSTOM_THEMES, EMPTY_MEMBERS, EMPTY_TEMPLATES, memberName, useStore } from './store'
import { Avatar, Dialog, memberById, Menu, MENU_OPEN_EVENT, MenuItem, messageOf } from './ui'
import { BulkActionBar, useBulkSelection } from './bulkSelection'
import { JoyfulBoardWalker, JoyfulEmptyScene, triggerMascotCelebration } from './joyfulLine'

const ThemeDesigner = lazy(() => import('./themeDesigner').then((m) => ({ default: m.ThemeDesigner })))
const ActivityFeed = lazy(() => import('./activityFeed').then((m) => ({ default: m.ActivityFeed })))
const CardSheet = lazy(() => import('./card').then((m) => ({ default: m.CardSheet })))
const MiroEmbedSection = lazy(() => import('./embedAdmin').then((m) => ({ default: m.MiroEmbedSection })))
const ScheduleView = lazy(() => import('./schedule').then((m) => ({ default: m.ScheduleView })))
const TableView = lazy(() => import('./table').then((m) => ({ default: m.TableView })))
const RulesDrawer = lazy(() => import('./rulesDrawer').then((m) => ({ default: m.RulesDrawer })))
const ApprovalsModal = lazy(() => import('./approvalsDrawer').then((m) => ({ default: m.ApprovalsModal })))
const BoardAuditLogModal = lazy(() => import('./auditLogPanel').then((m) => ({ default: m.BoardAuditLogModal })))
const IntakeFormModal = lazy(() => import('./intakeForm').then((m) => ({ default: m.IntakeFormModal })))
const WorkloadView = lazy(() => import('./workload').then((m) => ({ default: m.WorkloadView })))
const WebhooksModal = lazy(() => import('./webhooksModal').then((m) => ({ default: m.WebhooksModal })))
const AgentConnectGuide = lazy(() => import('./agentConnectGuide').then((m) => ({ default: m.AgentConnectGuide })))

type Drag =
  | { kind: 'card'; id: string; width: number; offsetX: number; offsetY: number; x: number; y: number; overList: string; overIndex: number }
  | { kind: 'list'; id: string; width: number; offsetX: number; x: number; y: number; overIndex: number }

type BoardView = 'board' | 'archive' | 'activity' | 'card' | 'calendar' | 'timeline' | 'gantt' | 'table' | 'workload'

interface MiroSyncStatus {
  boardId: string
  enabled: boolean
  state: 'idle' | 'syncing' | 'error'
  lastTriggeredAt: string | null
  lastSyncedAt: string | null
  lastSummary: string | null
  lastError: string | null
}

function syncTimeLabel(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  const sameDay = d.toDateString() === new Date().toDateString()
  return d.toLocaleString(undefined, sameDay ? { hour: 'numeric', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

/** "Sync Miro" button, shown only on boards that are kept in step with Miro. */
function MiroSyncButton({ boardId, canSync }: { boardId: string; canSync: boolean }) {
  const loadBoard = useStore((s) => s.loadBoard)
  const showToast = useStore((s) => s.showToast)
  const [status, setStatus] = useState<MiroSyncStatus | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let gone = false
    setStatus(null)
    api<MiroSyncStatus>(`api/boards/${boardId}/miro-sync`)
      .then((s) => {
        if (!gone) setStatus(s)
      })
      .catch(() => {})
    const onSync = (event: Event) => {
      const detail = (event as CustomEvent<{ boardId: string; status: MiroSyncStatus | null }>).detail
      if (!detail || detail.boardId !== boardId) return
      if (detail.status) setStatus(detail.status)
      else void api<MiroSyncStatus>(`api/boards/${boardId}/miro-sync`).then((s) => !gone && setStatus(s)).catch(() => {})
      // The server also sends a board event, but reload here too so the tab is current
      // even if that event is missed. loadBoard replaces lists/cards in place.
      if (detail.status?.state !== 'syncing') void loadBoard(boardId).catch(() => {})
    }
    window.addEventListener('waypoint-miro-sync', onSync)
    return () => {
      gone = true
      window.removeEventListener('waypoint-miro-sync', onSync)
    }
  }, [boardId, loadBoard])

  if (!status?.enabled) return null

  const syncing = busy || status.state === 'syncing'
  const when = syncTimeLabel(status.lastSyncedAt)
  const label = syncing ? 'Syncing…' : status.state === 'error' ? 'Sync failed' : when ? `Synced ${when}` : ''
  const tip = syncing
    ? 'Syncing with Miro…'
    : status.state === 'error'
      ? `Miro sync failed: ${status.lastError || 'unknown error'}`
      : status.lastSyncedAt
        ? `Last synced with Miro ${syncTimeLabel(status.lastSyncedAt)}${status.lastSummary ? ` · ${status.lastSummary}` : ''}`
        : 'Pull the latest changes from Miro'

  const start = async () => {
    if (syncing) return
    setBusy(true)
    try {
      const next = await api<MiroSyncStatus & { triggered?: boolean; cooldown?: boolean }>(`api/boards/${boardId}/miro-sync`, { method: 'POST' })
      setStatus(next)
      if (next.cooldown) showToast({ text: 'A Miro sync was just requested. Give it a few seconds.' })
      else if (next.state === 'error') showToast({ text: next.lastError || 'The Miro sync could not be started' })
      else showToast({ text: 'Miro sync started. The board will refresh when it finishes.' })
    } catch (err) {
      showToast({ text: messageOf(err) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <span className="miro-sync" title={tip}>
      <button
        type="button"
        className={`ghost miro-sync-btn${syncing ? ' is-syncing' : ''}${status.state === 'error' ? ' is-error' : ''}`}
        onClick={() => void start()}
        disabled={!canSync || syncing}
        aria-label="Sync Miro"
        aria-busy={syncing}
      >
        <span className={`miro-sync-dot ${syncing ? 'syncing' : status.state}`} aria-hidden="true" />
        Sync Miro
      </button>
      {label && (
        <span className="miro-sync-status" aria-live="polite">
          {label}
        </span>
      )}
    </span>
  )
}

export function BoardPage({ boardId, view, cardId }: { boardId: string; view: BoardView; cardId?: string }) {
  const snapshot = useStore((s) => s.snapshot)
  // Custom theme colors are mirrored to <html> so dialogs and the page body pick them up.
  useRootCustomTheme(
    snapshot?.board.id === boardId
      ? resolveBoardTheme(snapshot.board.theme, snapshot.customThemes, snapshot.board.thumbnailThemeTokens, snapshot.board.backgroundThemeTokens)
      : null,
  )
  useRootAccent(
    snapshot?.board.id === boardId ? snapshot.board.theme : 'default',
    snapshot?.board.id === boardId
      ? resolveBoardTheme(snapshot.board.theme, snapshot.customThemes, snapshot.board.thumbnailThemeTokens, snapshot.board.backgroundThemeTokens)
      : null,
  )
  const loadBoard = useStore((s) => s.loadBoard)
  const showToast = useStore((s) => s.showToast)
  const reorderCard = useStore((s) => s.reorderCard)
  const reorderList = useStore((s) => s.reorderList)
  const members = useStore((s) => s.session?.members) ?? EMPTY_MEMBERS
  const [error, setError] = useState('')
  const [filters, setFilters] = useState<BoardFilters>({ q: '', member: '', due: '', files: false, labels: [] })
  const [sort, setSort] = useState<CardSort>('position')
  const [help, setHelp] = useState(false)
  const [settings, setSettings] = useState(false)
  const [rulesOpen, setRulesOpen] = useState(false)
  const [intakeOpen, setIntakeOpen] = useState(false)
  const [webhooksOpen, setWebhooksOpen] = useState(false)
  const [approvalsOpen, setApprovalsOpen] = useState(false)
  const [auditLogOpen, setAuditLogOpen] = useState(false)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [toolsHovered, setToolsHovered] = useState(false)
  const [toolsPinned, setToolsPinned] = useState(false)
  const toolsOpen = toolsHovered || toolsPinned
  const toolsRef = useRef<HTMLDivElement>(null)
  const toolsCloseTimer = useRef<number | null>(null)
  const [pendingProposals, setPendingProposals] = useState(0)

  const closeToolsMenu = () => {
    if (toolsCloseTimer.current !== null) {
      window.clearTimeout(toolsCloseTimer.current)
      toolsCloseTimer.current = null
    }
    setToolsHovered(false)
    setToolsPinned(false)
  }

  const openToolsHover = () => {
    if (toolsCloseTimer.current !== null) {
      window.clearTimeout(toolsCloseTimer.current)
      toolsCloseTimer.current = null
    }
    setToolsHovered(true)
  }

  const scheduleCloseToolsHover = () => {
    if (toolsCloseTimer.current !== null) window.clearTimeout(toolsCloseTimer.current)
    toolsCloseTimer.current = window.setTimeout(() => {
      setToolsHovered(false)
      toolsCloseTimer.current = null
    }, 180)
  }

  useEffect(() => {
    if (!toolsOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (toolsRef.current && !toolsRef.current.contains(event.target as Node)) closeToolsMenu()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeToolsMenu()
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [toolsOpen])

  useEffect(() => {
    return () => {
      if (toolsCloseTimer.current !== null) window.clearTimeout(toolsCloseTimer.current)
    }
  }, [])

  useEffect(() => {
    let alive = true
    const fetchPending = () => {
      api<{ pendingCount: number }>(`api/boards/${encodeURIComponent(boardId)}/proposals?status=pending&limit=50`)
        .then((res) => {
          if (alive) setPendingProposals(res.pendingCount ?? 0)
        })
        .catch(() => {})
    }
    fetchPending()
    const onProp = (ev: Event) => {
      const detail = (ev as CustomEvent<{ boardId?: string | null }>).detail
      if (!detail?.boardId || detail.boardId === boardId) fetchPending()
    }
    window.addEventListener('waypoint-proposals', onProp)
    return () => {
      alive = false
      window.removeEventListener('waypoint-proposals', onProp)
    }
  }, [boardId])
  const [savedViews, setSavedViews] = useState<SavedView[]>([])
  const [savingView, setSavingView] = useState(false)
  const [newViewName, setNewViewName] = useState('')

  useEffect(() => {
    let alive = true
    api<{ views: SavedView[] }>(`api/boards/${encodeURIComponent(boardId)}/saved-views`)
      .then((res) => {
        if (alive) setSavedViews(res.views ?? [])
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [boardId])
  const [selected, setSelected] = useState<string | null>(null)
  const bulk = useBulkSelection()
  const [composeFor, setComposeFor] = useState<string | null>(null)
  const [drag, setDragState] = useState<Drag | null>(null)
  const dragRef = useRef<Drag | null>(null)
  const meId = useStore((s) => s.session?.me?.id ?? 'anon')
  const collapseKey = collapsedListsKey(boardId, meId)
  const [collapsedIds, setCollapsedIds] = useState<string[]>(() => readCollapsedLists(collapsedListsKey(boardId, meId)))
  const collapseKeyRef = useRef(collapseKey)
  const onKeyRef = useRef<(event: KeyboardEvent) => void>(() => {})

  const current = snapshot?.board.id === boardId ? snapshot : null

  useEffect(() => {
    let gone = false
    setError('')
    void loadBoard(boardId).catch((err) => {
      if (!gone) setError(messageOf(err))
    })
    return () => {
      gone = true
    }
  }, [boardId, loadBoard])

  useEffect(() => {
    if (!drag) return
    let frame = 0
    const tick = () => {
      const live = dragRef.current
      if (live) {
        const scroller = document.querySelector('.board-scroll')
        if (scroller) {
          const rect = scroller.getBoundingClientRect()
          if (live.x < rect.left + 56) scroller.scrollLeft -= 14
          if (live.x > rect.right - 56) scroller.scrollLeft += 14
        }
        if (live.kind === 'card') {
          const column = document.querySelector(`[data-list-id="${CSS.escape(live.overList)}"] .list-cards`)
          if (column) {
            const rect = column.getBoundingClientRect()
            if (live.y < rect.top + 36) column.scrollTop -= 10
            if (live.y > rect.bottom - 36) column.scrollTop += 10
          }
        }
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [drag])

  useEffect(() => {
    collapseKeyRef.current = collapseKey
    setCollapsedIds(readCollapsedLists(collapseKey))
  }, [collapseKey])

  function setListCollapsed(listId: string, collapsed: boolean) {
    setCollapsedIds((prev) => {
      const next = collapsed ? (prev.includes(listId) ? prev : [...prev, listId]) : prev.filter((id) => id !== listId)
      try {
        localStorage.setItem(collapseKeyRef.current, JSON.stringify(next))
      } catch {
        /* Private mode or blocked storage: the choice still applies for this visit. */
      }
      return next
    })
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => onKeyRef.current(event)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    if (!selected || !current) return
    const el = document.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(selected)}"]`)
    const active = document.activeElement
    if (el && (active === document.body || active?.hasAttribute('data-card-id'))) el.focus()
  }, [selected, current])

  function setDrag(next: Drag | null) {
    dragRef.current = next
    setDragState(next)
    document.body.classList.toggle('dragging', !!next)
  }

  onKeyRef.current = () => {}

  // Hooks must run on every render, including while the board is still loading or failed to
  // load, so these sit above the early returns below (otherwise React throws error #310).
  const redirectedBoards = useRef<Set<string>>(new Set())
  const loadedBoard = current?.board
  const loadedBoardId = loadedBoard?.id
  const loadedDefaultView = loadedBoard?.defaultView
  useEffect(() => {
    if (!loadedBoardId) return
    if (view === 'board' && loadedDefaultView && loadedDefaultView !== 'board' && !redirectedBoards.current.has(loadedBoardId)) {
      redirectedBoards.current.add(loadedBoardId)
      go(boardPath(loadedBoardId, '/' + loadedDefaultView))
    }
  }, [loadedBoardId, loadedDefaultView, view])

  if (error) {
    return (
      <div className="empty">
        <p>{error}</p>
        <button type="button" className="ghost" onClick={() => go('')}>
          Back to boards
        </button>
      </div>
    )
  }
  if (!current) return <div className="empty">Opening the board…</div>

  const board = current.board
  const filtering = !!(filters.q || filters.member || filters.due || filters.files || filters.labels.length || sort !== 'position')
  const openCards = (listId: string) => sortCards(current.cards.filter((card) => card.listId === listId), sort, current.labels)
  const visibleCard = (card: CardSummary) => cardMatches(card, filters)

  async function moveCard(id: string, listId: string, index: number) {
    const card = current!.cards.find((item) => item.id === id)
    if (!card || !board.canEdit) return
    const fromList = card.listId
    const fromIndex = openCards(fromList).findIndex((item) => item.id === id)
    if (fromList === listId && fromIndex === index) return
    reorderCard(id, listId, index)
    try {
      await api(`api/cards/${id}/move`, { method: 'POST', body: JSON.stringify({ listId, index }) })
      const title = current!.lists.find((list) => list.id === listId)?.title ?? 'another list'
      if (/\b(done|complete|completed|shipped)\b/i.test(title)) {
        triggerMascotCelebration('shipped')
      }
      showToast({
        text: `Moved to ${title}`,
        undo: async () => {
          await api(`api/cards/${id}/move`, { method: 'POST', body: JSON.stringify({ listId: fromList, index: Math.max(0, fromIndex) }) })
          await loadBoard(boardId)
        },
      })
    } catch (err) {
      await loadBoard(boardId)
      showToast({ text: messageOf(err) })
    }
  }

  async function moveList(id: string, index: number) {
    const from = current!.lists.findIndex((list) => list.id === id)
    if (from === index || !board.canEdit) return
    reorderList(id, index)
    try {
      await api(`api/lists/${id}/move`, { method: 'POST', body: JSON.stringify({ index }) })
      showToast({
        text: 'List moved',
        undo: async () => {
          await api(`api/lists/${id}/move`, { method: 'POST', body: JSON.stringify({ index: from }) })
          await loadBoard(boardId)
        },
      })
    } catch (err) {
      await loadBoard(boardId)
      showToast({ text: messageOf(err) })
    }
  }

  async function archiveCard(card: CardSummary) {
    await api(`api/cards/${card.id}/archive`, { method: 'POST' })
    await loadBoard(boardId)
    showToast({
      text: `Archived “${card.title}”`,
      undo: async () => {
        await api(`api/cards/${card.id}/restore`, { method: 'POST' })
        await loadBoard(boardId)
      },
    })
  }

  function beginCardDrag(event: React.PointerEvent, card: CardSummary, grip: boolean) {
    if (!board.canEdit || filtering || board.archivedAt) return
    if (event.button !== 0) return
    if (event.pointerType === 'touch' && !grip) return
    const shell = (event.currentTarget as HTMLElement).closest('[data-card-id]') as HTMLElement | null
    if (!shell) return
    const rect = shell.getBoundingClientRect()
    const pointer = event.pointerId
    const startX = event.clientX
    const startY = event.clientY
    let started = false
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointer) return
      if (!started) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < (ev.pointerType === 'touch' ? 8 : 6)) return
        started = true
        const hit = cardHit(ev.clientX, ev.clientY, card.id, card.listId)
        setDrag({ kind: 'card', id: card.id, width: rect.width, offsetX: startX - rect.left, offsetY: startY - rect.top, x: ev.clientX, y: ev.clientY, overList: hit.listId, overIndex: hit.index })
      } else {
        const hit = cardHit(ev.clientX, ev.clientY, card.id, card.listId)
        const live = dragRef.current
        if (live?.kind === 'card') setDrag({ ...live, x: ev.clientX, y: ev.clientY, overList: hit.listId, overIndex: hit.index })
      }
    }
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      if (!started) return
      const swallow = (event: MouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        window.removeEventListener('click', swallow, true)
      }
      window.addEventListener('click', swallow, true)
      window.setTimeout(() => window.removeEventListener('click', swallow, true), 0)
      const live = dragRef.current
      setDrag(null)
      if (ev.type === 'pointercancel' || !live || live.kind !== 'card') return
      void moveCard(card.id, live.overList, live.overIndex)
    }
    // A native browser drag (for example of a cover photo or selected text) cancels pointer
    // events and shows the red no-drop cursor. Swallow it so the pointer drag keeps going.
    const blockNative = (ev: Event) => {
      ev.preventDefault()
    }
    const finish = (ev: PointerEvent) => {
      window.removeEventListener('dragstart', blockNative, true)
      up(ev)
    }
    window.addEventListener('dragstart', blockNative, true)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }

  function beginListDrag(event: React.PointerEvent, list: List) {
    if (!board.canEdit || filtering || board.archivedAt || event.button !== 0) return
    const shell = (event.currentTarget as HTMLElement).closest('[data-list-id]') as HTMLElement | null
    if (!shell) return
    const rect = shell.getBoundingClientRect()
    const pointer = event.pointerId
    const startX = event.clientX
    const startY = event.clientY
    let started = false
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointer) return
      if (!started) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return
        started = true
        setDrag({ kind: 'list', id: list.id, width: rect.width, offsetX: startX - rect.left, x: ev.clientX, y: ev.clientY, overIndex: listHit(ev.clientX, list.id) })
      } else {
        const live = dragRef.current
        if (live?.kind === 'list') setDrag({ ...live, x: ev.clientX, y: ev.clientY, overIndex: listHit(ev.clientX, list.id) })
      }
    }
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      if (!started) return
      const live = dragRef.current
      setDrag(null)
      if (ev.type === 'pointercancel' || !live || live.kind !== 'list') return
      void moveList(list.id, live.overIndex)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  const flatVisible = current.lists.flatMap((list) => openCards(list.id).filter(visibleCard))

  onKeyRef.current = (event: KeyboardEvent) => {
    if (document.querySelector('.date-picker')) return
    if (view !== 'board') return
    {
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable]')) return
      if (document.querySelector('.backdrop, .sheet')) return
      const cards = flatVisible
      const index = cards.findIndex((card) => card.id === selected)
      if (event.key === '?' ) {
        setHelp(true)
        return
      }
      if (event.key === '/' && !event.metaKey && !event.ctrlKey) {
        event.preventDefault()
        go('search')
        return
      }
      if (event.key === 'n' && board.canEdit && !board.archivedAt) {
        const listId = (index >= 0 ? cards[index].listId : current.lists[0]?.id) ?? null
        setComposeFor(listId)
        return
      }
      if (!cards.length) return
      const currentCard = index >= 0 ? cards[index] : null
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !event.altKey) {
        event.preventDefault()
        const next = cards[Math.max(0, Math.min(cards.length - 1, (index < 0 ? 0 : index) + (event.key === 'ArrowDown' ? 1 : -1)))]
        if (next) setSelected(next.id)
      }
      if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !event.altKey && currentCard) {
        event.preventDefault()
        const lists = current.lists
        const listIndex = lists.findIndex((list) => list.id === currentCard.listId)
        const neighbor = lists[listIndex + (event.key === 'ArrowRight' ? 1 : -1)]
        if (!neighbor) return
        const column = openCards(neighbor.id).filter(visibleCard)
        const here = openCards(currentCard.listId).filter(visibleCard).findIndex((card) => card.id === currentCard.id)
        const next = column[Math.min(column.length - 1, Math.max(0, here))]
        if (next) setSelected(next.id)
      }
      if (event.key === 'Enter' && currentCard) {
        event.preventDefault()
        go(boardPath(boardId, `/c/${encodeURIComponent(currentCard.id)}`))
      }
      if (event.altKey && currentCard && board.canEdit && !board.archivedAt && event.key.startsWith('Arrow')) {
        event.preventDefault()
        const from = openCards(currentCard.listId).findIndex((card) => card.id === currentCard.id)
        if (event.key === 'ArrowUp') void moveCard(currentCard.id, currentCard.listId, Math.max(0, from - 1))
        if (event.key === 'ArrowDown') void moveCard(currentCard.id, currentCard.listId, from + 1)
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          const lists = current.lists
          const listIndex = lists.findIndex((list) => list.id === currentCard.listId)
          const neighbor = lists[listIndex + (event.key === 'ArrowRight' ? 1 : -1)]
          if (neighbor) void moveCard(currentCard.id, neighbor.id, Math.min(from, openCards(neighbor.id).length))
        }
      }
      if (event.key === 'e' && currentCard && board.canEdit && !board.archivedAt) {
        event.preventDefault()
        void archiveCard(currentCard).catch((err) => showToast({ text: messageOf(err) }))
      }
    }
    }

  const preset = viewPresetLabels(board.viewPreset)
  const draggingCard = drag?.kind === 'card' ? current.cards.find((card) => card.id === drag.id) : null
  const miro = parseMiroUrl(board.miroUrl)
  const queryCard = new URLSearchParams(location.search).get('card')
  const sheetId = cardId || queryCard || ''
  const scheduleView = view === 'calendar' || view === 'timeline' || view === 'gantt'
  const bg = board.background
    const customTheme = resolveBoardTheme(board.theme, current?.customThemes, board.thumbnailThemeTokens, board.backgroundThemeTokens)
  const themeKey = boardThemeAttr(board.theme, customTheme, boardTheme(board.theme))
  // An instance theme from a theme pack can paint a canvas unless the board has its own background image.
  const fallback = themeFallbackCanvas(board.theme)
  const canvas = bg.color ?? (fallback && !bg.imageUrl ? fallback : null)
  const pageStyle: Record<string, string> = { '--board': boardHex(board.color) }
  if (canvas) pageStyle['--bg-color'] = canvas
  if (bg.imageUrl) pageStyle['--bg-image'] = `url("${asset(bg.imageUrl)}")`
  pageStyle['--bg-fit'] = bg.fit

  return (
    <div
      className={`${canvas || bg.imageUrl ? 'board-page has-bg' : 'board-page'}${themeKey !== 'default' ? ` theme-${themeKey}` : ''}`}
      data-theme={themeKey}
      data-theme-dark={customThemeDark(customTheme)}
      data-theme-kind={customThemeKind(customTheme)}
      style={{ ...pageStyle, ...customThemeStyle(customTheme) }}
    >
      <header className="board-head">
        <div className="board-title-row">
          <div className="board-identity">
            <span className="board-tick" />
            <h1 className="board-title">{board.title}</h1>
            {!board.canEdit && !board.archivedAt && <span className="viewer-badge" title="Read-only access">Viewer</span>}
            <button
              type="button"
              className="icon-btn board-star-btn"
              aria-label={board.starred ? 'Unstar board' : 'Star board'}
              onClick={() => void api(`api/boards/${board.id}/star`, { method: 'POST', body: JSON.stringify({ starred: !board.starred }) }).then(() => loadBoard(board.id))}
            >
              {board.starred ? '★' : '☆'}
            </button>
            <div className="avatar-stack">
              {current.members.slice(0, 5).map((entry) => {
                const person = memberById(members, entry.memberId)
                return person ? <Avatar key={entry.memberId} person={person} size={24} /> : null
              })}
            </div>
          </div>

          <span className="board-head-divider" aria-hidden="true" />

          <div className="view-switch" role="tablist" aria-label="Board view">
            {(
              [
                ['board', 'Board'],
                ['calendar', 'Calendar'],
                ['timeline', 'Timeline'],
                ['gantt', 'Gantt'],
                ['table', 'Table'],
                ['workload', 'Workload'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-current={view === key || (key === 'board' && view === 'card') ? 'page' : undefined}
                onClick={() => go(boardPath(board.id, key === 'board' ? '' : `/${key}`))}
              >
                <span>{label}</span>
              </button>
            ))}
          </div>

          <div className="board-tools">
            <MiroSyncButton boardId={board.id} canSync={board.canEdit && !board.archivedAt} />
            {(() => {
              const activeFilterCount =
                (filters.q.trim() ? 1 : 0) +
                (filters.member ? 1 : 0) +
                (filters.due ? 1 : 0) +
                (filters.files ? 1 : 0) +
                filters.labels.length +
                (sort !== 'position' ? 1 : 0)
              return (
                <>
                  <button
                    type="button"
                    className={filtersOpen || activeFilterCount > 0 ? 'ghost ws-para-btn filter-toggle-btn is-active' : 'ghost ws-para-btn filter-toggle-btn'}
                    aria-expanded={filtersOpen}
                    aria-controls="board-filters-tray"
                    onClick={() => setFiltersOpen((open) => !open)}
                  >
                    <span className="ws-unslant">
                      <span>Filter</span>
                      {activeFilterCount > 0 && <span className="filter-count-badge">{activeFilterCount}</span>}
                    </span>
                  </button>
                  {activeFilterCount > 0 && !filtersOpen && (
                    <button
                      type="button"
                      className="text-btn filter-quick-clear"
                      onClick={() => {
                        setFilters({ q: '', member: '', due: '', files: false, labels: [] })
                        setSort('position')
                      }}
                    >
                      Clear
                    </button>
                  )}
                </>
              )
            })()}
            <div
              ref={toolsRef}
              className="board-tools-rollover"
              onMouseEnter={openToolsHover}
              onMouseLeave={scheduleCloseToolsHover}
            >
              <button
                type="button"
                className={pendingProposals > 0 ? 'ghost ws-para-btn tools-trigger-btn has-pending' : 'ghost ws-para-btn tools-trigger-btn'}
                aria-haspopup="menu"
                aria-expanded={toolsOpen}
                onClick={() => {
                  if (toolsPinned) closeToolsMenu()
                  else setToolsPinned(true)
                }}
              >
                <span className="ws-unslant">
                  <span>Tools</span>
                  {pendingProposals > 0 && <span className="approvals-badge">{pendingProposals}</span>}
                  <span className="tools-caret" aria-hidden="true">▾</span>
                </span>
              </button>
              {toolsOpen && (
                <div className="menu-pop board-tools-pop" role="menu" aria-label="Board tools">
                  <div className="board-tools-group-label">Governance &amp; Automation</div>
                  <button
                    type="button"
                    role="menuitem"
                    className={pendingProposals > 0 ? 'board-tools-item has-pending' : 'board-tools-item'}
                    onClick={() => { closeToolsMenu(); setApprovalsOpen(true) }}
                  >
                    <span>Approvals</span>
                    {pendingProposals > 0 && <span className="approvals-badge">{pendingProposals}</span>}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="board-tools-item"
                    onClick={() => { closeToolsMenu(); setAuditLogOpen(true) }}
                  >
                    <span>Audit Log</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="board-tools-item"
                    onClick={() => { closeToolsMenu(); setRulesOpen(true) }}
                  >
                    <span>Rules</span>
                  </button>
                  {board.canAdmin && !board.archivedAt && (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className="board-tools-item"
                        onClick={() => { closeToolsMenu(); setIntakeOpen(true) }}
                      >
                        <span>Intake Form</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="board-tools-item"
                        onClick={() => { closeToolsMenu(); setWebhooksOpen(true) }}
                      >
                        <span>Webhooks</span>
                      </button>
                    </>
                  )}
                  <div className="board-tools-sep" role="separator" />
                  <div className="board-tools-group-label">History &amp; Help</div>
                  <button
                    type="button"
                    role="menuitem"
                    className="board-tools-item"
                    onClick={() => { closeToolsMenu(); go(boardPath(board.id, '/archive')) }}
                  >
                    <span>Archive</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="board-tools-item"
                    onClick={() => { closeToolsMenu(); go(boardPath(board.id, '/activity')) }}
                  >
                    <span>Activity</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="board-tools-item"
                    aria-label="Keyboard help"
                    onClick={() => { closeToolsMenu(); setHelp(true) }}
                  >
                    <span>Keyboard shortcuts</span>
                    <kbd>?</kbd>
                  </button>
                </div>
              )}
            </div>
            <button
              type="button"
              className={settings ? 'primary ws-para-btn is-active' : 'primary ws-para-btn'}
              aria-expanded={settings}
              onClick={() => setSettings(true)}
            >
              <span className="ws-unslant">Board</span>
            </button>
          </div>
          <JoyfulBoardWalker
            className="jl-walker-board"
            overlay
            showFloor={false}
            agentNames={current.members
              .map((entry) => memberById(members, entry.memberId))
              .filter((person) => !!person && person.memberType === 'agent' && !person.deactivated)
              .map((person) => person!.displayName)}
            scale={0.22}
            height={36}
          />
        </div>
        {board.archivedAt && (
          <p className="banner">
            This board is archived.
            {board.canEdit && (
              <button type="button" className="text-btn" onClick={() => void api(`api/boards/${board.id}/restore`, { method: 'POST' }).then(() => loadBoard(board.id))}>
                Restore it
              </button>
            )}
          </p>
        )}
        {miro && view === 'board' && <MiroStrip url={board.miroUrl!} />}
        {filtersOpen && (
          <div id="board-filters-tray" className="filters-tray">
            <div className="filters">
              <input aria-label="Filter cards on this board" placeholder="Filter by title" value={filters.q} onChange={(event) => setFilters({ ...filters, q: event.target.value })} />
              <select aria-label="Filter by person" value={filters.member} onChange={(event) => setFilters({ ...filters, member: event.target.value })}>
                <option value="">Anyone</option>
                {members.filter((member) => !member.deactivated).map((member) => (
                  <option key={member.id} value={member.id}>{member.displayName}</option>
                ))}
              </select>
              <select aria-label="Filter by due date" value={filters.due} onChange={(event) => setFilters({ ...filters, due: event.target.value as '' | DueState })}>
                <option value="">Any due date</option>
                <option value="overdue">Overdue</option>
                <option value="soon">Due soon</option>
                <option value="later">Due later</option>
                <option value="complete">Complete</option>
                <option value="none">No due date</option>
              </select>
              <label className="check">
                <input type="checkbox" checked={filters.files} onChange={(event) => setFilters({ ...filters, files: event.target.checked })} />
                Has a file
              </label>
              <select aria-label="Sort cards" value={sort} onChange={(event) => setSort(event.target.value as CardSort)}>
                <option value="position">Sort by position</option>
                <option value="due">Sort by due date</option>
                <option value="title">Sort by title</option>
                <option value="label">Sort by label</option>
              </select>
              {filtering && (
                <button type="button" className="text-btn" onClick={() => { setFilters({ q: '', member: '', due: '', files: false, labels: [] }); setSort('position') }}>
                  Clear
                </button>
              )}
              {board.canEdit && !board.archivedAt && (
                savingView ? (
                  <span className="saved-view-form">
                    <input
                      aria-label="Saved view name"
                      placeholder="View name…"
                      value={newViewName}
                      onChange={(e) => setNewViewName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') { setSavingView(false); setNewViewName('') }
                      }}
                    />
                    <button
                      type="button"
                      className="primary ws-para-btn"
                      disabled={!newViewName.trim()}
                      onClick={async () => {
                        try {
                          const viewType = view === 'table' || view === 'timeline' || view === 'gantt' || view === 'calendar' || view === 'workload' ? view : 'board'
                          const res = await api<{ view: SavedView }>(`api/boards/${encodeURIComponent(board.id)}/saved-views`, {
                            method: 'POST',
                            body: JSON.stringify({ name: newViewName.trim(), viewType, filter: { ...filters, sort } }),
                          })
                          setSavedViews((prev) => [...prev, res.view])
                          setNewViewName('')
                          setSavingView(false)
                          showToast({ text: `Saved view "${res.view.name}"` })
                        } catch (err) {
                          showToast({ text: messageOf(err) })
                        }
                      }}
                    >
                      <span className="ws-unslant">Save</span>
                    </button>
                    <button type="button" className="text-btn" onClick={() => { setSavingView(false); setNewViewName('') }}>
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button type="button" className="text-btn" onClick={() => setSavingView(true)}>
                    + Save view
                  </button>
                )
              )}
            </div>
            {current.labels.length > 0 && (view === 'board' || view === 'card' || scheduleView) && (
              <div className="label-filter" aria-label="Filter by label">
                {current.labels.map((label) => {
                  const on = filters.labels.includes(label.id)
                  return (
                    <button
                      key={label.id}
                      type="button"
                      className={on ? 'on' : undefined}
                      style={{ background: labelHex(label.color), color: onColor(labelHex(label.color)) }}
                      aria-pressed={on}
                      onClick={() => setFilters({
                        ...filters,
                        labels: on ? filters.labels.filter((id) => id !== label.id) : [...filters.labels, label.id],
                      })}
                    >
                      <span>{label.name || label.color}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}
        {savedViews.length > 0 && (
          <div className="saved-views-bar" aria-label="Saved views">
            <span className="muted saved-views-label">Saved views:</span>
            {savedViews.map((sv) => (
              <span key={sv.id} className="saved-view-pill">
                <button
                  type="button"
                  className="saved-view-apply"
                  onClick={() => {
                    setFilters({
                      q: sv.filter.q ?? '',
                      member: sv.filter.member ?? '',
                      due: (sv.filter.due ?? '') as '' | DueState,
                      files: !!sv.filter.files,
                      labels: Array.isArray(sv.filter.labels) ? sv.filter.labels : [],
                    })
                    if (sv.filter.sort) setSort(sv.filter.sort as CardSort)
                    go(boardPath(board.id, sv.viewType === 'board' ? '' : `/${sv.viewType}`))
                  }}
                >
                  <span>{sv.name}</span>
                </button>
                {board.canEdit && (
                  <button
                    type="button"
                    className="saved-view-del"
                    aria-label={`Delete saved view ${sv.name}`}
                    onClick={async () => {
                      try {
                        await api(`api/saved-views/${encodeURIComponent(sv.id)}`, { method: 'DELETE' })
                        setSavedViews((prev) => prev.filter((x) => x.id !== sv.id))
                      } catch (err) {
                        showToast({ text: messageOf(err) })
                      }
                    }}
                  >
                    <span>×</span>
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
        {filtering && !scheduleView && <p className="muted" style={{ margin: 0, fontSize: 12 }}>Filters are on, so cards stay put. Clear them to drag.</p>}
        <p className="swipe-hint">Swipe sideways for the next list.</p>
      </header>
      {view === 'archive' ? (
        <ArchiveView boardId={boardId} canEdit={board.canEdit} canAdmin={board.canAdmin} />
      ) : view === 'activity' ? (
        <ActivityView boardId={boardId} />
      ) : scheduleView ? (
        <Suspense fallback={<div className="muted" style={{ padding: 24 }}>Loading view…</div>}>
          <ScheduleView
            snapshot={current}
            mode={view}
            filters={filters}
            onOpen={(id) => go(boardPath(boardId, `/${view}?card=${encodeURIComponent(id)}`))}
          />
        </Suspense>
      ) : view === 'table' ? (
        <Suspense fallback={<div className="muted" style={{ padding: 24 }}>Loading table…</div>}>
          <TableView
            snapshot={current}
            members={members}
            filterCard={visibleCard}
            onOpen={(id) => go(boardPath(boardId, '/table?card=' + encodeURIComponent(id)))}
            selectable={board.canEdit && !board.archivedAt}
            selectedIds={bulk.selectedIds}
            onToggleSelect={bulk.toggle}
          />
        </Suspense>
      ) : view === 'workload' ? (
        <Suspense fallback={<div className="muted" style={{ padding: 24 }}>Loading workload…</div>}>
          <WorkloadView snapshot={current} members={members} filterCard={visibleCard} onOpen={(id) => go(boardPath(boardId, `/workload?card=${encodeURIComponent(id)}`))} onRefresh={() => loadBoard(boardId)} />
        </Suspense>
      ) : (
        <div className="board-scroll">
          {renderLists()}
          {board.canEdit && !board.archivedAt && <AddList boardId={board.id} label={preset.addList} />}
        </div>
      )}
      {(view === 'board' || view === 'card' || view === 'table') && board.canEdit && !board.archivedAt && (
        <BulkActionBar
          boardId={boardId}
          lists={current.lists}
          selectedIds={bulk.selectedIds}
          onClear={bulk.clear}
          onDone={(text) => {
            showToast({ text })
            void loadBoard(boardId)
          }}
          onError={(text) => showToast({ text })}
        />
      )}
      {sheetId && view !== 'archive' && view !== 'activity' && (
        <Suspense fallback={null}>
          <CardSheet
            cardId={sheetId}
            boardId={boardId}
            onClose={() => go(boardPath(boardId, view === 'card' || view === 'board' ? '' : `/${view}`))}
          />
        </Suspense>
      )}
      {draggingCard && drag?.kind === 'card' && (
        <div className="drag-ghost card" style={{ width: drag.width, left: drag.x - drag.offsetX, top: drag.y - drag.offsetY }}>
          <CardFace card={draggingCard} members={members} labels={current.labels} />
        </div>
      )}
      {help && <Help onClose={() => setHelp(false)} />}
      {settings && <BoardSettings board={board} onClose={() => setSettings(false)} />}
      <Suspense fallback={null}>
        {rulesOpen && <RulesDrawer boardId={boardId} canEdit={board.canEdit && !board.archivedAt} onClose={() => setRulesOpen(false)} />}
        {intakeOpen && snapshot && <IntakeFormModal boardId={boardId} lists={snapshot.lists} customFields={snapshot.customFields ?? []} onClose={() => setIntakeOpen(false)} />}
        {webhooksOpen && snapshot && <WebhooksModal boardId={boardId} onClose={() => setWebhooksOpen(false)} />}
        {approvalsOpen && (
          <ApprovalsModal
            boardId={boardId}
            canEdit={board.canEdit && !board.archivedAt}
            canAdmin={board.canAdmin && !board.archivedAt}
            onClose={() => setApprovalsOpen(false)}
            onBoardChanged={() => {
              void loadBoard(boardId)
            }}
          />
        )}
        {auditLogOpen && (
          <BoardAuditLogModal
            boardId={boardId}
            members={members}
            onClose={() => setAuditLogOpen(false)}
          />
        )}
      </Suspense>
    </div>
  )

  function renderLists() {
    const lists = current!.lists.filter((list) => drag?.kind !== 'list' || list.id !== drag.id)
    const nodes: React.ReactNode[] = []
    lists.forEach((list, index) => {
      if (drag?.kind === 'list' && drag.overIndex === index) nodes.push(<div key="slot" className="drop-col" />)
      nodes.push(
        <ListColumn
          key={list.id}
          list={list}
          cards={openCards(list.id).filter(visibleCard)}
          drag={drag}
          selected={selected}
          addCardLabel={preset.addCard}
          canEdit={board.canEdit && !board.archivedAt}
          filtering={filtering}
          compose={composeFor === list.id}
          bulkSelected={bulk.selectedIds}
          onToggleBulk={bulk.toggle}
          onCompose={(open) => setComposeFor(open ? list.id : null)}
          onSelect={setSelected}
          onOpen={(id) => go(boardPath(boardId, `/c/${encodeURIComponent(id)}`))}
          onCardPointer={(event, card, grip) => beginCardDrag(event, card, grip)}
          onListPointer={(event) => beginListDrag(event, list)}
          onMoveList={(delta) => {
            const from = current!.lists.findIndex((item) => item.id === list.id)
            void moveList(list.id, Math.max(0, Math.min(current!.lists.length - 1, from + delta)))
          }}
          onArchiveList={() => void archiveList(list)}
          onArchiveCards={() => void archiveAll(list)}
          onRename={(title) => void api(`api/lists/${list.id}`, { method: 'PATCH', body: JSON.stringify({ title }) }).then(() => loadBoard(boardId))}
          onColor={(color) => void api(`api/lists/${list.id}`, { method: 'PATCH', body: JSON.stringify({ color }) }).then(() => loadBoard(boardId))}
          collapsed={collapsedIds.includes(list.id)}
          onCollapse={(collapsed) => setListCollapsed(list.id, collapsed)}
          labels={current!.labels}
          members={members}
        />,
      )
    })
    if (drag?.kind === 'list' && drag.overIndex >= lists.length) nodes.push(<div key="slot-end" className="drop-col" />)
    return nodes
  }

  async function archiveList(list: List) {
    await api(`api/lists/${list.id}/archive`, { method: 'POST' })
    await loadBoard(boardId)
    showToast({
      text: `Archived “${list.title}”`,
      undo: async () => {
        await api(`api/lists/${list.id}/restore`, { method: 'POST' })
        await loadBoard(boardId)
      },
    })
  }

  async function archiveAll(list: List) {
    const data = await api<{ ids: string[] }>(`api/lists/${list.id}/archive-cards`, { method: 'POST' })
    await loadBoard(boardId)
    showToast({
      text: `Archived ${data.ids.length} cards`,
      undo: async () => {
        if (data.ids.length) await api('api/archived-cards/restore', { method: 'POST', body: JSON.stringify({ ids: data.ids }) })
        await loadBoard(boardId)
      },
    })
  }
}

/** Per-user, per-board collapsed column ids live in this browser only, so collapsing a list never changes a teammate's view. */
function collapsedListsKey(boardId: string, memberId: string): string {
  return `waypoint:collapsed-lists:${boardId}:${memberId}`
}

function readCollapsedLists(key: string): string[] {
  try {
    const raw = localStorage.getItem(key)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

function CollapseListIcon() {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 3.5v13" />
      <path d="M15.5 6.5 12 10l3.5 3.5" />
    </svg>
  )
}

function ExpandListIcon() {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M16 3.5v13" />
      <path d="M4.5 6.5 8 10l-3.5 3.5" />
    </svg>
  )
}

function cardHit(x: number, y: number, cardId: string, fallback: string): { listId: string; index: number } {
  const columns = [...document.querySelectorAll<HTMLElement>('[data-list-id]')]
  let column = columns.find((el) => {
    const rect = el.getBoundingClientRect()
    return x >= rect.left && x <= rect.right
  })
  if (!column) {
    column = columns.reduce<HTMLElement | undefined>((best, el) => {
      if (!best) return el
      const ar = Math.abs(x - (el.getBoundingClientRect().left + el.getBoundingClientRect().width / 2))
      const br = Math.abs(x - (best.getBoundingClientRect().left + best.getBoundingClientRect().width / 2))
      return ar < br ? el : best
    }, undefined)
  }
  const listId = column?.dataset.listId || fallback
  const cards = [...(column?.querySelectorAll<HTMLElement>('[data-card-id]') ?? [])].filter((el) => el.dataset.cardId !== cardId)
  let index = cards.length
  for (let i = 0; i < cards.length; i++) {
    const rect = cards[i].getBoundingClientRect()
    if (y < rect.top + rect.height / 2) {
      index = i
      break
    }
  }
  return { listId, index }
}

function listHit(x: number, listId: string): number {
  const columns = [...document.querySelectorAll<HTMLElement>('[data-list-id]')].filter((el) => el.dataset.listId !== listId)
  for (let i = 0; i < columns.length; i++) {
    const rect = columns[i].getBoundingClientRect()
    if (x < rect.left + rect.width / 2) return i
  }
  return columns.length
}

function CardFace({
  card,
  members,
  labels,
  onGrip,
}: {
  card: CardSummary
  members: import('../shared/types').Member[]
  labels: { id: string; name: string; color: string }[]
  onGrip?: (event: React.PointerEvent) => void
}) {
  const due = dueOf(card.dueAt, card.dueComplete)
  const people = card.memberIds.map((id) => memberById(members, id)).filter((person) => person != null)
  const activeWorkList = useStore((s) => s.snapshot?.activeWork)
  const activeSessions = useMemo(() => {
    if (!activeWorkList || activeWorkList.length === 0) return EMPTY_ACTIVE_WORK
    const nowIso = new Date().toISOString()
    return activeWorkList.filter((w) => w.cardId === card.id && w.expiresAt > nowIso)
  }, [activeWorkList, card.id])
  return (
    <>
      {card.cover ? (
        <img className={card.coverSize === 'compact' ? 'card-cover compact' : 'card-cover'} src={asset(card.cover.url)} alt="" draggable={false} />
      ) : card.coverColor ? (
        <div className={card.coverSize === 'compact' ? 'card-color compact' : 'card-color'} style={{ background: card.coverColor }} />
      ) : null}
      <div className="card-body">
        {card.labelIds.length > 0 && (
          <div className="labels">
            {card.labelIds.map((id) => {
              const label = labels.find((item) => item.id === id)
              if (!label) return null
              return <span key={id} className="label-pip" style={{ background: labelHex(label.color) }} title={label.name || label.color} />
            })}
          </div>
        )}
        <div className="split card-title-row">
          <h3 className="card-title">{card.title}</h3>
          {onGrip && (
            <button
              type="button"
              className="grip icon-btn"
              aria-label={`Drag ${card.title}`}
              onPointerDown={(event) => {
                event.stopPropagation()
                onGrip(event)
              }}
              onClick={(event) => event.stopPropagation()}
            >
              ⋮⋮
            </button>
          )}
        </div>
        {activeSessions.length > 0 && (
          <div
            className="card-active-work-strip"
            title={activeSessions.map((w) => `${w.actorName}${w.actorType === 'agent' ? ' [AI]' : ''}: ${w.actionText}`).join(' · ')}
          >
            <span className="pm-live-dot" aria-hidden="true" />
            <span className="card-active-work-actor">{activeSessions[0].actorName}</span>
            {activeSessions[0].actorType === 'agent' && <span className="gantt-ai-chip">✦ AI</span>}
            <span className="card-active-work-action">{activeSessions[0].actionText}</span>
            {activeSessions.length > 1 && <span className="card-active-work-more">+{activeSessions.length - 1}</span>}
          </div>
        )}
        <div className="card-meta">
          {due !== 'none' && <span className={`chip chip-${due}`}>{due === 'complete' ? 'Done' : formatWhen(card.dueAt, false)}</span>}
          {card.hasDescription && <span className="chip">Notes</span>}
          {card.counts.comments > 0 && <span className="chip">{card.counts.comments} comments</span>}
          {card.counts.attachments > 0 && <span className="chip">{card.counts.attachments} files</span>}
          {card.counts.checkItems > 0 && (
            <span className="chip">
              {card.counts.checkItemsChecked}/{card.counts.checkItems}
            </span>
          )}
          {card.miroUrl && <span className="chip">Miro</span>}
          <span className="avatar-stack">
            {people.map((person) => (
              <span key={person.id} className={card.inactiveMemberIds?.includes(person.id) ? 'inactive-assignee' : undefined} title={card.inactiveMemberIds?.includes(person.id) ? person.displayName + ' (no access)' : person.displayName}>
                <Avatar person={person} size={22} />
              </span>
            ))}
          </span>
        </div>
      </div>
    </>
  )
}

function ListColumn(props: {
  list: List
  cards: CardSummary[]
  drag: Drag | null
  selected: string | null
  canEdit: boolean
  filtering: boolean
  compose: boolean
  onCompose: (open: boolean) => void
  addCardLabel?: string
  onSelect: (id: string) => void
  onOpen: (id: string) => void
  onCardPointer: (event: React.PointerEvent, card: CardSummary, grip: boolean) => void
  onListPointer: (event: React.PointerEvent) => void
  onMoveList: (delta: number) => void
  onArchiveList: () => void
  onArchiveCards: () => void
  onRename: (title: string) => void
  onColor: (color: string | null) => void
  collapsed: boolean
  onCollapse: (collapsed: boolean) => void
  labels: { id: string; name: string; color: string }[]
  members: import('../shared/types').Member[]
  bulkSelected?: string[]
  onToggleBulk?: (id: string) => void
}) {
  const { list, cards, drag, collapsed } = props
  const stripPress = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [title, setTitle] = useState(list.title)
  const placeholder = drag?.kind === 'card' && drag.overList === list.id
  const shown = cards.filter((card) => drag?.kind !== 'card' || card.id !== drag.id)
  const items: Array<{ key: string; node: React.ReactNode }> = []
  shown.forEach((card, index) => {
    if (placeholder && drag.overIndex === index) items.push({ key: 'slot', node: <div className="drop-slot" /> })
    items.push({
      key: card.id,
      node: (
        <article
          className={(props.selected === card.id ? 'card is-selected' : 'card') + (props.bulkSelected?.includes(card.id) ? ' is-bulk-selected' : '')}
          data-card-id={card.id}
          tabIndex={0}
          onFocus={() => props.onSelect(card.id)}
          onClick={() => props.onOpen(card.id)}
          onPointerDown={(event) => {
            if (event.pointerType !== 'mouse') return
            const target = event.target as HTMLElement | null
            if (target?.closest('a, button, input, textarea, select, [contenteditable="true"]')) return
            props.onCardPointer(event, card, false)
          }}
          onDragStart={(event) => event.preventDefault()}
        >
          {props.canEdit && props.onToggleBulk && (
            <label className="card-bulk-check" onClick={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()}>
              <input
                type="checkbox"
                aria-label={'Select ' + card.title}
                checked={props.bulkSelected?.includes(card.id) ?? false}
                onChange={() => props.onToggleBulk?.(card.id)}
              />
            </label>
          )}
          <CardFace
            card={card}
            members={props.members}
            labels={props.labels}
            onGrip={(event) => props.onCardPointer(event, card, true)}
          />
        </article>
      ),
    })
  })
  if (placeholder && drag.overIndex >= shown.length) items.push({ key: 'slot-end', node: <div className="drop-slot" /> })

  return (
    <section
      className={`list stage-${list.stage ?? 'other'}${collapsed ? ' is-collapsed' : ''}${collapsed && placeholder ? ' is-drop-target' : ''}${list.color ? ' has-color' : ''}`}
      data-list-id={list.id}
      style={list.color ? { ['--list-color' as string]: list.color } : undefined}
    >
      {collapsed ? (
        <div
          className="list-collapsed-strip"
          title={`Expand list ${list.title}`}
          onPointerDown={(event) => {
            stripPress.current = { x: event.clientX, y: event.clientY, moved: false }
            // Dragging the slim strip still reorders the list.
            props.onListPointer(event)
          }}
          onPointerMove={(event) => {
            const press = stripPress.current
            if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) >= 4) press.moved = true
          }}
          onClick={() => {
            const press = stripPress.current
            stripPress.current = null
            if (press?.moved || drag) return
            props.onCollapse(false)
          }}
        >
          <button
            type="button"
            className="icon-btn list-expand-btn"
            aria-label={`Expand list ${list.title}`}
            title={`Expand list ${list.title}`}
            aria-expanded={false}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              props.onCollapse(false)
            }}
          >
            <ExpandListIcon />
          </button>
          <span className="count list-collapsed-count" aria-label={`${cards.length} ${cards.length === 1 ? 'card' : 'cards'}`}>{cards.length}</span>
          <h3 className="list-collapsed-title">{list.title}</h3>
        </div>
      ) : null}
      {!collapsed && (
      <>
      <header className="list-head">
        {renaming ? (
          <input
            value={title}
            autoFocus
            aria-label="List title"
            onChange={(event) => setTitle(event.target.value)}
            onBlur={() => {
              setRenaming(false)
              if (title.trim() && title.trim() !== list.title) props.onRename(title.trim())
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') (event.target as HTMLInputElement).blur()
              if (event.key === 'Escape') {
                setTitle(list.title)
                setRenaming(false)
              }
            }}
          />
        ) : (
          <h3>{list.title}</h3>
        )}
        <span className="count">{cards.length}</span>
        <button
          type="button"
          className="icon-btn list-collapse-btn"
          aria-label={`Collapse list ${list.title}`}
          title="Collapse list"
          aria-expanded={true}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => props.onCollapse(true)}
        >
          <CollapseListIcon />
        </button>
        {props.canEdit && (
          <Menu label="⋯" align="right">
            <MenuItem onClick={() => { setTitle(list.title); setRenaming(true) }}>Rename</MenuItem>
            <MenuItem onClick={() => props.onColor(null)}>Clear list color</MenuItem>
            <MenuItem onClick={() => props.onMoveList(-1)}>Move left</MenuItem>
            <MenuItem onClick={() => props.onMoveList(1)}>Move right</MenuItem>
            <MenuItem onClick={props.onArchiveCards}>Archive all cards</MenuItem>
            <MenuItem danger onClick={props.onArchiveList}>Archive list</MenuItem>
          </Menu>
        )}
        {props.canEdit && <ListColorPicker title={list.title} color={list.color} onColor={props.onColor} />}
        {props.canEdit && (
          <button type="button" className="grip icon-btn" aria-label={`Drag list ${list.title}`} onPointerDown={props.onListPointer}>
            ⇄
          </button>
        )}
      </header>
      <div className="list-cards">
        {items.map((item) => (
          <div key={item.key}>{item.node}</div>
        ))}
        {shown.length === 0 && !placeholder && (
          <div className="empty jl-empty-col">
            <JoyfulEmptyScene variant="list" compact />
            <p style={{ margin: 0 }}>Nothing here yet.</p>
          </div>
        )}
      </div>
      {props.canEdit && (
        <div className="composer">
          {props.compose ? (
            <Composer
              listId={list.id}
              onDone={() => props.onCompose(false)}
            />
          ) : (
            <button type="button" className="text-btn" onClick={() => props.onCompose(true)}>
              {props.addCardLabel ?? 'Add a card'}
            </button>
          )}
        </div>
      )}
      </>
      )}
    </section>
  )
}

/** Swatch names for the list color tray. A theme pack can override names through listSwatchNames. */
const LIST_SWATCH_NAMES: Record<string, string> = {
  '#4f46e5': 'Indigo',
  '#e0e7ff': 'Light Indigo',
  '#d97706': 'Amber',
  '#0f766e': 'Teal',
  '#f6f5f2': 'Warm Neutral',
  '#ffffff': 'White',
  '#d6d9e0': 'Light Gray',
  '#cbd5e1': 'Mist',
  '#64748b': 'Cool Gray',
  '#475569': 'Charcoal',
  '#334155': 'Slate',
  '#0f172a': 'Ink',
  '#000000': 'Black',
}

function listSwatchName(hex: string): string {
  return getBranding().listSwatchNames[hex.toLowerCase()] ?? LIST_SWATCH_NAMES[hex] ?? hex
}

/** Circular list color button that opens a compact tray of brand swatches, a None option, and a custom color. */
function ListColorPicker({ title, color, onColor }: { title: string; color: string | null; onColor: (color: string | null) => void }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const current = color ? color.toLowerCase() : null
  const [hexText, setHexText] = useState(current ?? '')
  useEffect(() => {
    setHexText(current ?? '')
  }, [current, open])
  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false)
    }
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    const other = (event: Event) => {
      if ((event as CustomEvent<HTMLElement | null>).detail !== ref.current) setOpen(false)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', key)
    document.addEventListener(MENU_OPEN_EVENT, other)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', key)
      document.removeEventListener(MENU_OPEN_EVENT, other)
    }
  }, [open])
  function choose(next: string | null) {
    onColor(next)
    setOpen(false)
  }
  function applyHexText() {
    const raw = hexText.trim()
    const parsed = parseHex(raw.startsWith('#') || raw === '' ? raw : '#' + raw)
    if (parsed && parsed !== current) onColor(parsed)
    else if (!parsed) setHexText(current ?? '')
  }
  return (
    <div className="list-color" ref={ref}>
      <button
        type="button"
        className={current ? 'list-color-btn' : 'list-color-btn is-empty'}
        style={current ? { background: current } : undefined}
        aria-label={'Color for ' + title}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="List color"
        onClick={() => {
          const next = !open
          if (next) document.dispatchEvent(new CustomEvent(MENU_OPEN_EVENT, { detail: ref.current }))
          setOpen(next)
        }}
      />
      {open && (
        <div className="list-color-tray" role="dialog" aria-label={'List color for ' + title}>
          <div className="list-color-swatches" role="group" aria-label="Brand colors">
            {SURFACE_SWATCHES.map((hex) => {
              const name = listSwatchName(hex)
              return (
                <button
                  key={hex}
                  type="button"
                  className={current === hex ? 'list-color-swatch on' : 'list-color-swatch'}
                  style={{ background: hex }}
                  aria-label={name}
                  aria-pressed={current === hex}
                  title={name}
                  onClick={() => choose(hex)}
                />
              )
            })}
          </div>
          <div className="list-color-custom">
            <button type="button" className={current ? 'list-color-none' : 'list-color-none on'} aria-pressed={!current} onClick={() => choose(null)} title="No list color">
              <span className="list-color-none-dot" aria-hidden="true" />
              None
            </button>
            <label className="list-color-custom-pick" title="Custom color">
              <input
                type="color"
                aria-label={'Custom color for ' + title}
                value={current ?? '#d3d3d3'}
                onChange={(event) => onColor(event.target.value.toLowerCase())}
              />
              <span>Custom</span>
            </label>
            <input
              className="list-color-hex"
              aria-label={'Custom hex color for ' + title}
              value={hexText}
              placeholder="#rrggbb"
              spellCheck={false}
              maxLength={7}
              onChange={(event) => setHexText(event.target.value)}
              onBlur={applyHexText}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  applyHexText()
                }
              }}
            />
          </div>
        </div>
      )}
    </div>
  )
}

function Composer({ listId, onDone }: { listId: string; onDone: () => void }) {
  const [text, setText] = useState('')
  const loadBoard = useStore((s) => s.loadBoard)
  const showToast = useStore((s) => s.showToast)
  const templates = useStore((s) => s.snapshot?.templates) ?? EMPTY_TEMPLATES
  const [busy, setBusy] = useState(false)
  async function submit() {
    if (!text.trim() || busy) return
    setBusy(true)
    try {
      const data = await api<{ cards: CardSummary[] }>(`api/lists/${listId}/cards`, { method: 'POST', body: JSON.stringify({ title: text }) })
      await loadBoard(data.cards[0]?.boardId ?? '')
      showToast({
        text: data.cards.length > 1 ? `Added ${data.cards.length} cards` : 'Card added',
        undo: async () => {
          for (const card of data.cards) await api(`api/cards/${card.id}/archive`, { method: 'POST' })
          if (data.cards[0]) await loadBoard(data.cards[0].boardId)
        },
      })
      onDone()
    } catch (err) {
      showToast({ text: messageOf(err) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      {templates.length > 0 && (
        <select
          aria-label="Card template"
          defaultValue=""
          onChange={(event) => {
            const templateId = event.target.value
            event.currentTarget.value = ''
            if (!templateId) return
            setBusy(true)
            const chosen = templates.find((item) => item.id === templateId)
            void api<{ cards: CardSummary[] }>(`api/lists/${listId}/cards`, {
              method: 'POST',
              body: JSON.stringify({ title: chosen?.title || 'Card', templateId }),
            })
              .then(async (data) => {
                if (data.cards[0]) await loadBoard(data.cards[0].boardId)
                onDone()
              })
              .catch((err) => showToast({ text: messageOf(err) }))
              .finally(() => setBusy(false))
          }}
        >
          <option value="">From a template…</option>
          {templates.map((template) => (
            <option key={template.id} value={template.id}>{template.title}</option>
          ))}
        </select>
      )}
      <textarea autoFocus aria-label="Card titles" placeholder="Card title. One card per line." value={text} onChange={(event) => setText(event.target.value)} />
      <div className="row" style={{ marginTop: 6 }}>
        <button className="primary" type="submit" disabled={busy || !text.trim()}>
          Add
        </button>
        <button className="text-btn" type="button" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  )
}

function AddList({ boardId, label = 'Add a list' }: { boardId: string; label?: string }) {
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('')
  const loadBoard = useStore((s) => s.loadBoard)
  const showToast = useStore((s) => s.showToast)
  if (!open) {
    return (
      <button
        type="button"
        className="add-list-btn"
        aria-label={label}
        title={label}
        onClick={() => setOpen(true)}
      >
        +
      </button>
    )
  }
  return (
    <form
      className="list"
      onSubmit={(event) => {
        event.preventDefault()
        void api(`api/boards/${boardId}/lists`, { method: 'POST', body: JSON.stringify({ title }) })
          .then(() => loadBoard(boardId))
          .then(() => setOpen(false))
          .catch((err) => showToast({ text: messageOf(err) }))
      }}
    >
      <div className="composer">
        <input aria-label="List title" autoFocus placeholder="List title" value={title} onChange={(event) => setTitle(event.target.value)} />
        <div className="row" style={{ marginTop: 6 }}>
          <button className="primary" type="submit" disabled={!title.trim()}>
            Add list
          </button>
          <button className="text-btn" type="button" onClick={() => setOpen(false)}>
            Cancel
          </button>
        </div>
      </div>
    </form>
  )
}

function MiroStrip({ url }: { url: string }) {
  const parsed = parseMiroUrl(url)
  const [embed, setEmbed] = useState(false)
  const [failed, setFailed] = useState(false)
  if (!parsed) return null
  return (
    <div className="stack">
      <div className="row">
        <a href={parsed.boardUrl} target="_blank" rel="noreferrer">
          Open the linked Miro board
        </a>
        <button type="button" className="text-btn" onClick={() => setEmbed((value) => !value)}>
          {embed ? 'Hide embed' : 'Show embed'}
        </button>
      </div>
      {embed && (
        <>
          <iframe className="miro-frame" title="Miro board" src={parsed.embedUrl} allow="fullscreen; clipboard-read; clipboard-write" onError={() => setFailed(true)} />
          {(failed || true) && <p className="muted">If the board stays blank, open the link. Miro may ask you to sign in there. {appName()} itself does not.</p>}
        </>
      )}
    </div>
  )
}

function Help({ onClose }: { onClose: () => void }) {
  return (
    <Dialog title="Keyboard" onClose={onClose}>
      <ul className="help-list">
        <li><span>Move the highlight</span><span><kbd className="kbd">↑</kbd> <kbd className="kbd">↓</kbd> <kbd className="kbd">←</kbd> <kbd className="kbd">→</kbd></span></li>
        <li><span>Move the card</span><span><kbd className="kbd">Alt</kbd> + arrows</span></li>
        <li><span>Open the card</span><span><kbd className="kbd">Enter</kbd></span></li>
        <li><span>Add a card</span><span><kbd className="kbd">n</kbd></span></li>
        <li><span>Archive the card</span><span><kbd className="kbd">e</kbd></span></li>
        <li><span>Search</span><span><kbd className="kbd">/</kbd></span></li>
        <li><span>Close</span><span><kbd className="kbd">Esc</kbd></span></li>
      </ul>
      <p className="muted">On a touch screen, drag a card by the grip. A mouse can drag the card itself. List order is the grip on the list, or Move left and Move right.</p>
    </Dialog>
  )
}

function BoardSettings({ board, onClose }: { board: BoardSummary; onClose: () => void }) {
  const loadBoard = useStore((s) => s.loadBoard)
  const loadBoards = useStore((s) => s.loadBoards)
  const members = useStore((s) => s.session?.members) ?? EMPTY_MEMBERS
  const showToast = useStore((s) => s.showToast)
  const [title, setTitle] = useState(board.title)
  const [description, setDescription] = useState(board.description)
  const [visibility, setVisibility] = useState<Visibility>(board.visibility)
  const [miroUrl, setMiroUrl] = useState(board.miroUrl ?? '')
  const [copyTitle, setCopyTitle] = useState(`${board.title} copy`)
  const [error, setError] = useState('')

  async function save() {
    try {
      await api(`api/boards/${board.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ title, description, visibility, miroUrl: miroUrl.trim() || null }),
      })
      await loadBoard(board.id)
      onClose()
    } catch (err) {
      setError(messageOf(err))
    }
  }

  return (
    <Dialog title="Board settings" onClose={onClose} wide>
      <p className="muted">
        {board.canAdmin
          ? 'You are a board admin here. You can change the settings, the background, and who is on this board.'
          : 'You can look. Only a board admin can change the settings, the background, or who is on this board.'}
      </p>
      <label className="field">
        <span className="field-label">Title</span>
        <input value={title} disabled={!board.canAdmin} onChange={(event) => setTitle(event.target.value)} />
      </label>
      <label className="field">
        <span className="field-label">Description</span>
        <textarea rows={3} value={description} disabled={!board.canAdmin} onChange={(event) => setDescription(event.target.value)} />
      </label>
      <label className="field">
        <span className="field-label">Visibility</span>
        <select value={visibility} disabled={!board.canAdmin} onChange={(event) => setVisibility(event.target.value as Visibility)}>
          <option value="workspace">Everyone in the workspace</option>
          <option value="private">Only people on this board</option>
        </select>
      </label>
      <label className="field">
        <span className="field-label">Miro board link</span>
        <input value={miroUrl} disabled={!board.canAdmin} placeholder="https://miro.com/app/board/…" onChange={(event) => setMiroUrl(event.target.value)} />
      </label>
      <ThumbnailControls board={board} />
      <BackgroundControls board={board} onError={setError} />
      <BoardJiraMap boardId={board.id} />
      <BoardPeople boardId={board.id} canAdmin={board.canAdmin} members={members} />
      <Suspense fallback={null}>
        <MiroEmbedSection boardId={board.id} canAdmin={board.canAdmin} />
      </Suspense>
      {error && <p className="banner bad">{error}</p>}
      {board.canAdmin && !board.archivedAt && (
        <div className="row">
          <button type="button" className="primary" onClick={() => void save()}>Save</button>
          {board.canAdmin && !board.archivedAt && (
            <button
              type="button"
              className="danger-btn"
              onClick={() => void api(`api/boards/${board.id}/archive`, { method: 'POST' }).then(() => loadBoard(board.id)).then(onClose)}
            >
              Archive board
            </button>
          )}
        </div>
      )}
      {board.canAdmin && <DeleteBoard board={board} onClose={onClose} />}
      <div className="side-block">
        <strong>Copy this board</strong>
        <div className="row">
          <input aria-label="Copy title" value={copyTitle} onChange={(event) => setCopyTitle(event.target.value)} />
          <button
            type="button"
            className="ghost"
            onClick={() => {
              void api<BoardSummary>(`api/boards/${board.id}/copy`, {
                method: 'POST',
                body: JSON.stringify({ title: copyTitle, includeCards: true, keepMembers: true }),
              })
                .then(async (copy) => {
                  await loadBoards()
                  showToast({ text: `Copied to “${copy.title}”` })
                  onClose()
                  go(boardPath(copy.id))
                })
                .catch((err) => setError(messageOf(err)))
            }}
          >
            Copy
          </button>
        </div>
      </div>
    </Dialog>
  )
}

/** True for a linked external thumbnail (https://... or http://...), as opposed to a stored local file. */
function isExternalThumb(url: string | null | undefined): boolean {
  return !!url && /^https?:\/\//i.test(url)
}

/** Board thumbnail image that falls back to a short message if a linked image cannot be loaded. */
function ThumbPreviewImage({ url, alt, className }: { url: string; alt: string; className?: string }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [url])
  const external = isExternalThumb(url)
  if (failed) return <span className="board-thumb-empty">{external ? 'Image unavailable' : 'No photo'}</span>
  return (
    <img
      className={className}
      src={asset(url)}
      alt={alt}
      referrerPolicy={external ? 'no-referrer' : undefined}
      onError={() => setFailed(true)}
    />
  )
}

function ThumbnailControls({ board }: { board: BoardSummary }) {
  const loadBoard = useStore((s) => s.loadBoard)
  const loadBoards = useStore((s) => s.loadBoards)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const canChange = board.canAdmin && !board.archivedAt
  const linkedUrl = isExternalThumb(board.thumbnailUrl) ? (board.thumbnailUrl as string) : ''
  const [urlText, setUrlText] = useState(linkedUrl)
  const urlDirty = useRef(false)

  useEffect(() => {
    if (!urlDirty.current) setUrlText(linkedUrl)
  }, [linkedUrl])

  async function refresh() {
    await loadBoard(board.id)
    await loadBoards().catch(() => {})
  }

  async function upload(file: File | undefined, source: 'file' | 'paste' = 'file') {
    if (inputRef.current) inputRef.current.value = ''
    if (!file) return
    setError('')
    setStatus('')
    if (file.type && !/^image\/(png|jpeg|webp|gif)$/i.test(file.type)) {
      setError(source === 'paste' ? 'Paste a PNG, JPEG, WebP or GIF image.' : 'Choose a PNG, JPEG, WebP or GIF image.')
      return
    }
    if (file.size > 25 * 1024 * 1024) {
      setError('Board thumbnails must be 25 MB or smaller.')
      return
    }
    setBusy(true)
    setStatus(source === 'paste' ? 'Uploading pasted image…' : 'Uploading thumbnail…')
    try {
      const body = new FormData()
      body.append('file', file, file.name || 'pasted-image.png')
      await api(`api/boards/${board.id}/thumbnail`, { method: 'POST', body })
      await refresh()
      urlDirty.current = false
      setUrlText('')
      setStatus(source === 'paste' ? 'Pasted image saved. It now shows on the Home page.' : 'Thumbnail saved. It now shows on the Home page.')
    } catch (err) {
      setStatus('')
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  const uploadRef = useRef(upload)
  uploadRef.current = upload
  const busyRef = useRef(busy)
  busyRef.current = busy

  // While Board settings is open, pasting an image (Ctrl/Cmd+V) uploads it as the thumbnail.
  // Plain-text pastes (such as a URL typed into the Image URL box) are left alone.
  useEffect(() => {
    if (!canChange) return
    const onPaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items
      if (!items) return
      let image: File | null = null
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        if (item.kind === 'file' && /^image\//i.test(item.type)) {
          image = item.getAsFile()
          if (image) break
        }
      }
      if (!image) return
      event.preventDefault()
      if (busyRef.current) return
      void uploadRef.current(image, 'paste')
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [canChange])

  async function saveUrl(event?: { preventDefault: () => void }) {
    event?.preventDefault()
    const value = urlText.trim()
    setError('')
    setStatus('')
    if (!value) {
      setError('Enter an image URL starting with https://')
      return
    }
    if (!/^https?:\/\//i.test(value)) {
      setError('Image URLs must start with https:// or http://')
      return
    }
    setBusy(true)
    setStatus('Saving image URL…')
    try {
      await api(`api/boards/${board.id}/thumbnail`, { method: 'POST', body: JSON.stringify({ url: value }) })
      urlDirty.current = false
      await refresh()
      setStatus('Image URL saved. It now shows on the Home page.')
    } catch (err) {
      setStatus('')
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  async function remove() {
    setError('')
    setStatus('')
    setBusy(true)
    try {
      await api(`api/boards/${board.id}/thumbnail`, { method: 'DELETE' })
      urlDirty.current = false
      setUrlText('')
      await refresh()
      setStatus('Thumbnail removed.')
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="side-block board-thumb-settings">
      <strong>Board thumbnail</strong>
      <p className="muted">The photo shown on this board’s tile on the Home page. PNG, JPEG, WebP or GIF, up to 25 MB.</p>
      {canChange && <p className="muted board-thumb-hint">Upload a file, paste an image (Ctrl/Cmd+V), or enter an image URL.</p>}
      <div className="board-thumb-row">
        <div
          className="board-thumb-preview"
          style={{ ['--board' as string]: boardHex(board.color) }}
          aria-label={board.thumbnailUrl ? 'Current board thumbnail' : 'No board thumbnail set'}
        >
          {board.thumbnailUrl ? (
            <ThumbPreviewImage url={board.thumbnailUrl} alt={`Thumbnail for ${board.title}`} />
          ) : (
            <span className="board-thumb-empty">No photo</span>
          )}
        </div>
        <div className="board-thumb-actions">
          <input
            ref={inputRef}
            id="board-thumbnail-input"
            className="sr-only"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            aria-label="Upload board thumbnail"
            disabled={!canChange || busy}
            onChange={(event) => void upload(event.target.files?.[0])}
          />
          <button type="button" className="primary" disabled={!canChange || busy} onClick={() => inputRef.current?.click()}>
            {busy && status.startsWith('Uploading') ? 'Uploading…' : board.thumbnailUrl ? 'Replace thumbnail' : 'Upload thumbnail'}
          </button>
          {board.thumbnailUrl && (
            <button type="button" className="text-btn" disabled={!canChange || busy} onClick={() => void remove()}>
              Remove thumbnail
            </button>
          )}
        </div>
      </div>
      {canChange && (
        <form className="board-thumb-url" onSubmit={(event) => void saveUrl(event)}>
          <label className="field-label" htmlFor="board-thumbnail-url">
            Image URL
          </label>
          <div className="board-thumb-url-row">
            <input
              id="board-thumbnail-url"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://…"
              maxLength={2048}
              value={urlText}
              disabled={busy}
              onChange={(event) => {
                urlDirty.current = true
                setUrlText(event.target.value)
              }}
            />
            <button type="submit" disabled={busy || !urlText.trim() || urlText.trim() === linkedUrl}>
              {busy && status.startsWith('Saving image URL') ? 'Saving…' : 'Use URL'}
            </button>
          </div>
        </form>
      )}
      {!board.canAdmin && <p className="muted">Only board admins can change the thumbnail.</p>}
      {board.canAdmin && board.archivedAt && <p className="muted">Restore the board before changing its thumbnail.</p>}
      {status && <p className="banner ok" role="status">{status}</p>}
      {error && <p className="banner bad" role="alert">{error}</p>}
    </div>
  )
}

function BackgroundControls({ board, onError }: { board: BoardSummary; onError: (text: string) => void }) {
  const loadBoard = useStore((s) => s.loadBoard)
  const [custom, setCustom] = useState(board.background.color || '#f6f5f2')
  const [busy, setBusy] = useState(false)
  async function run(work: () => Promise<unknown>) {
    setBusy(true)
    try {
      await work()
      await loadBoard(board.id)
    } catch (err) {
      onError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }
  const theme = boardTheme(board.theme)
  const customThemes = useStore((s) => (s.snapshot?.board.id === board.id ? s.snapshot.customThemes : undefined)) ?? EMPTY_CUSTOM_THEMES
  const [designer, setDesigner] = useState<{ editing: CustomTheme | null } | null>(null)
  const canDesign = board.canAdmin && !board.archivedAt
  async function deleteTheme(target: CustomTheme) {
    if (!window.confirm('Delete the custom theme "' + target.name + '"? Boards using it go back to ' + BOARD_THEMES.default.name + '.')) return
    await run(async () => {
      await api('api/themes/custom/' + encodeURIComponent(target.id), { method: 'DELETE' })
      await loadBoard(board.id)
    })
  }
  const currentBg = board.background.color?.toLowerCase() ?? null
  return (
    <div className="side-block">
      <strong>Board theme</strong>
      <p className="muted">
        Pick a theme to restyle the whole board: background, lists, cards, the card window, calendar views, and the top bar.
        {BOARD_THEMES.default.name} is the original look.
      </p>
      <ThemePicker
        value={theme}
        disabled={!board.canAdmin || busy}
        customThemes={customThemes}
        onPick={(key) => void run(() => api(`api/boards/${board.id}`, { method: 'PATCH', body: JSON.stringify({ theme: key }) }))}
        onDesign={canDesign ? () => setDesigner({ editing: null }) : undefined}
        onEdit={canDesign ? (target) => setDesigner({ editing: target }) : undefined}
        onDelete={canDesign ? (target) => void deleteTheme(target) : undefined}
        thumbnailTokens={board.thumbnailThemeTokens ?? null}
        thumbnailIsLinked={isExternalThumb(board.thumbnailUrl)}
        backgroundTokens={board.backgroundThemeTokens ?? null}
        hasBackgroundImage={!!board.background.imageUrl}
        showAutoTheme
      />
      {designer && (
        <Suspense fallback={null}>
          <ThemeDesigner
            editing={designer.editing}
            startFrom={theme}
            thumbnailTokens={board.thumbnailThemeTokens ?? null}
            backgroundTokens={board.backgroundThemeTokens ?? null}
            canApply={canDesign}
            onClose={() => setDesigner(null)}
            onSaved={async (saved, apply) => {
              if (apply) {
                await api(`api/boards/${board.id}`, { method: 'PATCH', body: JSON.stringify({ theme: saved.key }) })
              }
              await loadBoard(board.id)
            }}
          />
        </Suspense>
      )}
      {!board.canAdmin && <p className="muted">Only board admins can change the theme.</p>}
      {getBranding().backgroundSwatches.length > 0 && (
        <>
          <strong>{getBranding().backgroundSwatchesLabel}</strong>
          <div className="brand-swatch-swatches" role="list" aria-label={getBranding().backgroundSwatchesLabel}>
            {getBranding().backgroundSwatches.map((c) => {
              const on = currentBg === c.hex && !board.background.imageUrl
              return (
                <button
                  key={c.hex + c.name}
                  type="button"
                  role="listitem"
                  className={on ? 'brand-swatch-swatch on' : 'brand-swatch-swatch'}
                  disabled={!board.canAdmin || busy}
                  aria-pressed={on}
                  aria-label={c.code ? `${c.name}, ${c.code}` : c.name}
                  onClick={() =>
                    void run(() => api(`api/boards/${board.id}`, { method: 'PATCH', body: JSON.stringify({ backgroundColor: c.hex }) }))
                  }
                >
                  <span className="brand-swatch-chip" style={{ background: c.hex }} aria-hidden="true" />
                  <span className="brand-swatch-name">{c.name}</span>
                  {c.code && <span className="brand-swatch-code">{c.code}</span>}
                </button>
              )
            })}
          </div>
        </>
      )}
      <strong>Background</strong>
      <p className="muted">A solid color or an image. Lists stay on a light panel so the text stays readable.</p>
      <div className="colors" role="list" aria-label="Background colors">
        {SURFACE_SWATCHES.map((hex) => (
          <button
            key={hex}
            type="button"
            className={board.background.color === hex ? 'swatch on' : 'swatch'}
            style={{ background: hex }}
            aria-label={hex}
            disabled={!board.canAdmin || busy}
            onClick={() => void run(() => api(`api/boards/${board.id}`, { method: 'PATCH', body: JSON.stringify({ backgroundColor: hex }) }))}
          />
        ))}
      </div>
      <div className="row">
        <input aria-label="Custom background color" type="color" value={custom} disabled={!board.canAdmin} onChange={(event) => setCustom(event.target.value)} />
        <button
          type="button"
          className="ghost"
          disabled={!board.canAdmin || busy}
          onClick={() => void run(() => api(`api/boards/${board.id}`, { method: 'PATCH', body: JSON.stringify({ backgroundColor: custom }) }))}
        >
          Use custom color
        </button>
      </div>
      <div className="row">
        <label className="ghost" style={{ display: 'inline-block' }}>
          Upload image
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            hidden
            disabled={!board.canAdmin || busy}
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (!file) return
              const body = new FormData()
              body.append('file', file)
              body.append('fit', board.background.fit)
              void run(() => api(`api/boards/${board.id}/background`, { method: 'POST', body }))
            }}
          />
        </label>
        <select
          aria-label="Background fit"
          value={board.background.fit}
          disabled={!board.canAdmin || busy}
          onChange={(event) => void run(() => api(`api/boards/${board.id}`, { method: 'PATCH', body: JSON.stringify({ backgroundFit: event.target.value }) }))}
        >
          <option value="cover">Cover</option>
          <option value="contain">Fit</option>
        </select>
        <button
          type="button"
          className="text-btn"
          disabled={!board.canAdmin || busy || (!board.background.color && !board.background.imageUrl)}
          onClick={() => void run(() => api(`api/boards/${board.id}/background`, { method: 'DELETE' }))}
        >
          Remove background
        </button>
      </div>
    </div>
  )
}

function BoardJiraMap({ boardId }: { boardId: string }) {
  const snapshot = useStore((s) => (s.snapshot?.board.id === boardId ? s.snapshot : null))
  const enabled = useStore((s) => s.session?.jira)
  const loadBoard = useStore((s) => s.loadBoard)
  const jira = snapshot?.jira
  const [projectKey, setProjectKey] = useState(jira?.projectKey ?? '')
  const [sync, setSync] = useState(jira?.syncEnabled ?? false)
  const [map, setMap] = useState<Record<string, string>>(jira?.statusMap ?? {})
  const [error, setError] = useState('')
  if (!enabled || !jira || !snapshot) return null
  return (
    <div className="side-block">
      <strong>Jira sync</strong>
      <label className="field">
        <span className="field-label">Project key</span>
        <input aria-label="Board Jira project" value={projectKey} onChange={(event) => setProjectKey(event.target.value.toUpperCase())} />
      </label>
      <label className="check">
        <input type="checkbox" checked={sync} onChange={(event) => setSync(event.target.checked)} />
        Move cards when the issue status changes, and the other way around
      </label>
      {snapshot.lists.filter((list) => !list.archivedAt).map((list) => (
        <label key={list.id} className="field">
          <span className="field-label">{list.title} status</span>
          <input
            aria-label={`${list.title} Jira status`}
            value={map[list.id] ?? ''}
            placeholder="To Do"
            onChange={(event) => setMap({ ...map, [list.id]: event.target.value })}
          />
        </label>
      ))}
      {error && <p className="banner bad">{error}</p>}
      <button
        type="button"
        className="ghost"
        onClick={() => {
          const statusMap: Record<string, string> = {}
          for (const [id, name] of Object.entries(map)) if (name.trim()) statusMap[id] = name.trim()
          void api(`api/boards/${boardId}/jira`, {
            method: 'PATCH',
            body: JSON.stringify({ projectKey: projectKey.trim() || null, syncEnabled: sync, statusMap }),
          })
            .then(() => loadBoard(boardId))
            .catch((err) => setError(messageOf(err)))
        }}
      >
        Save Jira mapping
      </button>
    </div>
  )
}

function BoardPeople({ boardId, canAdmin, members }: { boardId: string; canAdmin: boolean; members: import('../shared/types').Member[] }) {
  const snapshot = useStore((s) => s.snapshot)
  const isWorkspaceAdmin = useStore((s) => s.session?.me?.role === 'admin')
  const meId = useStore((s) => s.session?.me?.id ?? '')
  const loadBoard = useStore((s) => s.loadBoard)
  const loadSession = useStore((s) => s.loadSession)
  const showToast = useStore((s) => s.showToast)
  const [addRole, setAddRole] = useState<'member' | 'admin' | 'viewer' | 'observer'>('member')
  const [addingAgent, setAddingAgent] = useState(false)
  const [agentName, setAgentName] = useState('')
  const [agentProvider, setAgentProvider] = useState('')
  const [agentRole, setAgentRole] = useState<'member' | 'viewer'>('member')
  const [agentBusy, setAgentBusy] = useState(false)
  const [agentErr, setAgentErr] = useState('')
  const [createdAgentToken, setCreatedAgentToken] = useState<{
    agentName: string
    token: string
    provider?: string | null
    addedBoards: Array<{ id: string; title: string }>
  } | null>(null)
  if (!snapshot || snapshot.board.id !== boardId) return null
  const onBoard = new Set(snapshot.members.map((member) => member.memberId))

  async function createBoardAgent() {
    if (!agentName.trim()) return
    setAgentBusy(true)
    setAgentErr('')
    try {
      const res = await api<{
        agent: { member: { id: string; displayName: string; agentMeta?: { provider?: string } | null } }
        token?: string
        addedBoards?: Array<{ id: string; title: string }>
      }>('api/admin/agents', {
        method: 'POST',
        body: JSON.stringify({
          name: agentName.trim(),
          role: agentRole,
          agentMeta: {
            ...(agentProvider.trim() ? { provider: agentProvider.trim() } : {}),
            ...(meId ? { ownerMemberId: meId } : {}),
            approvalPolicy: { mode: 'inherit' },
          },
          mintToken: true,
          tokenScopes: agentRole === 'viewer' ? ['read'] : ['read', 'write'],
          boardIds: [boardId],
          scopeTokenToBoards: true,
        }),
      })
      const addedBoards = res.addedBoards ?? [{ id: boardId, title: snapshot!.board.title }]
      if (res.token) {
        setCreatedAgentToken({
          agentName: res.agent.member.displayName,
          token: res.token,
          provider: res.agent.member.agentMeta?.provider ?? agentProvider.trim(),
          addedBoards,
        })
      }
      setAgentName('')
      setAgentProvider('')
      setAddingAgent(false)
      await Promise.all([loadSession(), loadBoard(boardId)])
      showToast({
        text: `🎉 ${res.agent.member.displayName} joined the team — they're already part of “${snapshot!.board.title}”!`,
      })
      triggerMascotCelebration('joined', `${res.agent.member.displayName} joined.`)
    } catch (err) {
      setAgentErr(messageOf(err))
    } finally {
      setAgentBusy(false)
    }
  }

  return (
    <div className="stack">
      <strong>People &amp; AI teammates on this board</strong>
      {snapshot.members.map((entry) => {
        const person = memberById(members, entry.memberId)
        if (!person) return null
        return (
          <div key={entry.memberId} className="split">
            <span className="row">
              <Avatar person={person} size={24} /> {person.displayName}
              {person.memberType === 'agent' && <span className="role-badge">AI</span>}
              {entry.role === 'admin' && <span className="role-badge">Board admin</span>}
            </span>
            {canAdmin ? (
              <span className="row">
                <select
                  aria-label={`Role for ${person.displayName}`}
                  value={entry.role}
                  onChange={(event) => {
                    void api(`api/boards/${boardId}/members/${entry.memberId}`, { method: 'PATCH', body: JSON.stringify({ role: event.target.value }) })
                      .then(() => loadBoard(boardId))
                      .catch((err) => showToast({ text: messageOf(err) }))
                  }}
                >
                  <option value="member">Member</option>
                  <option value="viewer">Viewer (read-only)</option>
                  <option value="observer">Observer</option>
                  <option value="admin">Admin</option>
                </select>
                <button
                  type="button"
                  className="text-btn"
                  onClick={() => void api(`api/boards/${boardId}/members/${entry.memberId}`, { method: 'DELETE' }).then(() => loadBoard(boardId)).catch((err) => showToast({ text: messageOf(err) }))}
                >
                  Remove
                </button>
              </span>
            ) : (
              <span className="muted">{entry.role === 'admin' ? 'Admin' : entry.role === 'viewer' ? 'Viewer' : entry.role === 'observer' ? 'Observer' : 'Member'}</span>
            )}
          </div>
        )
      })}
      {canAdmin && (
        <div className="row">
        <select aria-label="Add as" value={addRole} onChange={(event) => setAddRole(event.target.value as 'member' | 'admin' | 'viewer' | 'observer')}>
          <option value="member">Add as member</option>
          <option value="viewer">Add as viewer</option>
          <option value="observer">Add as observer</option>
          <option value="admin">Add as admin</option>
        </select>
        <select
          aria-label="Add a person"
          value=""
          onChange={(event) => {
            const memberId = event.target.value
            if (!memberId) return
            const chosen = memberById(members, memberId)
            void api(`api/boards/${boardId}/members`, { method: 'POST', body: JSON.stringify({ memberId, role: addRole }) })
              .then(() => loadBoard(boardId))
              .then(() => {
                if (chosen) {
                  showToast({ text: `🎉 Added ${chosen.displayName} to “${snapshot.board.title}”!` })
                }
              })
              .catch((err) => showToast({ text: messageOf(err) }))
          }}
        >
          <option value="">Add someone…</option>
          {members.filter((member) => !member.deactivated && !onBoard.has(member.id)).map((member) => (
            <option key={member.id} value={member.id}>
              {member.displayName}{member.memberType === 'agent' ? ' (AI)' : ''}
            </option>
          ))}
        </select>
        {isWorkspaceAdmin && (
          <button type="button" className="ghost" onClick={() => setAddingAgent((v) => !v)}>
            {addingAgent ? 'Cancel' : '+ New AI Teammate'}
          </button>
        )}
        </div>
      )}
      {isWorkspaceAdmin && addingAgent && (
        <div className="board-create-agent stack">
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>
            Creates an AI teammate and automatically adds them to <strong>{snapshot.board.title}</strong> with an Access Key locked to this board.
          </p>
          <div className="row" style={{ gap: 8 }}>
            <input
              aria-label="AI teammate name"
              placeholder="Name (e.g. Graphic Designer)"
              value={agentName}
              onChange={(e) => setAgentName(e.target.value)}
              style={{ flex: 1, minWidth: 160 }}
            />
            <input
              aria-label="AI app or provider"
              placeholder="AI app (ChatGPT, Grok, Claude…)"
              value={agentProvider}
              onChange={(e) => setAgentProvider(e.target.value)}
              style={{ flex: 1, minWidth: 160 }}
            />
            <select aria-label="AI teammate role" value={agentRole} onChange={(e) => setAgentRole(e.target.value as 'member' | 'viewer')}>
              <option value="member">Member (read + edit)</option>
              <option value="viewer">Viewer (read-only)</option>
            </select>
          </div>
          {agentErr && <p className="banner bad" style={{ margin: 0 }}>{agentErr}</p>}
          <div className="row">
            <button type="button" className="primary" disabled={agentBusy || !agentName.trim()} onClick={() => void createBoardAgent()}>
              {agentBusy ? 'Adding teammate…' : `Create & Add to “${snapshot.board.title}”`}
            </button>
          </div>
        </div>
      )}
      {createdAgentToken && (
        <Suspense fallback={null}>
          <AgentConnectGuide
            agentName={createdAgentToken.agentName}
            token={createdAgentToken.token}
            provider={createdAgentToken.provider}
            addedBoards={createdAgentToken.addedBoards}
            onDismiss={() => setCreatedAgentToken(null)}
          />
        </Suspense>
      )}
    </div>
  )
}

function DeleteBoard({ board, onClose }: { board: BoardSummary; onClose: () => void }) {
  const loadBoards = useStore((s) => s.loadBoards)
  const showToast = useStore((s) => s.showToast)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function remove() {
    setBusy(true)
    setError('')
    try {
      if (!board.archivedAt) await api('api/boards/' + board.id + '/archive', { method: 'POST' })
      await api('api/boards/' + board.id, { method: 'DELETE' })
      await loadBoards()
      showToast({ text: 'Deleted “' + board.title + '”' })
      onClose()
      go('')
    } catch (err) {
      setError(messageOf(err))
      setBusy(false)
    }
  }
  return (
    <div className="danger-zone">
      <strong>Delete this board</strong>
      {!confirming ? (
        <div className="row">
          <p className="muted" style={{ margin: 0 }}>Board admins can delete the board for good, with every list and card on it.</p>
          <button type="button" className="danger-btn" onClick={() => setConfirming(true)}>Delete board…</button>
        </div>
      ) : (
        <div className="stack">
          <p className="banner bad">This permanently deletes “{board.title}” and everything on it. It cannot be undone.</p>
          <div className="row">
            <button type="button" className="danger-btn" disabled={busy} onClick={() => void remove()}>Yes, delete it forever</button>
            <button type="button" className="ghost" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
          </div>
        </div>
      )}
      {error && <p className="banner bad">{error}</p>}
    </div>
  )
}

function ArchiveView({ boardId, canEdit, canAdmin }: { boardId: string; canEdit: boolean; canAdmin: boolean }) {
  const loadBoard = useStore((s) => s.loadBoard)
  const [data, setData] = useState<{ cards: { card: CardSummary; listTitle: string }[]; lists: { list: List; cardCount: number }[] } | null>(null)
  const [error, setError] = useState('')
  const [confirmId, setConfirmId] = useState<string | null>(null)
  async function reload() {
    try {
      setData(await api('api/boards/' + boardId + '/archive-items'))
    } catch (err) {
      setError(messageOf(err))
    }
  }
  useEffect(() => {
    void reload()
  }, [boardId])
  function destroy(path: string) {
    void api(path, { method: 'DELETE' })
      .then(() => {
        setConfirmId(null)
        return loadBoard(boardId)
      })
      .then(reload)
      .catch((err) => setError(messageOf(err)))
  }
  function deleteControls(id: string, path: string) {
    if (!canAdmin) return null
    if (confirmId !== id) {
      return (
        <button type="button" className="text-btn" onClick={() => setConfirmId(id)}>
          Delete…
        </button>
      )
    }
    return (
      <span className="row">
        <span className="muted">Delete forever?</span>
        <button type="button" className="danger-btn" onClick={() => destroy(path)}>Yes, delete</button>
        <button type="button" className="text-btn" onClick={() => setConfirmId(null)}>Cancel</button>
      </span>
    )
  }
  return (
    <div className="archive-page">
      <div className="split">
        <h2>Archive</h2>
        <button type="button" className="ghost" onClick={() => go(boardPath(boardId))}>Back to the board</button>
      </div>
      {error && <p className="banner bad">{error}</p>}
      <h3>Cards</h3>
      {data && data.cards.length === 0 && <p className="muted">No archived cards.</p>}
      {data?.cards.map(({ card, listTitle }) => (
        <div key={card.id} className="archive-row">
          <div className="split">
            <button type="button" className="text-btn" onClick={() => go(boardPath(boardId, '/c/' + card.id))}>{card.title}</button>
            <span className="muted">{listTitle}</span>
          </div>
          {canEdit && (
            <button type="button" className="ghost" onClick={() => void api('api/cards/' + card.id + '/restore', { method: 'POST' }).then(() => loadBoard(boardId)).then(reload)}>
              Restore
            </button>
          )}
          {deleteControls(card.id, 'api/cards/' + card.id)}
        </div>
      ))}
      <h3>Lists</h3>
      {data && data.lists.length === 0 && <p className="muted">No archived lists.</p>}
      {data?.lists.map(({ list, cardCount }) => (
        <div key={list.id} className="archive-row split">
          <span>{list.title} <span className="muted">{cardCount} open cards inside</span></span>
          <span className="row">
            {canEdit && (
              <button type="button" className="ghost" onClick={() => void api('api/lists/' + list.id + '/restore', { method: 'POST' }).then(() => loadBoard(boardId)).then(reload)}>
                Restore
              </button>
            )}
            {deleteControls(list.id, 'api/lists/' + list.id)}
          </span>
        </div>
      ))}
    </div>
  )
}

function ActivityView({ boardId }: { boardId: string }) {
  const members = useStore((s) => s.session?.members) ?? EMPTY_MEMBERS
  const [entries, setEntries] = useState<ActivityEntry[]>([])
  const [done, setDone] = useState(false)
  async function more(before?: number) {
    const data = await api<{ entries: ActivityEntry[] }>(`api/boards/${boardId}/activity${before ? `?before=${before}` : ''}`)
    setEntries((prev) => (before ? [...prev, ...data.entries] : data.entries))
    if (data.entries.length < 80) setDone(true)
  }
  useEffect(() => {
    void more()
  }, [boardId])
  return (
    <div className="activity-page">
      <div className="split">
        <h2>Activity</h2>
        <button type="button" className="ghost" onClick={() => go(boardPath(boardId))}>Back to the board</button>
      </div>
      <Suspense fallback={<div className="muted" style={{ padding: 16 }}>Loading activity…</div>}>
        <ActivityFeed
          entries={entries}
          members={members}
          nameOf={memberName}
          emptyText="Nothing has happened on this board yet."
        />
      </Suspense>
      {!done && entries.length > 0 && (
        <button type="button" className="ghost" onClick={() => void more(entries[entries.length - 1].id)}>
          Older
        </button>
      )}
    </div>
  )
}
