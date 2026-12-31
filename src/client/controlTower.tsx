import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import type {
  AgentFleetStatus,
  AgentProposal,
  AuditLogEntry,
  BoardSectorSummary,
  BoardSummary,
  CardDetail,
  CommsFrequency,
  CommsTransmission,
  CommsVoiceMode,
  ControlTowerException,
  ControlTowerSnapshot,
  ControlTowerWorkStrip,
  Member,
  } from '../shared/types'
import { api, href } from './api'
import { useControlTowerHeader } from './controlTowerHeader'
import { DiffPreview } from './approvalsDrawer'
import {
  formatAuditSummary,
  formatFieldLabel,
  formatFullTimestamp,
  formatOverdue,
  formatRelativeTime,
  formatSummaryText,
  formatSummaryTitle,
  parseDisplayDate,
} from './controlTowerFormat'
import { WaypointLogotype } from './logotype'
import { ganttLabelLayout } from './ganttLabels'
import { ControlTowerList } from './controlTowerScroll'
import { ControlTowerAxisTicks } from './controlTowerAxis'
import { formatShortDayTick } from './controlTowerLayout'
import { JoyfulBoardWalker } from './joyfulLine'
import { boardPath, go } from './route'
import { memberName, useStore, type ActiveReadbackGate, type QueuedReadback } from './store'
import { Avatar, Dialog, memberById, messageOf } from './ui'
import { getVoiceTransport } from './voiceTransport'

type AirspaceZoom = 'minute' | 'hour' | 'day'
type MobileTab = 'tower' | 'sectors' | 'tape'
type CtMode = 'light' | 'dark'

const CT_MODE_STORAGE_KEY = 'woodstack-ct-mode'

const ZOOM_SPAN_MS: Record<AirspaceZoom, number> = {
  minute: 60 * 60 * 1000, // 60 minutes (5m/15m ticks)
  hour: 12 * 60 * 60 * 1000, // 12 hours (1h ticks)
  day: 7 * 24 * 60 * 60 * 1000, // 7 days (1d ticks)
}

function readStoredMode(): CtMode {
  if (typeof window === 'undefined') return 'light'
  try {
    const saved = window.localStorage.getItem(CT_MODE_STORAGE_KEY)
    return saved === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

const TABLET_QUERY = '(max-width: 1023px)'

function subscribeTablet(cb: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const mq = window.matchMedia(TABLET_QUERY)
  mq.addEventListener('change', cb)
  return () => mq.removeEventListener('change', cb)
}

function getTabletSnapshot(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(TABLET_QUERY).matches
}

function RelativeTime({ value, className }: { value: string; className?: string }) {
  const valid = parseDisplayDate(value)
  return (
    <time className={className} dateTime={valid ? value : undefined} title={formatFullTimestamp(value)}>
      {formatRelativeTime(value)}
    </time>
  )
}

function OverdueTime({ value }: { value: string }) {
  const d = parseDisplayDate(value)
  return (
    <time dateTime={d ? d.toISOString() : undefined} title={formatFullTimestamp(value)}>
      {formatOverdue(value)}
    </time>
  )
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  return false
}

function formatClock(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function formatShortTime(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10)
  const mon = d.toLocaleString(undefined, { month: 'short' })
  const day = d.getDate()
  return `${mon} ${day}`
}

function formatTickLabel(ms: number, zoom: AirspaceZoom): string {
  const d = new Date(ms)
  if (zoom === 'minute') {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }
  if (zoom === 'hour') {
    return `${String(d.getHours()).padStart(2, '0')}:00`
  }
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
}

function frequencyMatchesStrip(freq: CommsFrequency, strip: ControlTowerWorkStrip): boolean {
  if (freq.kind === 'directed') {
    return strip.actorMemberId === freq.agentMemberId || (!!freq.cardId && strip.cardId === freq.cardId)
  }
  if (freq.kind === 'sector') {
    return strip.boardId === freq.boardId
  }
  return false
}

export interface ControlTowerProps {
  onNewBoard: () => void
  templates: BoardSummary[]
  archived: BoardSummary[]
  renderTile: (board: BoardSummary) => ReactNode
}

export function ControlTower({ onNewBoard, templates, archived, renderTile }: ControlTowerProps) {
  const session = useStore((s) => s.session)
  const boards = useStore((s) => s.boards)
  const controlTower = useStore((s) => s.controlTower)
  const controlTowerLoading = useStore((s) => s.controlTowerLoading)
  const loadBoards = useStore((s) => s.loadBoards)
  const loadControlTower = useStore((s) => s.loadControlTower)
  const showToast = useStore((s) => s.showToast)

  const commsFrequency = useStore((s) => s.commsFrequency)
  const commsVoiceMode = useStore((s) => s.commsVoiceMode)
  const commsTranscript = useStore((s) => s.commsTranscript)
  const commsReadbackQueue = useStore((s) => s.commsReadbackQueue)
  const commsActiveReadbackGate = useStore((s) => s.commsActiveReadbackGate)
  const commsLastSpokenText = useStore((s) => s.commsLastSpokenText)
  const setCommsFrequency = useStore((s) => s.setCommsFrequency)
  const setCommsVoiceMode = useStore((s) => s.setCommsVoiceMode)
  const dismissReadbackGate = useStore((s) => s.dismissReadbackGate)
  const popQueuedReadback = useStore((s) => s.popQueuedReadback)
  const setCommsLastSpokenText = useStore((s) => s.setCommsLastSpokenText)
  const applyCommsEvent = useStore((s) => s.applyCommsEvent)
  const applyAgentStatus = useStore((s) => s.applyAgentStatus)

  const [ctMode, setCtMode] = useState<CtMode>(readStoredMode)
  const isTablet = useSyncExternalStore(subscribeTablet, getTabletSnapshot, () => false)
  const rootRef = useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = useState<AirspaceZoom>('hour')
  const [mobileTab, setMobileTab] = useState<MobileTab>('tower')
  const [nowDate, setNowDate] = useState<Date>(() => new Date())
  const [selectedStripIndex, setSelectedStripIndex] = useState(0)
  const [selectedGateIndex, setSelectedGateIndex] = useState(0)
  const [focusArea, setFocusArea] = useState<'airspace' | 'gates'>('airspace')
  const [quickPeekCardId, setQuickPeekCardId] = useState<string | null>(null)
  const [templatesOpen, setTemplatesOpen] = useState(false)
  const [busyGateId, setBusyGateId] = useState<string | null>(null)
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null)
  const [cmdQuery, setCmdQuery] = useState('')
  const [cmdOpen, setCmdOpen] = useState(false)

  // Live Comms state
  const [commsExpanded, setCommsExpanded] = useState(false)
  const [commsText, setCommsText] = useState('')
  const [commsSending, setCommsSending] = useState(false)
  const [pttActive, setPttActive] = useState(false)
  const [pttPartial, setPttPartial] = useState('')
  const [micLevel, setMicLevel] = useState(0)
  const [micUnavailable, setMicUnavailable] = useState(() => !getVoiceTransport().sttSupported)
  const [openMic, setOpenMic] = useState(false)

  const cmdInputRef = useRef<HTMLInputElement>(null)
  const commsInputRef = useRef<HTMLInputElement>(null)
  const decisionQueueRef = useRef<HTMLElement>(null)
  const spaceHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const spaceHeldAsPttRef = useRef(false)
  const gChordRef = useRef<number>(0)
  const pttPartialRef = useRef('')

  const members = session?.members ?? []
  const me = session?.me ?? null
  const isAdmin = me?.role === 'admin'

  useEffect(() => {
    void loadBoards().catch(() => {})
    void loadControlTower().catch(() => {})
  }, [loadBoards, loadControlTower])

  // Live 1s clock (reduced motion updates every 60s)
  useEffect(() => {
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const interval = setInterval(() => setNowDate(new Date()), reduced ? 60_000 : 1000)
    return () => clearInterval(interval)
  }, [])

  // Reserve the actual dock height so the last panel and focused controls stay above it.
  useLayoutEffect(() => {
    const root = rootRef.current
    const dock = root?.querySelector<HTMLElement>('.ct-comms-dock')
    if (!root || !dock) return
    const scrollers: HTMLElement[] = [document.documentElement]
    for (let el = root.parentElement; el; el = el.parentElement) {
      const overflow = getComputedStyle(el).overflowY
      if (overflow === 'auto' || overflow === 'scroll') scrollers.push(el)
    }
    const previous = scrollers.map((el) => ({ el, value: el.style.getPropertyValue('scroll-padding-bottom') }))
    const update = () => {
      const h = Math.ceil(dock.getBoundingClientRect().height)
      const bottom = parseFloat(getComputedStyle(dock).bottom) || 0
      root.style.setProperty('--ct-dock-h', h + 'px')
      root.style.setProperty('--ct-dock-bottom', bottom + 'px')
      for (const el of scrollers) el.style.setProperty('scroll-padding-bottom', h + bottom + 20 + 'px')
    }
    update()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null
    ro?.observe(dock)
    window.addEventListener('resize', update)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', update)
      root.style.removeProperty('--ct-dock-h')
      root.style.removeProperty('--ct-dock-bottom')
      for (const { el, value } of previous) {
        if (value) el.style.setProperty('scroll-padding-bottom', value)
        else el.style.removeProperty('scroll-padding-bottom')
      }
    }
  }, [])

  // Persist Daylight / Night-Ops Carbon toggle
  const toggleCtMode = useCallback(() => {
    setCtMode((prev) => {
      const next: CtMode = prev === 'light' ? 'dark' : 'light'
      try {
        window.localStorage.setItem(CT_MODE_STORAGE_KEY, next)
      } catch {
        // ignore
      }
      return next
    })
  }, [])

  const snapshot: ControlTowerSnapshot | null = controlTower
  const activeWork = snapshot?.activeWork ?? []
  const pendingGates = snapshot?.pendingGates ?? []
  const exceptions = snapshot?.exceptions ?? []
  const sectors = snapshot?.sectors ?? []
  const agentFleet = snapshot?.agentFleet ?? []
  const auditTape = snapshot?.auditTape ?? []

  // Auto-link matching pending proposal to inline readback gate if user is tuned to that agent/card
  const effectiveReadbackGate: ActiveReadbackGate | null = useMemo(() => {
    if (commsActiveReadbackGate) return commsActiveReadbackGate
    if (commsFrequency.kind === 'directed') {
      const matching = pendingGates.find(
        (g) =>
          g.agentMemberId === commsFrequency.agentMemberId &&
          (!commsFrequency.cardId || g.cardId === commsFrequency.cardId),
      )
      if (matching) {
        return {
          transmissionId: matching.id,
          agentMemberId: matching.agentMemberId,
          agentName: matching.agentName,
          text: matching.summary,
          intent: matching.actionType === 'agent_write' ? 'routine' : matching.actionType,
          proposal: matching,
        }
      }
    }
    return null
  }, [commsActiveReadbackGate, commsFrequency, pendingGates])

  // Speak incoming readbacks respecting restrained audio mode (Alert-only default)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onComms = (ev: Event) => {
      const detail = (ev as CustomEvent).detail
      if (!detail || detail.type !== 'comms.readback') return
      const text = String(detail.text ?? '').trim()
      if (!text) return
      setCommsExpanded(true)
      const isAlert = Boolean(detail.proposalId) || detail.intent !== 'routine'
      const shouldSpeak =
        commsVoiceMode === 'full' || (commsVoiceMode === 'alert_only' && isAlert)
      setCommsLastSpokenText(text)
      if (shouldSpeak && !pttActive) {
        const transport = getVoiceTransport()
        transport.speak(text, {
          onEnd: () => {
            const next = popQueuedReadback()
            if (next && commsVoiceMode === 'full') {
              transport.speak(next.text)
            }
          },
        })
      }
    }
    window.addEventListener('waypoint-comms', onComms)
    return () => window.removeEventListener('waypoint-comms', onComms)
  }, [commsVoiceMode, pttActive, popQueuedReadback, setCommsLastSpokenText])

  // Send a transmission (from voice STT final or typed T fallback)
  const submitTransmission = useCallback(
    async (rawText: string, mode: 'ptt' | 'open_mic' | 'text' | 'voice') => {
      const text = rawText.trim()
      if (!text || commsSending) return
      setCommsSending(true)
      setCommsExpanded(true)
      try {
        const payload: Record<string, unknown> = {
          frequency: commsFrequency,
          text,
          mode,
          confirmAllCall: commsFrequency.kind === 'all',
        }
        if (commsFrequency.kind === 'directed') {
          payload.targetAgentId = commsFrequency.agentMemberId
          if (commsFrequency.cardId) payload.cardId = commsFrequency.cardId
        } else if (commsFrequency.kind === 'sector') {
          payload.boardId = commsFrequency.boardId
        }
        const res = await api<{
          transmission: CommsTransmission
          linkedProposal?: AgentProposal | null
        }>('api/comms/transmissions', {
          method: 'POST',
          body: JSON.stringify(payload),
        })
        applyCommsEvent({ type: 'comms.tx', transmission: res.transmission })
        setCommsText('')
        void loadControlTower().catch(() => {})
      } catch (err) {
        showToast({ text: messageOf(err) })
      } finally {
        setCommsSending(false)
      }
    },
    [commsFrequency, commsSending, applyCommsEvent, loadControlTower, showToast],
  )

  // Start Push-to-Talk with instant <100ms human barge-in and graceful text fallback
  const startPtt = useCallback(() => {
    const transport = getVoiceTransport()
    // Instant human barge-in (<100ms): always silence any active TTS immediately
    transport.cancelSpeech()
    setCommsExpanded(true)
    if (micUnavailable || !transport.sttSupported) {
      setMicUnavailable(true)
      setTimeout(() => commsInputRef.current?.focus(), 0)
      return
    }
    if (pttActive) return
    pttPartialRef.current = ''
    setPttPartial('')
    setPttActive(true)
    const started = transport.startListening({
      onPartial: (t) => {
        pttPartialRef.current = t
        setPttPartial(t)
      },
      onFinal: (t) => {
        pttPartialRef.current = t
        setPttPartial('')
        setPttActive(false)
        setMicLevel(0)
        if (t.trim()) {
          void submitTransmission(t.trim(), openMic ? 'open_mic' : 'ptt')
        }
      },
      onLevel: (lvl) => setMicLevel(lvl),
      onError: (reason) => {
        setPttActive(false)
        setMicLevel(0)
        if (reason === 'unsupported' || reason === 'permission_denied') {
          // Graceful fallback: cleanly switch focus to typed frequency input, no broken mic error state
          setMicUnavailable(true)
          setOpenMic(false)
          setTimeout(() => commsInputRef.current?.focus(), 0)
        }
      },
      onEnd: () => {
        setPttActive(false)
        setMicLevel(0)
      },
    })
    if (!started) {
      setPttActive(false)
      setMicUnavailable(true)
      setTimeout(() => commsInputRef.current?.focus(), 0)
    }
  }, [micUnavailable, pttActive, openMic, submitTransmission])

  const stopPtt = useCallback(
    (discard = false) => {
      const transport = getVoiceTransport()
      if (discard) {
        transport.abortListening()
        pttPartialRef.current = ''
        setPttPartial('')
        setPttActive(false)
        setMicLevel(0)
        return
      }
      if (!pttActive) return
      const pendingPartial = pttPartialRef.current.trim()
      transport.stopListening()
      setPttActive(false)
      setMicLevel(0)
      // Fallback send if browser STT ends without firing a separate final event
      if (pendingPartial) {
        pttPartialRef.current = ''
        setPttPartial('')
        void submitTransmission(pendingPartial, openMic ? 'open_mic' : 'ptt')
      }
    },
    [pttActive, openMic, submitTransmission],
  )

  const handleApproveGate = useCallback(
    async (proposal: AgentProposal) => {
      if (busyGateId) return
      setBusyGateId(proposal.id)
      try {
        await api(`api/proposals/${proposal.id}/approve`, {
          method: 'POST',
          body: JSON.stringify({ note: 'Approved from Control Tower' }),
        })
        dismissReadbackGate()
        await loadControlTower()
        showToast({
          text: `Approved “${proposal.summary}”`,
          undo: async () => {
            await api(`api/proposals/${proposal.id}/undo`, {
              method: 'POST',
              body: JSON.stringify({ note: 'Undone from Control Tower toast' }),
            })
            await loadControlTower()
          },
        })
      } catch (err) {
        showToast({ text: messageOf(err) })
      } finally {
        setBusyGateId(null)
      }
    },
    [busyGateId, dismissReadbackGate, loadControlTower, showToast],
  )

  const handleHoldGate = useCallback(
    async (proposal: AgentProposal) => {
      if (busyGateId) return
      setBusyGateId(proposal.id)
      try {
        await api(`api/proposals/${proposal.id}/reject`, {
          method: 'POST',
          body: JSON.stringify({ note: 'Held from Control Tower' }),
        })
        dismissReadbackGate()
        await loadControlTower()
        showToast({ text: `Held “${proposal.summary}”` })
      } catch (err) {
        showToast({ text: messageOf(err) })
      } finally {
        setBusyGateId(null)
      }
    },
    [busyGateId, dismissReadbackGate, loadControlTower, showToast],
  )

  const handleTogglePauseAgent = useCallback(
    async (agent: AgentFleetStatus) => {
      if (!isAdmin || busyAgentId) return
      setBusyAgentId(agent.memberId)
      try {
        const res = await api<{ paused: boolean }>(`api/admin/agents/${agent.memberId}/pause`, {
          method: 'POST',
          body: JSON.stringify({ paused: !agent.paused }),
        })
        applyAgentStatus(agent.memberId, res.paused)
        showToast({ text: res.paused ? `Paused ${agent.displayName}` : `Resumed ${agent.displayName}` })
      } catch (err) {
        showToast({ text: messageOf(err) })
      } finally {
        setBusyAgentId(null)
      }
    },
    [isAdmin, busyAgentId, applyAgentStatus, showToast],
  )

  // Cycle frequencies helper
  const frequencyOptions = useMemo<CommsFrequency[]>(() => {
    const opts: CommsFrequency[] = []
    for (const ag of agentFleet) {
      opts.push({ kind: 'directed', agentMemberId: ag.memberId, cardId: ag.activeCardId ?? undefined })
    }
    for (const sec of sectors.slice(0, 6)) {
      opts.push({ kind: 'sector', boardId: sec.id })
    }
    opts.push({ kind: 'all' })
    return opts
  }, [agentFleet, sectors])

  const cycleFrequency = useCallback(
    (delta: number) => {
      if (frequencyOptions.length === 0) return
      const idx = frequencyOptions.findIndex((f) => {
        if (f.kind !== commsFrequency.kind) return false
        if (f.kind === 'directed' && commsFrequency.kind === 'directed') {
          return f.agentMemberId === commsFrequency.agentMemberId
        }
        if (f.kind === 'sector' && commsFrequency.kind === 'sector') {
          return f.boardId === commsFrequency.boardId
        }
        return true
      })
      const nextIdx = (idx === -1 ? 0 : idx + delta + frequencyOptions.length) % frequencyOptions.length
      setCommsFrequency(frequencyOptions[nextIdx])
    },
    [frequencyOptions, commsFrequency, setCommsFrequency],
  )

  // Hands-on-Stick Keyboard Loop
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Cmd/Ctrl+K always focuses Command Bar
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCmdOpen(true)
        cmdInputRef.current?.focus()
        return
      }

      if (e.key === 'Escape') {
        if (pttActive) {
          e.preventDefault()
          stopPtt(true)
          return
        }
        if (openMic) {
          e.preventDefault()
          setOpenMic(false)
          stopPtt(true)
          return
        }
        if (commsActiveReadbackGate) {
          e.preventDefault()
          dismissReadbackGate()
          return
        }
        if (quickPeekCardId) {
          e.preventDefault()
          setQuickPeekCardId(null)
          return
        }
        if (cmdOpen) {
          e.preventDefault()
          setCmdOpen(false)
          cmdInputRef.current?.blur()
          return
        }
        return
      }

      // Ignore all single-key hotkeys while typing in inputs/textareas/selects
      if (isEditableTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return

      const k = e.key.toLowerCase()

      // G then B chord: open selected strip's board
      if (k === 'g') {
        gChordRef.current = Date.now()
        return
      }
      if (k === 'b' && Date.now() - gChordRef.current < 900) {
        gChordRef.current = 0
        const strip = activeWork[selectedStripIndex]
        if (strip) {
          e.preventDefault()
          go(boardPath(strip.boardId))
        }
        return
      }

      if (k === '1') {
        e.preventDefault()
        setZoom('minute')
        return
      }
      if (k === '2') {
        e.preventDefault()
        setZoom('hour')
        return
      }
      if (k === '3') {
        e.preventDefault()
        setZoom('day')
        return
      }
      if (k === 'j') {
        e.preventDefault()
        if (focusArea === 'gates' && pendingGates.length > 0) {
          setSelectedGateIndex((i) => Math.min(pendingGates.length - 1, i + 1))
        } else if (activeWork.length > 0) {
          setSelectedStripIndex((i) => Math.min(activeWork.length - 1, i + 1))
        }
        return
      }
      if (k === 'k') {
        e.preventDefault()
        if (focusArea === 'gates' && pendingGates.length > 0) {
          setSelectedGateIndex((i) => Math.max(0, i - 1))
        } else if (activeWork.length > 0) {
          setSelectedStripIndex((i) => Math.max(0, i - 1))
        }
        return
      }
      if (k === 'a') {
        const target = effectiveReadbackGate?.proposal ?? pendingGates[selectedGateIndex] ?? pendingGates[0]
        if (target) {
          e.preventDefault()
          void handleApproveGate(target)
        }
        return
      }
      if (k === 'h') {
        const target = pendingGates[selectedGateIndex] ?? pendingGates[0]
        if (target) {
          e.preventDefault()
          void handleHoldGate(target)
        }
        return
      }
      if (k === 't') {
        e.preventDefault()
        setCommsExpanded(true)
        setTimeout(() => commsInputRef.current?.focus(), 0)
        return
      }
      if (k === 'm') {
        e.preventDefault()
        setCommsVoiceMode(commsVoiceMode === 'full' ? 'alert_only' : 'full')
        return
      }
      if (k === 'r') {
        if (commsLastSpokenText) {
          e.preventDefault()
          setCommsExpanded(true)
          getVoiceTransport().speak(commsLastSpokenText)
        }
        return
      }
      if (k === 'v' && !e.repeat) {
        e.preventDefault()
        // Instant barge-in (<100ms)
        getVoiceTransport().cancelSpeech()
        startPtt()
        return
      }
      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault()
        spaceHeldAsPttRef.current = false
        if (spaceHoldTimerRef.current) clearTimeout(spaceHoldTimerRef.current)
        spaceHoldTimerRef.current = setTimeout(() => {
          spaceHeldAsPttRef.current = true
          // Instant barge-in (<100ms)
          getVoiceTransport().cancelSpeech()
          startPtt()
        }, 180)
      }
    }

    const onKeyUp = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return
      if (e.key.toLowerCase() === 'v') {
        if (pttActive && !openMic) stopPtt(false)
        return
      }
      if (e.code === 'Space') {
        if (spaceHoldTimerRef.current) {
          clearTimeout(spaceHoldTimerRef.current)
          spaceHoldTimerRef.current = null
        }
        if (spaceHeldAsPttRef.current) {
          spaceHeldAsPttRef.current = false
          if (pttActive && !openMic) stopPtt(false)
        } else {
          // Short tap (<180ms): toggle Card Quick-Peek for selected strip or gate
          const cardId =
            focusArea === 'gates'
              ? pendingGates[selectedGateIndex]?.cardId
              : activeWork[selectedStripIndex]?.cardId
          if (cardId) {
            setQuickPeekCardId((cur) => (cur === cardId ? null : cardId))
          }
        }
      }
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      if (spaceHoldTimerRef.current) clearTimeout(spaceHoldTimerRef.current)
    }
  }, [
    pttActive,
    openMic,
    commsActiveReadbackGate,
    effectiveReadbackGate,
    quickPeekCardId,
    cmdOpen,
    focusArea,
    activeWork,
    pendingGates,
    selectedStripIndex,
    selectedGateIndex,
    commsVoiceMode,
    commsLastSpokenText,
    stopPtt,
    startPtt,
    dismissReadbackGate,
    handleApproveGate,
    handleHoldGate,
    setCommsVoiceMode,
  ])

  const isBrandNewWorkspace =
    !controlTowerLoading &&
    boards.filter((b) => !b.archivedAt && !b.isTemplate).length === 0 &&
    sectors.length === 0
  const isSoloHumanWorkspace = agentFleet.length === 0 && pendingGates.length === 0

  // Tablet and mobile render in visual priority order so keyboard order matches.
  const airspacePanel = (
    <ActiveAirspaceGantt
      strips={activeWork}
      zoom={zoom}
      onZoomChange={setZoom}
      nowMs={nowDate.getTime()}
      selectedIndex={selectedStripIndex}
      onSelectStrip={(idx, strip) => {
        setFocusArea('airspace')
        setSelectedStripIndex(idx)
        if (strip.actorMemberId && strip.actorType === 'agent') {
          setCommsFrequency({ kind: 'directed', agentMemberId: strip.actorMemberId, cardId: strip.cardId })
        } else {
          setCommsFrequency({ kind: 'sector', boardId: strip.boardId })
        }
      }}
      onQuickPeek={(cardId) => setQuickPeekCardId(cardId)}
      commsFrequency={commsFrequency}
      members={members}
      meName={me?.displayName ?? 'Operator'}
      isSoloWorkspace={isSoloHumanWorkspace}
      onFocusCommand={() => {
        setCmdOpen(true)
        cmdInputRef.current?.focus()
      }}
    />
  )
  const sectorsPanel = (
    <BoardSectorMatrix
      sectors={sectors}
      agentNames={agentFleet.map((a) => a.displayName)}
      commsFrequency={commsFrequency}
      onDark={ctMode === 'dark'}
      onTuneBoard={(boardId) => {
        setCommsFrequency({ kind: 'sector', boardId })
        setCommsExpanded(true)
      }}
      onNewBoard={onNewBoard}
    />
  )
  const fleetPanel = !isSoloHumanWorkspace ? (
    <McpFleetStrip
      fleet={agentFleet}
      commsFrequency={commsFrequency}
      isAdmin={isAdmin}
      busyAgentId={busyAgentId}
      onSelectAgent={(ag) => {
        setCommsFrequency({
          kind: 'directed',
          agentMemberId: ag.memberId,
          cardId: ag.activeCardId ?? undefined,
        })
        setCommsExpanded(true)
      }}
      onTogglePause={handleTogglePauseAgent}
    />
  ) : null
  const decisionsPanel = (
    <DecisionQueuePanel
      panelRef={decisionQueueRef}
      gates={pendingGates}
      selectedIndex={selectedGateIndex}
      focused={focusArea === 'gates'}
      busyGateId={busyGateId}
      onSelectGate={(idx) => {
        setFocusArea('gates')
        setSelectedGateIndex(idx)
      }}
      onApprove={handleApproveGate}
      onHold={handleHoldGate}
      onQuickPeek={(cardId) => setQuickPeekCardId(cardId)}
    />
  )
  const exceptionsPanel = <ExceptionsRadar exceptions={exceptions} onQuickPeek={(cardId) => setQuickPeekCardId(cardId)} />
  const tapePanel = <CommsAuditTape entries={auditTape} />

  return (
    <div ref={rootRef} className="ct-root" data-ct-mode={ctMode} style={{ colorScheme: ctMode }}>
      <TelemetryTopBar
        ctMode={ctMode}
        onToggleMode={toggleCtMode}
        nowDate={nowDate}
        snapshot={snapshot}
        workspaceName={session?.workspace.name ?? 'Workspace'}
        cmdInputRef={cmdInputRef}
        cmdQuery={cmdQuery}
        cmdOpen={cmdOpen}
        onCmdQueryChange={setCmdQuery}
        onCmdOpenChange={setCmdOpen}
        sectors={sectors}
        agentFleet={agentFleet}
        activeWork={activeWork}
        onDispatchAgent={(agentId, text) => {
          setCommsFrequency({ kind: 'directed', agentMemberId: agentId })
          if (text) void submitTransmission(text, 'text')
          else {
            setCommsExpanded(true)
            setTimeout(() => commsInputRef.current?.focus(), 0)
          }
        }}
        onFocusGates={() => {
          setFocusArea('gates')
          decisionQueueRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        }}
        onOpenTemplates={() => setTemplatesOpen(true)}
        templatesCount={templates.length + archived.length}
        onNewBoard={onNewBoard}
      />

      {isBrandNewWorkspace ? (
        <section className="ct-empty-cockpit" aria-label="Control Tower Welcome">
          <div className="ct-empty-card">
            <span className="ct-zone-label">CONTROL TOWER · ALL QUIET</span>
            <h2>Ready for launch</h2>
            <p>
              Create your first board or start from a template. As humans and MCP agents begin working, live
              work, approval gates, and real-time messages will appear here automatically.
            </p>
            <div className="ct-empty-actions">
              <button type="button" className="ct-btn-accent" onClick={onNewBoard}>
                + New Board
              </button>
              {templates.length > 0 && (
                <button type="button" className="ct-btn-ghost" onClick={() => setTemplatesOpen(true)}>
                  Browse Templates ({templates.length})
                </button>
              )}
            </div>
          </div>
        </section>
      ) : (
        <>
          <nav className="ct-mobile-tabs" aria-label="Control Tower sections">
            <button
              type="button"
              className={mobileTab === 'tower' ? 'is-active' : ''}
              onClick={() => setMobileTab('tower')}
            >
              Tower {pendingGates.length > 0 ? `(${pendingGates.length})` : ''}
            </button>
            <button
              type="button"
              className={mobileTab === 'sectors' ? 'is-active' : ''}
              onClick={() => setMobileTab('sectors')}
            >
              Boards ({sectors.length})
            </button>
            <button
              type="button"
              className={mobileTab === 'tape' ? 'is-active' : ''}
              onClick={() => setMobileTab('tape')}
            >
              Tape
            </button>
          </nav>

          <div className="ct-grid" data-mobile-tab={mobileTab} data-pending={pendingGates.length > 0 ? 'true' : 'false'}>
            {isTablet ? (
              <>
                {pendingGates.length > 0 && decisionsPanel}
                {pendingGates.length > 0 && exceptionsPanel}
                {airspacePanel}
                {pendingGates.length === 0 && decisionsPanel}
                {pendingGates.length === 0 && exceptionsPanel}
                {sectorsPanel}
                {fleetPanel}
                {tapePanel}
              </>
            ) : (
              <>
                <div className="ct-col-left">
                  {airspacePanel}
                  <div className="ct-zone4">
                    {sectorsPanel}
                    {fleetPanel}
                  </div>
                </div>
                <div className="ct-col-right">
                  {decisionsPanel}
                  {exceptionsPanel}
                  {tapePanel}
                </div>
              </>
            )}
          </div>
        </>
      )}

      <LiveCommsDock
        expanded={commsExpanded || pttActive || Boolean(effectiveReadbackGate)}
        onToggleExpanded={() => setCommsExpanded((v) => !v)}
        frequency={commsFrequency}
        onSelectFrequency={setCommsFrequency}
        onCycleFrequency={cycleFrequency}
        agentFleet={agentFleet}
        sectors={sectors}
        voiceMode={commsVoiceMode}
        onVoiceModeChange={setCommsVoiceMode}
        transcript={commsTranscript}
        readbackQueue={commsReadbackQueue}
        readbackGate={effectiveReadbackGate}
        pttActive={pttActive}
        pttPartial={pttPartial}
        micLevel={micLevel}
        micUnavailable={micUnavailable}
        textValue={commsText}
        onTextChange={setCommsText}
        onSubmitText={() => void submitTransmission(commsText, 'text')}
        sending={commsSending}
        inputRef={commsInputRef}
        onPttDown={() => {
          getVoiceTransport().cancelSpeech()
          startPtt()
        }}
        onPttUp={() => stopPtt(false)}
        onReplay={() => {
          if (commsLastSpokenText) getVoiceTransport().speak(commsLastSpokenText)
        }}
        canReplay={Boolean(commsLastSpokenText)}
        onApproveGate={(p) => void handleApproveGate(p)}
        onCancelGate={dismissReadbackGate}
        busyGateId={busyGateId}
        meInitials={me?.initials ?? 'OP'}
      />

      {quickPeekCardId && (
        <QuickPeekDrawer cardId={quickPeekCardId} onClose={() => setQuickPeekCardId(null)} />
      )}

      {templatesOpen && (
        <TemplatesArchivedDrawer
          templates={templates}
          archived={archived}
          renderTile={renderTile}
          onClose={() => setTemplatesOpen(false)}
        />
      )}
    </div>
  )
}

/* ============================================================================
 * Zone 1 — Top Telemetry & ⌘K Command/Dispatch Strip
 * ============================================================================ */

function TelemetryTopBar({
  ctMode,
  onToggleMode,
  nowDate,
  snapshot,
  workspaceName,
  cmdInputRef,
  cmdQuery,
  cmdOpen,
  onCmdQueryChange,
  onCmdOpenChange,
  sectors,
  agentFleet,
  activeWork,
  onDispatchAgent,
  onFocusGates,
  onOpenTemplates,
  templatesCount,
  onNewBoard,
}: {
  ctMode: CtMode
  onToggleMode: () => void
  nowDate: Date
  snapshot: ControlTowerSnapshot | null
  workspaceName: string
  cmdInputRef: RefObject<HTMLInputElement | null>
  cmdQuery: string
  cmdOpen: boolean
  onCmdQueryChange: (q: string) => void
  onCmdOpenChange: (open: boolean) => void
  sectors: BoardSectorSummary[]
  agentFleet: AgentFleetStatus[]
  activeWork: ControlTowerWorkStrip[]
  onDispatchAgent: (agentId: string, text: string) => void
  onFocusGates: () => void
  onOpenTemplates: () => void
  templatesCount: number
  onNewBoard: () => void
}) {
  const globalHeader = useControlTowerHeader()
  const q = cmdQuery.trim().toLowerCase()

  const matches = useMemo(() => {
    const matchedSectors = sectors
      .filter((s) => !q || s.title.toLowerCase().includes(q))
      .slice(0, 5)
    const matchedAgents = agentFleet
      .filter(
        (a) =>
          !q ||
          a.displayName.toLowerCase().includes(q) ||
          a.username.toLowerCase().includes(q) ||
          q.startsWith('@'),
      )
      .slice(0, 4)
    const matchedCards = activeWork
      .filter(
        (w) =>
          q &&
          (w.cardTitle.toLowerCase().includes(q) ||
            w.cardKey.toLowerCase().includes(q) ||
            w.boardTitle.toLowerCase().includes(q)),
      )
      .slice(0, 4)
    return { matchedSectors, matchedAgents, matchedCards }
  }, [sectors, agentFleet, activeWork, q])

  const handleCmdKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      const raw = cmdQuery.trim()
      if (!raw) return
      // Dispatch @agent <instruction>
      const atMatch = /^@([a-zA-Z0-9._-]+)(?:\s+(.*))?$/.exec(raw)
      if (atMatch) {
        const handle = atMatch[1].toLowerCase()
        const ag = agentFleet.find(
          (a) => a.username.toLowerCase() === handle || a.displayName.toLowerCase().includes(handle),
        )
        if (ag) {
          onDispatchAgent(ag.memberId, (atMatch[2] ?? '').trim())
          onCmdQueryChange('')
          onCmdOpenChange(false)
          return
        }
      }
      if (matches.matchedCards[0]) {
        const c = matches.matchedCards[0]
        onCmdOpenChange(false)
        go(boardPath(c.boardId, `/c/${c.cardId}`))
        return
      }
      if (matches.matchedSectors[0]) {
        const s = matches.matchedSectors[0]
        onCmdOpenChange(false)
        go(boardPath(s.id))
        return
      }
      onCmdOpenChange(false)
      go(`search?q=${encodeURIComponent(raw)}`)
    }
  }

  const isNarrowCommand = useSyncExternalStore(subscribeTablet, getTabletSnapshot, () => false)
  const telemetry = snapshot?.telemetry
  const pendingCount = telemetry?.pendingGatesCount ?? 0

  return (
    <header className={'ct-topbar' + (globalHeader ? ' is-unified' : '')} aria-label="Control Tower telemetry and command bar">
      <div className="ct-topbar-left">
        {globalHeader ? (
          <a
            className="ct-brand-link"
            href={href('')}
            onClick={(event) => {
              event.preventDefault()
              go('')
            }}
          >
            <WaypointLogotype tone={ctMode === 'dark' ? 'light' : 'dark'} className="ct-logo" />
          </a>
        ) : (
          <WaypointLogotype tone={ctMode === 'dark' ? 'light' : 'dark'} className="ct-logo" />
        )}
        <span className="ct-context-pill">Control Tower</span>
        <span className="ct-ws-label" title={workspaceName}>
          {workspaceName}
        </span>
        {globalHeader && <div className="ct-global-left" ref={globalHeader.setLeft} />}
      </div>

      <div className="ct-cmd-wrap">
        <div className="ct-cmd-box">
          <span className="ct-cmd-kbd" aria-hidden="true">
            ⌘K
          </span>
          <input
            ref={cmdInputRef}
            type="text"
            className="ct-cmd-input"
            value={cmdQuery}
            onFocus={() => onCmdOpenChange(true)}
            onBlur={() => setTimeout(() => onCmdOpenChange(false), 160)}
            onChange={(e) => {
              onCmdQueryChange(e.target.value)
              onCmdOpenChange(true)
            }}
            onKeyDown={handleCmdKeyDown}
            placeholder={isNarrowCommand ? 'Jump or dispatch @agent…' : 'Jump to board, card, or dispatch @agent…'}
            aria-label="Command and agent dispatch bar"
          />
        </div>
        {cmdOpen && (
          <div className="ct-cmd-menu" role="listbox">
            {matches.matchedAgents.length > 0 && (
              <div className="ct-cmd-group">
                <div className="ct-cmd-group-label">Message an Agent</div>
                {matches.matchedAgents.map((a) => (
                  <button
                    key={a.memberId}
                    type="button"
                    className="ct-cmd-item"
                    onMouseDown={(e) => {
                      e.preventDefault()
                      onDispatchAgent(a.memberId, cmdQuery.replace(/^@\S+\s*/, '').trim())
                      onCmdQueryChange('')
                      onCmdOpenChange(false)
                    }}
                  >
                    <span className="ct-ai-badge">✦ AI</span>
                    <span>@{a.username}</span>
                    <span className="ct-cmd-meta">{a.state.replace('_', ' ')}</span>
                  </button>
                ))}
              </div>
            )}
            {matches.matchedSectors.length > 0 && (
              <div className="ct-cmd-group">
                <div className="ct-cmd-group-label">Boards</div>
                {matches.matchedSectors.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className="ct-cmd-item"
                    onMouseDown={(e) => {
                      e.preventDefault()
                      onCmdOpenChange(false)
                      go(boardPath(s.id))
                    }}
                  >
                    <span className="ct-dot ct-dot-board" aria-hidden="true" />
                    <span>{s.title}</span>
                    <span className="ct-cmd-meta">{s.wip} WIP</span>
                  </button>
                ))}
              </div>
            )}
            {matches.matchedCards.length > 0 && (
              <div className="ct-cmd-group">
                <div className="ct-cmd-group-label">Live Work Cards</div>
                {matches.matchedCards.map((c) => (
                  <button
                    key={c.cardId}
                    type="button"
                    className="ct-cmd-item"
                    onMouseDown={(e) => {
                      e.preventDefault()
                      onCmdOpenChange(false)
                      go(boardPath(c.boardId, `/c/${c.cardId}`))
                    }}
                  >
                    <span className="ct-mono">{c.cardKey}</span>
                    <span>{c.cardTitle}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="ct-cmd-group">
              <button
                type="button"
                className="ct-cmd-item"
                onMouseDown={(e) => {
                  e.preventDefault()
                  onCmdOpenChange(false)
                  onNewBoard()
                }}
              >
                <span>+ Create new board</span>
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="ct-topbar-right">
        <span className="ct-clock ct-mono" title="Local clock">
          <span className="ct-heartbeat" aria-hidden="true" />
          {formatClock(nowDate)}
        </span>
        <span className="ct-pill" title="Connected MCP agents">
          MCP <strong className="ct-mono">{telemetry?.activeMcpCount ?? 0}</strong>
        </span>
        <span className="ct-pill ct-pill-sage" title="Cards completed in last 24h">
          Shipped <strong className="ct-mono">{telemetry?.shippedTodayCount ?? 0}</strong>
        </span>
        <button
          type="button"
          className={`ct-pill ct-pill-btn${pendingCount > 0 ? ' ct-pill-gate' : ''}`}
          onClick={onFocusGates}
          title="Jump to Decision Queue"
        >
          Gates <strong className="ct-mono">{pendingCount}</strong>
        </button>
        {templatesCount > 0 && (
          <button type="button" className="ct-btn-ghost ct-btn-sm" onClick={onOpenTemplates}>
            Templates &amp; Archive
          </button>
        )}
        <button type="button" className="ct-btn-accent ct-btn-sm" onClick={onNewBoard}>
          + Board
        </button>
        <button
          type="button"
          className="ct-mode-btn"
          onClick={onToggleMode}
          aria-label={ctMode === 'dark' ? 'Switch to Daylight Light mode' : 'Switch to Night-Ops Carbon mode'}
          title={ctMode === 'dark' ? 'Daylight Light' : 'Night-Ops Carbon'}
        >
          {ctMode === 'dark' ? '☀' : '☾'}
        </button>
      </div>
      {globalHeader && <div className="ct-global-right" ref={globalHeader.setRight} />}
    </header>
  )
}

/* ============================================================================
 * Zone 2 — Active Airspace (Cross-Board Live Machine-Speed Gantt)
 * ============================================================================ */

function ActiveAirspaceGantt({
  strips,
  zoom,
  onZoomChange,
  nowMs,
  selectedIndex,
  onSelectStrip,
  onQuickPeek,
  commsFrequency,
  members,
  meName,
  isSoloWorkspace,
  onFocusCommand,
}: {
  strips: ControlTowerWorkStrip[]
  zoom: AirspaceZoom
  onZoomChange: (z: AirspaceZoom) => void
  nowMs: number
  selectedIndex: number
  onSelectStrip: (idx: number, strip: ControlTowerWorkStrip) => void
  onQuickPeek: (cardId: string) => void
  commsFrequency: CommsFrequency
  members: Member[]
  meName: string
  isSoloWorkspace: boolean
  onFocusCommand: () => void
}) {
  const spanMs = ZOOM_SPAN_MS[zoom]
  // Position NOW playhead at 38% across the window so past context and upcoming runway are visible
  const windowStartMs = nowMs - spanMs * 0.38
  const windowEndMs = windowStartMs + spanMs
  const nowPct = 38

  const ticks = useMemo(() => {
    const count = zoom === 'minute' ? 6 : zoom === 'hour' ? 6 : 7
    const out: Array<{ pct: number; label: string; title?: string }> = []
    for (let i = 0; i <= count; i++) {
      const pct = (i / count) * 100
      const ms = windowStartMs + (spanMs * i) / count
      out.push(
        zoom === 'day'
          ? { pct, label: formatShortDayTick(ms), title: formatTickLabel(ms, zoom) }
          : { pct, label: formatTickLabel(ms, zoom) },
      )
    }
    return out
  }, [windowStartMs, spanMs, zoom])

  const isAllCall = commsFrequency.kind === 'all'
  const [trackElement, setTrackElement] = useState<HTMLDivElement | null>(null)
  const [trackWidth, setTrackWidth] = useState(0)
  useLayoutEffect(() => {
    if (!trackElement) return
    const measure = () => {
      const border = parseFloat(getComputedStyle(trackElement).borderLeftWidth) || 0
      const width = Math.max(0, trackElement.getBoundingClientRect().width - border)
      setTrackWidth((previous) => (Math.abs(previous - width) < 0.01 ? previous : width))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(trackElement)
    return () => observer.disconnect()
  }, [trackElement])

  return (
    <section
      className={`ct-panel ct-airspace${isAllCall ? ' is-all-call' : ''}`}
      aria-label="Live Work Cross-Board Gantt"
    >
      <div className="ct-panel-head">
        <div className="ct-panel-title-row">
          <span className="ct-zone-label">Z2 · LIVE WORK</span>
          <span className="ct-count ct-mono">{strips.length} items</span>
          {isAllCall && <span className="ct-all-call-tag">Everyone</span>}
        </div>
        <div className="ct-zoom-seg" role="group" aria-label="Timeline zoom">
          {(['minute', 'hour', 'day'] as AirspaceZoom[]).map((z, idx) => (
            <button
              key={z}
              type="button"
              className={zoom === z ? 'is-active' : ''}
              onClick={() => onZoomChange(z)}
              title={`Switch zoom (${idx + 1})`}
            >
              {z === 'minute' ? 'Min' : z === 'hour' ? 'Hour' : 'Day'}
            </button>
          ))}
        </div>
      </div>

      {strips.length === 0 ? (
        <div className="ct-airspace-empty">
          <p>
            All quiet — dispatch your first task with ⌘K or open a board
          </p>
          <button type="button" className="ct-btn-ghost ct-btn-sm" onClick={onFocusCommand}>
            Open ⌘K Command Bar
          </button>
        </div>
      ) : (
        <div className="ct-gantt-scroll">
          <div className="ct-gantt-axis">
            <div className="ct-gantt-label-col ct-mono">BOARD / TASK</div>
            <div className="ct-gantt-track-col" ref={setTrackElement}>
              <ControlTowerAxisTicks
                track={trackElement}
                width={trackWidth}
                ticks={ticks}
                nowPct={nowPct}
              />
            </div>
          </div>

          <ControlTowerList kind="div" className="ct-gantt-rows" role="list" limit={310}>
            {strips.map((strip, idx) => {
              const startRaw = strip.startAt ? Date.parse(strip.startAt) : nowMs - spanMs * 0.14
              const dueRaw = strip.dueAt ? Date.parse(strip.dueAt) : nowMs + spanMs * 0.2
              const sMs = Number.isFinite(startRaw) ? startRaw : nowMs - spanMs * 0.12
              const eMs = Number.isFinite(dueRaw) && dueRaw > sMs ? dueRaw : sMs + spanMs * 0.18
              const clampedStart = Math.max(windowStartMs, Math.min(windowEndMs - spanMs * 0.04, sMs))
              const clampedEnd = Math.max(clampedStart + spanMs * 0.04, Math.min(windowEndMs, eMs))
              const leftPct = ((clampedStart - windowStartMs) / spanMs) * 100
              const widthPct = Math.max(4, ((clampedEnd - clampedStart) / spanMs) * 100)
              const labelLayout = ganttLabelLayout(
                trackWidth,
                (trackWidth * leftPct) / 100,
                (trackWidth * widthPct) / 100,
              )
              const isNarrow = labelLayout.placement !== 'inside'
              const isUltraNarrow = labelLayout.compact === 'ultra'
              const narrowTitle = [
                strip.cardKey + ': ' + strip.cardTitle,
                ...(strip.actionText && strip.actionText !== strip.cardTitle ? [formatSummaryTitle(strip.actionText)] : []),
              ].join(' — ')
              const isLive = strip.status === 'working' && Boolean(strip.session)
              const onFreq = frequencyMatchesStrip(commsFrequency, strip)
              const selected = idx === selectedIndex
              const actorMember = strip.actorMemberId ? memberById(members, strip.actorMemberId) : null

              return (
                <div
                  key={`${strip.cardId}-${strip.actorMemberId ?? 'q'}`}
                  role="listitem"
                  className={`ct-gantt-row${selected ? ' is-selected' : ''}${onFreq ? ' is-on-freq' : ''}`}
                  onClick={() => onSelectStrip(idx, strip)}
                  onDoubleClick={() => go(boardPath(strip.boardId, `/c/${strip.cardId}`))}
                >
                  <div className="ct-gantt-label-col">
                    <div className="ct-strip-top">
                      <span className="ct-dot ct-dot-board" aria-hidden="true" />
                      <span className="ct-strip-key ct-mono">{strip.cardKey}</span>
                      <span className="ct-strip-title" title={strip.cardTitle}>
                        {strip.cardTitle}
                      </span>
                    </div>
                    <div className="ct-strip-sub">
                      <span>{strip.boardTitle}</span>
                      {onFreq && <span className="ct-on-freq-sub">· Talking with {meName.split(' ')[0]}</span>}
                    </div>
                  </div>

                  <div className="ct-gantt-track-col">
                    <div className="ct-now-line" style={{ left: `${nowPct}%` }} aria-hidden="true" />
                    <button
                      type="button"
                      className={`ct-bar ct-bar-${strip.status}${isLive ? ' is-live-shimmer' : ''}${onFreq ? ' is-on-freq' : ''}${isNarrow ? ' is-narrow' : ''}${isUltraNarrow ? ' is-ultra-narrow' : ''}`}
                      style={{
                        left: `${leftPct}%`,
                        width: `${widthPct}%`,
                      }}
                      onClick={(e) => {
                        e.stopPropagation()
                        onSelectStrip(idx, strip)
                        onQuickPeek(strip.cardId)
                      }}
                      title={isNarrow ? narrowTitle : `${strip.cardKey}: ${formatSummaryTitle(strip.actionText)}`}
                    >
                      {actorMember && !isUltraNarrow && <Avatar person={actorMember} size={18} />}
                      {!isNarrow && (
                        <>
                          {strip.actorType === 'agent' && <span className="ct-ai-badge">✦ AI</span>}
                          <span className="ct-bar-text">{formatSummaryText(strip.actionText)}</span>
                        </>
                      )}
                    </button>
                    {isLive && (
                      <svg
                        className={`ct-bar-static-border ct-bar-static-${strip.status}`}
                        aria-hidden="true"
                        focusable="false"
                        style={{
                          left: `${leftPct}%`,
                          width: `${widthPct}%`,
                          ...(isNarrow ? { minWidth: 12 } : {}),
                        }}
                      >
                        <rect />
                      </svg>
                    )}
                    {isNarrow && (
                      <span
                        className="ct-bar-trailing"
                        title={narrowTitle}
                        style={{
                          ...(labelLayout.placement === 'leading'
                            ? { left: 'auto', right: 'calc(100% - ' + leftPct + '% + 8px)' }
                            : { left: 'calc(' + leftPct + '% + ' + widthPct + '% + ' + (Math.max(0, 12 - (trackWidth * widthPct) / 100) + 8) + 'px)' }),
                          maxWidth: labelLayout.maxWidth,
                          display: labelLayout.maxWidth > 0 ? undefined : 'none',
                        }}
                      >
                        {actorMember && isUltraNarrow && <Avatar person={actorMember} size={18} />}
                        <span className="ct-bar-trailing-text">
                          {strip.actorType === 'agent' ? '✦ AI · ' : ''}
                          {formatSummaryText(strip.actionText)}
                        </span>
                      </span>
                    )}
                  </div>
                </div>
              )
            })}
          </ControlTowerList>
        </div>
      )}
    </section>
  )
}

/* ============================================================================
 * Zone 3A — Decision Queue (Agent Approval Gates)
 * ============================================================================ */

function DecisionQueuePanel({
  panelRef,
  gates,
  selectedIndex,
  focused,
  busyGateId,
  onSelectGate,
  onApprove,
  onHold,
  onQuickPeek,
}: {
  panelRef: RefObject<HTMLElement | null>
  gates: AgentProposal[]
  selectedIndex: number
  focused: boolean
  busyGateId: string | null
  onSelectGate: (idx: number) => void
  onApprove: (p: AgentProposal) => void
  onHold: (p: AgentProposal) => void
  onQuickPeek: (cardId: string) => void
}) {
  return (
    <section ref={panelRef} className="ct-panel ct-decisions" aria-label="Decision Queue Agent Approval Gates">
      <div className="ct-panel-head">
        <div className="ct-panel-title-row">
          <span className="ct-zone-label">Z3A · DECISION QUEUE</span>
          <span className={`ct-count ct-mono${gates.length > 0 ? ' is-accent' : ''}`}>{gates.length} waiting</span>
        </div>
        <span className="ct-hotkey-hint ct-mono">A approve · H hold</span>
      </div>

      {gates.length === 0 ? (
        <div className="ct-nominal-bar">
          <span className="ct-sage-dot" aria-hidden="true" />
          <span>0 gates waiting — all clear</span>
        </div>
      ) : (
        <ControlTowerList kind="div" className="ct-gate-list" limit={360}>
          {gates.map((gate, idx) => {
            const isSelected = focused && idx === selectedIndex
            const busy = busyGateId === gate.id
            return (
              <article
                key={gate.id}
                className={`ct-gate-card${isSelected ? ' is-selected' : ''}`}
                onClick={() => onSelectGate(idx)}
              >
                <div className="ct-gate-head">
                  <span className="ct-ai-badge">✦ {gate.agentName}</span>
                  <span className="ct-gate-type" title={gate.actionType}>{formatFieldLabel(gate.actionType)}</span>
                  <RelativeTime value={gate.createdAt} className="ct-gate-time ct-mono" />
                </div>
                <div className="ct-gate-summary" title={formatSummaryTitle(gate.summary)}>{formatSummaryText(gate.summary)}</div>
                {(gate.boardTitle || gate.cardTitle) && (
                  <div className="ct-gate-meta">
                    <span>{gate.boardTitle ?? 'Board'}</span>
                    {gate.cardId && gate.cardTitle && (
                      <button
                        type="button"
                        className="ct-link-btn"
                        onClick={(e) => {
                          e.stopPropagation()
                          onQuickPeek(gate.cardId!)
                        }}
                      >
                        · {gate.cardTitle}
                      </button>
                    )}
                  </div>
                )}
                <DiffPreview before={gate.before} after={gate.after} compact />
                <div className="ct-gate-actions">
                  <button
                    type="button"
                    className="ct-btn-accent ct-btn-sm"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation()
                      onApprove(gate)
                    }}
                  >
                    {busy ? 'Applying…' : 'Approve [A]'}
                  </button>
                  <button
                    type="button"
                    className="ct-btn-ghost ct-btn-sm"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation()
                      onHold(gate)
                    }}
                  >
                    Hold [H]
                  </button>
                </div>
              </article>
            )
          })}
        </ControlTowerList>
      )}
    </section>
  )
}

/* ============================================================================
 * Zone 3B — Exceptions & Overdue Radar
 * ============================================================================ */

function ExceptionsRadar({
  exceptions,
  onQuickPeek,
}: {
  exceptions: ControlTowerException[]
  onQuickPeek: (cardId: string) => void
}) {
  const badgeText = (kind: ControlTowerException['kind']) => {
    if (kind === 'blocked') return 'BLOCKED'
    if (kind === 'overdue') return 'OVERDUE'
    if (kind === 'due_soon') return 'DUE SOON'
    return 'WEBHOOK'
  }

  return (
    <section className="ct-panel ct-exceptions" aria-label="Exceptions and Overdue Work">
      <div className="ct-panel-head">
        <span className="ct-zone-label">Z3B · EXCEPTIONS</span>
        <span className="ct-count ct-mono">{exceptions.length}</span>
      </div>

      {exceptions.length === 0 ? (
        <div className="ct-nominal-bar">
          <span className="ct-sage-dot" aria-hidden="true" />
          <span>No exceptions</span>
        </div>
      ) : (
        <ControlTowerList kind="ul" className="ct-exc-list" limit={190}>
          {exceptions.map((exc) => (
            <li key={exc.id} className="ct-exc-row">
              <span className={`ct-exc-badge ct-exc-${exc.severity}`}>{badgeText(exc.kind)}</span>
              <div className="ct-exc-body">
                {exc.cardId ? (
                  <button
                    type="button"
                    className="ct-exc-title ct-link-btn"
                    onClick={() => onQuickPeek(exc.cardId!)}
                  >
                    {exc.cardKey ? <span className="ct-mono">{exc.cardKey} </span> : null}
                    {exc.title}
                  </button>
                ) : (
                  <span className="ct-exc-title">{exc.title}</span>
                )}
                <span className="ct-exc-detail">
                  {exc.boardTitle} ·{' '}
                  {exc.kind === 'overdue' && parseDisplayDate(exc.timestampIso) ? (
                    <OverdueTime value={exc.timestampIso} />
                  ) : exc.kind === 'due_soon' && parseDisplayDate(exc.timestampIso) ? (
                    <>
                      Due <RelativeTime value={exc.timestampIso} />
                    </>
                  ) : (
                    <span title={formatSummaryTitle(exc.detail)}>{formatSummaryText(exc.detail)}</span>
                  )}
                </span>
              </div>
            </li>
          ))}
        </ControlTowerList>
      )}
    </section>
  )
}

/* ============================================================================
 * Zone 3C — Live @mention & Audit Tape
 * ============================================================================ */

function CommsAuditTape({ entries }: { entries: AuditLogEntry[] }) {
  return (
    <section className="ct-panel ct-tape" aria-label="Live Mention and Audit Tape">
      <div className="ct-panel-head">
        <span className="ct-zone-label">Z3C · LIVE AUDIT &amp; MENTION TAPE</span>
        <span className="ct-count ct-mono">{entries.length}</span>
      </div>

      {entries.length === 0 ? (
        <div className="ct-nominal-bar">
          <span>No audit checkpoints yet.</span>
        </div>
      ) : (
        <ControlTowerList kind="ul" className="ct-tape-list" limit={210}>
          {entries.slice(0, 14).map((e) => (
            <li key={e.id} className="ct-tape-row">
              <RelativeTime value={e.createdAt} className="ct-tape-time ct-mono" />
              <span className={`ct-tape-actor${e.actorType === 'agent' ? ' is-agent' : ''}`}>
                {e.actorType === 'agent' ? '✦ ' : ''}
                {e.actorName}
              </span>
              <span className="ct-tape-summary" title={formatSummaryTitle(formatAuditSummary(e.summary, e.actorName))}>
                {formatSummaryText(formatAuditSummary(e.summary, e.actorName))}
              </span>
            </li>
          ))}
        </ControlTowerList>
      )}
    </section>
  )
}

/* ============================================================================
 * Zone 4A — Board Sector Matrix
 * ============================================================================ */

function BoardSectorMatrix({
  sectors,
  agentNames,
  commsFrequency,
  onDark,
  onTuneBoard,
  onNewBoard,
}: {
  sectors: BoardSectorSummary[]
  agentNames: string[]
  commsFrequency: CommsFrequency
  onDark: boolean
  onTuneBoard: (boardId: string) => void
  onNewBoard: () => void
}) {
  return (
    <section className="ct-panel ct-sectors" aria-label="Boards">
      <div className="ct-panel-head">
        <div className="ct-panel-title-row">
          <span className="ct-zone-label">Z4A · BOARDS</span>
          <span className="ct-count ct-mono">{sectors.length} active</span>
        </div>
        <button type="button" className="ct-btn-ghost ct-btn-xs" onClick={onNewBoard}>
          + New Board
        </button>
      </div>
      <JoyfulBoardWalker className="jl-walker-ct" agentNames={agentNames} scale={0.22} height={36} onDark={onDark} />

      <div className="ct-table-wrap">
        <table className="ct-sector-table">
          <thead>
            <tr>
              <th>Board</th>
              <th>Crew</th>
              <th className="num">WIP</th>
              <th className="num">Blocked</th>
              <th className="num">Done</th>
              <th>Progress</th>
              <th className="num">Next Target</th>
              <th aria-label="Channel" />
            </tr>
          </thead>
          <tbody>
            {sectors.map((s) => {
              const onFreq = commsFrequency.kind === 'sector' && commsFrequency.boardId === s.id
              return (
                <tr
                  key={s.id}
                  className={onFreq ? 'is-on-freq' : ''}
                  onClick={() => go(boardPath(s.id))}
                >
                  <td>
                    <span className="ct-sector-name">
                      <span className="ct-dot ct-dot-board" aria-hidden="true" />
                      {s.starred ? '★ ' : ''}
                      {s.title}
                    </span>
                  </td>
                  <td className="ct-mono">
                    {s.humanCount}H{s.agentCount > 0 ? ` / ${s.agentCount}AI` : ''}
                  </td>
                  <td className="num ct-mono">{s.wip}</td>
                  <td className={`num ct-mono${s.blocked > 0 ? ' ct-text-danger' : ''}`}>{s.blocked}</td>
                  <td className="num ct-mono">{s.done}</td>
                  <td>
                    <div className="ct-prog">
                      <div className="ct-prog-track">
                        <div className="ct-prog-fill" style={{ width: `${s.progressPct}%`, background: 'var(--ct-ink-muted)' }} />
                      </div>
                      <span className="ct-mono">{s.progressPct}%</span>
                    </div>
                  </td>
                  <td className="num ct-mono" title={s.nextTarget ? formatFullTimestamp(s.nextTarget) : undefined}>
                    {formatShortTime(s.nextTarget)}
                  </td>
                  <td className="num">
                    <button
                      type="button"
                      className={`ct-freq-mini${onFreq ? ' is-active' : ''}`}
                      title={`Switch Live Comms to #${s.title}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        onTuneBoard(s.id)
                      }}
                    >
                      {onFreq ? 'In conversation' : 'Channel'}
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}

/* ============================================================================
 * Zone 4B — MCP Agent Fleet Strip
 * ============================================================================ */

function McpFleetStrip({
  fleet,
  commsFrequency,
  isAdmin,
  busyAgentId,
  onSelectAgent,
  onTogglePause,
}: {
  fleet: AgentFleetStatus[]
  commsFrequency: CommsFrequency
  isAdmin: boolean
  busyAgentId: string | null
  onSelectAgent: (ag: AgentFleetStatus) => void
  onTogglePause: (ag: AgentFleetStatus) => void
}) {
  return (
    <section className="ct-panel ct-fleet" aria-label="MCP Agent Fleet">
      <div className="ct-panel-head">
        <div className="ct-panel-title-row">
          <span className="ct-zone-label">Z4B · MCP AGENT FLEET</span>
          <span className="ct-count ct-mono">{fleet.length} connected</span>
        </div>
        {isAdmin && (
          <button type="button" className="ct-btn-ghost ct-btn-xs" onClick={() => go('admin')}>
            Manage Fleet
          </button>
        )}
      </div>

      <div className="ct-fleet-grid">
        {fleet.map((ag) => {
          const onFreq = commsFrequency.kind === 'directed' && commsFrequency.agentMemberId === ag.memberId
          const busy = busyAgentId === ag.memberId
          return (
            <div
              key={ag.memberId}
              className={`ct-agent-card ct-agent-${ag.state}${onFreq ? ' is-on-freq' : ''}`}
              onClick={() => onSelectAgent(ag)}
            >
              <div className="ct-agent-top">
                <span className="ct-agent-name">✦ {ag.displayName}</span>
                {onFreq ? (
                  <span className="ct-on-freq-pill">In conversation</span>
                ) : (
                  <span className={`ct-agent-state ct-state-${ag.state}`}>
                    {ag.state === 'waiting_gate'
                      ? 'Waiting Gate'
                      : ag.state === 'working'
                        ? 'Working'
                        : ag.state === 'paused'
                          ? 'Paused'
                          : 'Idle'}
                  </span>
                )}
              </div>
              <div className="ct-agent-meta">
                <span className="ct-mono">@{ag.username}</span>
                <span>· {ag.roleLabel}</span>
              </div>
              <div className="ct-agent-work" title={ag.activeActionText ? formatSummaryTitle(ag.activeActionText) : undefined}>
                {ag.activeCardKey ? (
                  <>
                    <strong className="ct-mono">{ag.activeCardKey}</strong> {ag.activeActionText ? formatSummaryText(ag.activeActionText) : ag.activeCardTitle}
                  </>
                ) : (
                  <span className="ct-muted">Standing by on MCP</span>
                )}
              </div>
              <div className="ct-agent-actions">
                <button
                  type="button"
                  className="ct-btn-ghost ct-btn-xs"
                  onClick={(e) => {
                    e.stopPropagation()
                    if (ag.activeBoardId && ag.activeCardId) {
                      go(boardPath(ag.activeBoardId, `/c/${ag.activeCardId}`))
                    } else if (isAdmin) {
                      go('admin')
                    }
                  }}
                >
                  Inspect
                </button>
                {isAdmin && (
                  <button
                    type="button"
                    className="ct-btn-ghost ct-btn-xs"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation()
                      onTogglePause(ag)
                    }}
                  >
                    {ag.paused ? 'Resume' : 'Pause'}
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

/* ============================================================================
 * Zone 5 — Docked Live Comms Radio Bar (ATC Frequency)
 * ============================================================================ */

function LiveCommsDock({
  expanded,
  onToggleExpanded,
  frequency,
  onSelectFrequency,
  onCycleFrequency,
  agentFleet,
  sectors,
  voiceMode,
  onVoiceModeChange,
  transcript,
  readbackQueue,
  readbackGate,
  pttActive,
  pttPartial,
  micLevel,
  micUnavailable,
  textValue,
  onTextChange,
  onSubmitText,
  sending,
  inputRef,
  onPttDown,
  onPttUp,
  onReplay,
  canReplay,
  onApproveGate,
  onCancelGate,
  busyGateId,
  meInitials,
}: {
  expanded: boolean
  onToggleExpanded: () => void
  frequency: CommsFrequency
  onSelectFrequency: (f: CommsFrequency) => void
  onCycleFrequency: (delta: number) => void
  agentFleet: AgentFleetStatus[]
  sectors: BoardSectorSummary[]
  voiceMode: CommsVoiceMode
  onVoiceModeChange: (m: CommsVoiceMode) => void
  transcript: CommsTransmission[]
  readbackQueue: QueuedReadback[]
  readbackGate: ActiveReadbackGate | null
  pttActive: boolean
  pttPartial: string
  micLevel: number
  micUnavailable: boolean
  textValue: string
  onTextChange: (v: string) => void
  onSubmitText: () => void
  sending: boolean
  inputRef: RefObject<HTMLInputElement | null>
  onPttDown: () => void
  onPttUp: () => void
  onReplay: () => void
  canReplay: boolean
  onApproveGate: (p: AgentProposal) => void
  onCancelGate: () => void
  busyGateId: string | null
  meInitials: string
}) {
  const activeAgent =
    frequency.kind === 'directed' ? agentFleet.find((a) => a.memberId === frequency.agentMemberId) ?? null : null
  const activeSector =
    frequency.kind === 'sector' ? sectors.find((s) => s.id === frequency.boardId) ?? null : null

  const freqLabel =
    frequency.kind === 'directed'
      ? `@${activeAgent?.username ?? 'agent'}${activeAgent?.activeCardKey ? ` · ${activeAgent.activeCardKey}` : ''}`
      : frequency.kind === 'sector'
        ? `#${activeSector?.title ?? 'board'}`
        : 'Everyone'

  const stateLabel = pttActive ? 'TX' : readbackGate ? 'RX · CONFIRM' : transcript.length > 0 ? 'RX · STANDBY' : 'IDLE'

  const meterBars = useMemo(() => {
    const out: number[] = []
    for (let i = 0; i < 9; i++) {
      const thresh = (i + 1) / 9
      out.push(pttActive && micLevel >= thresh * 0.65 ? 1 : 0)
    }
    return out
  }, [pttActive, micLevel])

  const handleDockKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    // Tab and Shift+Tab retain the browser's normal focus navigation.
    if (e.key === 'Escape') {
      if (document.activeElement instanceof HTMLElement && e.currentTarget.contains(document.activeElement)) {
        document.activeElement.blur()
      }
      return
    }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    if (e.ctrlKey || e.metaKey || e.shiftKey) return
    const target = e.target
    const inSelector = target instanceof HTMLElement && Boolean(target.closest('.ct-freq-bar'))
    if (!e.altKey && !inSelector) return
    e.preventDefault()
    e.stopPropagation()
    onCycleFrequency(e.key === 'ArrowUp' ? -1 : 1)
  }

  return (
    <section
      className={`ct-comms-dock${expanded ? ' is-expanded' : ''}${readbackGate ? ' has-readback' : ''}${pttActive ? ' is-tx' : ''}`}
      aria-label="Live Comms Channel Dock"
      onKeyDown={handleDockKeyDown}
    >
      <div className="ct-comms-head">
        <button type="button" className="ct-comms-toggle" onClick={onToggleExpanded}>
          <span className="ct-zone-label">Z5 · LIVE COMMS</span>
          <span className={`ct-tx-lamp${pttActive ? ' is-tx' : ''}`}>{stateLabel}</span>
        </button>

        <div
          className="ct-freq-bar"
          role="group"
          aria-label="Active channel selector"
          aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
          title="Alt+↑/↓ switches channels"
        >
          <span className="ct-freq-caption ct-mono">CHANNEL</span>
          {agentFleet.slice(0, 3).map((ag) => {
            const active = frequency.kind === 'directed' && frequency.agentMemberId === ag.memberId
            return (
              <button
                key={ag.memberId}
                type="button"
                className={`ct-freq-pill${active ? ' is-active' : ''}`}
                onClick={() =>
                  onSelectFrequency({
                    kind: 'directed',
                    agentMemberId: ag.memberId,
                    cardId: ag.activeCardId ?? undefined,
                  })
                }
              >
                @{ag.username}
                {ag.activeCardKey ? ` · ${ag.activeCardKey}` : ''}
              </button>
            )
          })}
          {sectors.slice(0, 2).map((sec) => {
            const active = frequency.kind === 'sector' && frequency.boardId === sec.id
            return (
              <button
                key={sec.id}
                type="button"
                className={`ct-freq-pill${active ? ' is-active' : ''}`}
                onClick={() => onSelectFrequency({ kind: 'sector', boardId: sec.id })}
              >
                #{sec.title}
              </button>
            )
          })}
          <select
            className="ct-freq-select"
            aria-label="Active channel"
            title={freqLabel}
            value={
              frequency.kind === 'directed'
                ? 'agent:' + frequency.agentMemberId
                : frequency.kind === 'sector'
                  ? 'board:' + frequency.boardId
                  : 'all'
            }
            onChange={(e) => {
              const value = e.target.value
              if (value.startsWith('agent:')) {
                const ag = agentFleet.find((a) => a.memberId === value.slice(6))
                if (ag) onSelectFrequency({ kind: 'directed', agentMemberId: ag.memberId, cardId: ag.activeCardId ?? undefined })
              } else if (value.startsWith('board:')) {
                onSelectFrequency({ kind: 'sector', boardId: value.slice(6) })
              } else {
                onSelectFrequency({ kind: 'all' })
              }
            }}
          >
            <option value="all">Everyone</option>
            {agentFleet.length > 0 && (
              <optgroup label="Agents">
                {agentFleet.map((ag) => (
                  <option key={ag.memberId} value={'agent:' + ag.memberId}>
                    @{ag.username}
                    {ag.activeCardKey ? ' · ' + ag.activeCardKey : ''}
                  </option>
                ))}
              </optgroup>
            )}
            {sectors.length > 0 && (
              <optgroup label="Boards">
                {sectors.map((sec) => (
                  <option key={sec.id} value={'board:' + sec.id}>
                    #{sec.title}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <button
            type="button"
            className={`ct-freq-pill ct-freq-all${frequency.kind === 'all' ? ' is-active' : ''}`}
            onClick={() => onSelectFrequency({ kind: 'all' })}
          >
            Everyone
          </button>
        </div>

        <div className="ct-comms-controls">
          <div className="ct-meter" aria-hidden="true">
            {meterBars.map((lit, i) => (
              <span key={i} className={`ct-meter-bar${lit ? ' is-lit' : ''}`} />
            ))}
          </div>

          {/* Restrained audio mode toggle front and center in the dock header */}
          <div className="ct-voice-seg" role="group" aria-label="Voice confirmation mode">
            <button
              type="button"
              className={voiceMode === 'full' ? 'is-active' : ''}
              onClick={() => onVoiceModeChange('full')}
              title="Speak directed agent confirmations (M)"
            >
              Confirm all
            </button>
            <button
              type="button"
              className={voiceMode !== 'full' ? 'is-active' : ''}
              onClick={() => onVoiceModeChange('alert_only')}
              title="Speak only for approval gates and exceptions (M)"
            >
              Alert-only · M
            </button>
          </div>

          {readbackQueue.length > 0 && (
            <span className="ct-queue-pill ct-mono">{readbackQueue.length} queued</span>
          )}

          {canReplay && (
            <button type="button" className="ct-btn-ghost ct-btn-xs" onClick={onReplay} title="Replay last confirmation (R)">
              Replay [R]
            </button>
          )}

          {!micUnavailable ? (
            <button
              type="button"
              className={`ct-ptt-btn${pttActive ? ' is-tx' : ''}`}
              onPointerDown={(e) => {
                e.preventDefault()
                onPttDown()
              }}
              onPointerUp={() => onPttUp()}
              onPointerLeave={() => {
                if (pttActive) onPttUp()
              }}
              title="Hold V or Space (≥180ms) to transmit"
            >
              {pttActive ? 'Transmitting…' : 'Hold to talk · V'}
            </button>
          ) : (
            <button
              type="button"
              className="ct-btn-ghost ct-btn-sm"
              onClick={() => {
                if (!expanded) onToggleExpanded()
                setTimeout(() => inputRef.current?.focus(), 0)
              }}
              title="Type on active channel (T)"
            >
              Type on channel · T
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="ct-comms-body">
          <div className="ct-comms-left">
            <div className="ct-transcript" aria-live="polite">
              {transcript.slice(-3).map((tx) => (
                <div key={tx.id} className={`ct-tx-line ct-tx-${tx.direction}`}>
                  <span className="ct-tx-tag ct-mono">
                    {tx.direction === 'tx' ? `${meInitials} · YOU · TX` : `✦ ${tx.senderName.toUpperCase()} · CONFIRM`}
                  </span>
                  <span className="ct-tx-text" title={formatSummaryTitle(tx.transcript)}>{formatSummaryText(tx.transcript)}</span>
                </div>
              ))}
              {pttActive && (
                <div className="ct-tx-line ct-tx-tx">
                  <span className="ct-tx-tag ct-mono">{meInitials} · YOU · TX</span>
                  <span className="ct-tx-text">
                    {pttPartial || 'Listening on ' + freqLabel + '…'}
                    <span className="ct-caret" aria-hidden="true" />
                  </span>
                </div>
              )}
              {readbackQueue.length > 0 && (
                <div className="ct-tx-queued ct-mono">
                  QUEUED · {readbackQueue.length} — {readbackQueue.map((q) => `${q.agentName}: ${q.text.slice(0, 48)}`).join(' | ')}
                </div>
              )}
            </div>

            <form
              className="ct-comms-input-row"
              onSubmit={(e) => {
                e.preventDefault()
                onSubmitText()
              }}
            >
              <span className="ct-comms-freq-inline ct-mono">{freqLabel}</span>
              <input
                ref={inputRef}
                type="text"
                className="ct-comms-input"
                value={textValue}
                onChange={(e) => onTextChange(e.target.value)}
                placeholder={`Transmit on ${freqLabel}… (Press T to focus, Enter to send)`}
                aria-label="Typed channel message"
                disabled={sending}
              />
              <button type="submit" className="ct-btn-accent ct-btn-sm" disabled={sending || !textValue.trim()}>
                {sending ? 'Sending…' : 'Transmit'}
              </button>
            </form>
          </div>

          {readbackGate && (
            <aside className="ct-readback-gate" aria-live="assertive" aria-label="Confirm intent">
              <div className="ct-readback-head">
                <span className="ct-readback-title">CONFIRM INTENT</span>
                <span className="ct-gate-type" title={readbackGate.intent}>{formatFieldLabel(readbackGate.intent)}</span>
              </div>
              <div className="ct-readback-content" tabIndex={0} role="region" aria-label="Confirmation details">
                <div className="ct-readback-summary" title={formatSummaryTitle(readbackGate.proposal.summary)}>
                  <strong>✦ {readbackGate.agentName}:</strong> {formatSummaryText(readbackGate.proposal.summary)}
                </div>
                <DiffPreview before={readbackGate.proposal.before} after={readbackGate.proposal.after} compact />
              </div>
              <div className="ct-readback-foot">
                <div className="ct-gate-actions">
                  <button
                    type="button"
                    className="ct-btn-accent ct-btn-sm"
                    disabled={busyGateId === readbackGate.proposal.id}
                    onClick={() => onApproveGate(readbackGate.proposal)}
                  >
                    Approve [A]
                  </button>
                  <button
                    type="button"
                    className="ct-btn-ghost ct-btn-sm"
                    disabled={busyGateId === readbackGate.proposal.id}
                    onClick={onCancelGate}
                  >
                    Cancel [Esc]
                  </button>
                </div>
                <span className="ct-readback-note">Nothing changes until you approve.</span>
              </div>
            </aside>
          )}
        </div>
      )}
    </section>
  )
}

/* ============================================================================
 * Card Quick-Peek Drawer (Space tap)
 * ============================================================================ */

function QuickPeekDrawer({ cardId, onClose }: { cardId: string; onClose: () => void }) {
  const [detail, setDetail] = useState<CardDetail | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let active = true
    setLoading(true)
    api<CardDetail>(`api/cards/${cardId}`)
      .then((res) => {
        if (active) {
          setDetail(res)
          setLoading(false)
        }
      })
      .catch(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [cardId])

  return (
    <Dialog title={detail ? detail.title : 'Card Quick-Peek'} onClose={onClose}>
      {loading ? (
        <p className="muted">Loading card…</p>
      ) : !detail ? (
        <p className="muted">Could not load card details.</p>
      ) : (
        <div className="ct-quick-peek">
          <div className="ct-qp-meta">
            <span>{detail.board.title}</span>
            <span>· {detail.list.title}</span>
            {detail.dueAt && (
              <span>
                · Due <RelativeTime value={detail.dueAt} />
              </span>
            )}
          </div>
          {detail.description && <p className="ct-qp-desc">{detail.description}</p>}
          {detail.comments.length > 0 && (
            <div className="ct-qp-comments">
              <div className="ct-zone-label">LATEST COMMENTS</div>
              {detail.comments.slice(-3).map((c) => (
                <div key={c.id} className="ct-qp-comment">
                  <strong>{c.authorName ?? memberName(c.memberId)}</strong>: {c.body}
                </div>
              ))}
            </div>
          )}
          <div className="ct-qp-actions">
            <button
              type="button"
              className="ct-btn-accent ct-btn-sm"
              onClick={() => {
                onClose()
                go(boardPath(detail.boardId, `/c/${detail.id}`))
              }}
            >
              Open Full Card
            </button>
            <button type="button" className="ct-btn-ghost ct-btn-sm" onClick={onClose}>
              Close [Esc]
            </button>
          </div>
        </div>
      )}
    </Dialog>
  )
}

/* ============================================================================
 * Templates & Archived Boards Drawer
 * ============================================================================ */

function TemplatesArchivedDrawer({
  templates,
  archived,
  renderTile,
  onClose,
}: {
  templates: BoardSummary[]
  archived: BoardSummary[]
  renderTile: (board: BoardSummary) => ReactNode
  onClose: () => void
}) {
  return (
    <Dialog title="Templates & Archived Boards" onClose={onClose} wide>
      <div className="ct-drawer-sections">
        {templates.length > 0 && (
          <section>
            <h3 className="section-title">Templates</h3>
            <div className="board-grid">{templates.map((b) => renderTile(b))}</div>
          </section>
        )}
        {archived.length > 0 && (
          <section>
            <h3 className="section-title">Archived Boards</h3>
            <div className="board-grid">{archived.map((b) => renderTile(b))}</div>
          </section>
        )}
        {templates.length === 0 && archived.length === 0 && (
          <p className="muted">No templates or archived boards yet.</p>
        )}
      </div>
    </Dialog>
  )
}
