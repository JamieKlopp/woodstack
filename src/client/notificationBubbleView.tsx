import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type { Member, Notification } from '../shared/types'
import { api } from './api'
import { boardPath, go } from './route'
import { EMPTY_MEMBERS, useStore } from './store'
import { Avatar } from './ui'
import {
  NOTIFICATION_EVENT,
  NOTIFICATIONS_OPEN_EVENT,
  bubbleExpired,
  bubbleText,
  claimBubble,
  createBubbleTimer,
  isForeground,
  pushBubble,
  updateBubbleTimer,
  type BubbleTimer,
  type LiveNotificationEvent,
} from './notificationBubbles'

const THEME_VARS = ['--card', '--ink', '--ink-soft', '--line', '--line-strong', '--shadow', '--accent-soft', '--brand-yellow', '--th-accent', '--paper-2']
const SEEN_KEY = 'waypoint-seen-notifications'

function loadSeen(memberId: string): Set<string> {
  try {
    const raw = sessionStorage.getItem(SEEN_KEY + ':' + memberId)
    const list = raw ? (JSON.parse(raw) as unknown) : []
    return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

function saveSeen(memberId: string, seen: Set<string>) {
  try {
    sessionStorage.setItem(SEEN_KEY + ':' + memberId, JSON.stringify([...seen].slice(-300)))
  } catch {
    /* storage unavailable */
  }
}

function themeVarsFrom(anchor: HTMLElement | null): CSSProperties {
  if (!anchor) return {}
  const computed = getComputedStyle(anchor)
  const style: Record<string, string> = {}
  for (const name of THEME_VARS) {
    const value = computed.getPropertyValue(name).trim()
    if (value) style[name] = value
  }
  return style as CSSProperties
}

interface Bubble {
  id: string
  note: Notification
}

/**
 * Stacked popup bubbles under the top-bar notification button. Each bubble's
 * auto-dismiss countdown only runs while the tab is visible, the window is
 * focused, and the pointer is not resting on that bubble.
 */
export function NotificationBubbles({ anchorRef }: { anchorRef: { current: HTMLElement | null } }) {
  const meId = useStore((s) => s.session?.me?.id ?? null)
  const members = useStore((s) => s.session?.members) ?? EMPTY_MEMBERS
  const [bubbles, setBubbles] = useState<Bubble[]>([])
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null)
  const [theme, setTheme] = useState<CSSProperties>({})
  const timers = useRef(new Map<string, BubbleTimer>())
  const hovered = useRef(new Set<string>())
  const seen = useRef<{ memberId: string | null; ids: Set<string> }>({ memberId: null, ids: new Set() })
  const bubblesRef = useRef<Bubble[]>([])
  bubblesRef.current = bubbles

  const foreground = () => isForeground({ visible: document.visibilityState === 'visible', focused: document.hasFocus() })

  // Live notification events from the SSE stream (relayed by the store).
  useEffect(() => {
    if (!meId) {
      setBubbles([])
      return
    }
    if (seen.current.memberId !== meId) seen.current = { memberId: meId, ids: loadSeen(meId) }
    let cancelled = false
    const onEvent = (raw: Event) => {
      const detail = (raw as CustomEvent<LiveNotificationEvent>).detail
      const id = claimBubble(detail ?? {}, seen.current.ids)
      if (!id) return
      saveSeen(meId, seen.current.ids)
      void api<{ notifications: Notification[] }>('api/notifications')
        .then((data) => {
          if (cancelled) return
          const note = data.notifications.find((n) => n.id === id)
          if (!note) return
          // The drawer is already open: the notification is visible there, so no bubble.
          const anchor = anchorRef.current
          if (anchor?.querySelector('button[aria-expanded="true"]')) return
          const now = performance.now()
          timers.current.set(id, createBubbleTimer(undefined, now, foreground() && !hovered.current.has(id)))
          setBubbles((stack) => {
            const next = pushBubble(stack, { id, note })
            const kept = new Set(next.map((b) => b.id))
            for (const key of [...timers.current.keys()]) if (!kept.has(key)) timers.current.delete(key)
            return next
          })
        })
        .catch(() => {})
    }
    const onOpen = () => {
      timers.current.clear()
      hovered.current.clear()
      setBubbles([])
    }
    window.addEventListener(NOTIFICATION_EVENT, onEvent)
    window.addEventListener(NOTIFICATIONS_OPEN_EVENT, onOpen)
    return () => {
      cancelled = true
      window.removeEventListener(NOTIFICATION_EVENT, onEvent)
      window.removeEventListener(NOTIFICATIONS_OPEN_EVENT, onOpen)
    }
  }, [meId, anchorRef])

  // Foreground-only countdown.
  useEffect(() => {
    if (bubbles.length === 0) return
    const sync = () => {
      const now = performance.now()
      const fg = foreground()
      const expired: string[] = []
      for (const b of bubblesRef.current) {
        const timer = timers.current.get(b.id)
        if (!timer) continue
        const next = updateBubbleTimer(timer, now, fg && !hovered.current.has(b.id))
        timers.current.set(b.id, next)
        if (bubbleExpired(next, now)) expired.push(b.id)
      }
      if (expired.length) {
        for (const id of expired) timers.current.delete(id)
        setBubbles((stack) => stack.filter((b) => !expired.includes(b.id)))
      }
    }
    const tick = window.setInterval(sync, 200)
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('focus', sync)
    window.addEventListener('blur', sync)
    return () => {
      window.clearInterval(tick)
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('focus', sync)
      window.removeEventListener('blur', sync)
    }
  }, [bubbles.length])

  // Anchor the stack under the notification button.
  useLayoutEffect(() => {
    if (bubbles.length === 0) return
    const place = () => {
      const anchor = anchorRef.current
      if (!anchor) return
      const r = anchor.getBoundingClientRect()
      setPos({ top: Math.round(r.bottom + 8), right: Math.max(8, Math.round(window.innerWidth - r.right)) })
      setTheme(themeVarsFrom(anchor))
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [bubbles.length, anchorRef])

  const dismiss = (id: string) => {
    timers.current.delete(id)
    hovered.current.delete(id)
    setBubbles((stack) => stack.filter((b) => b.id !== id))
  }

  const setHover = (id: string, on: boolean) => {
    const now = performance.now()
    const timer = timers.current.get(id)
    if (on) hovered.current.add(id)
    else hovered.current.delete(id)
    if (timer) timers.current.set(id, updateBubbleTimer(timer, now, foreground() && !hovered.current.has(id)))
  }

  async function openBubble(bubble: Bubble) {
    dismiss(bubble.id)
    const note = bubble.note
    try {
      await api('api/notifications/read', { method: 'POST', body: JSON.stringify({ ids: [note.id] }) })
      const state = useStore.getState()
      await Promise.all([state.loadNotifications(), state.loadSession()])
    } catch {
      /* still navigate */
    }
    if (note.boardId && note.cardId) go(boardPath(note.boardId, '/c/' + encodeURIComponent(note.cardId)))
    else if (note.boardId) go(boardPath(note.boardId))
  }

  if (bubbles.length === 0 || !pos || typeof document === 'undefined') return null
  return createPortal(
    <div className="notif-bubbles" style={{ ...theme, top: pos.top, right: pos.right }} aria-live="polite" data-notif-bubbles="">
      {bubbles.map((bubble) => {
        const actor: Member | undefined = bubble.note.actorId ? members.find((m) => m.id === bubble.note.actorId) : undefined
        const text = bubbleText(bubble.note, actor?.displayName ?? null)
        return (
          <div
            key={bubble.id}
            className="notif-bubble"
            data-notification-id={bubble.id}
            onPointerEnter={(e) => {
              if (e.pointerType !== 'touch') setHover(bubble.id, true)
            }}
            onPointerLeave={() => setHover(bubble.id, false)}
          >
            <button type="button" className="notif-bubble-main" onClick={() => void openBubble(bubble)} title="Open">
              {actor ? (
                <Avatar person={actor} size={32} />
              ) : (
                <span className="notif-bubble-icon" aria-hidden="true">
                  <BellIcon size={18} />
                </span>
              )}
              <span className="notif-bubble-text">{text}</span>
            </button>
            <button type="button" className="notif-bubble-close" aria-label="Dismiss notification" title="Dismiss" onClick={() => dismiss(bubble.id)}>
              ×
            </button>
          </div>
        )
      })}
    </div>,
    document.body,
  )
}

export function BellIcon({ size = 20 }: { size?: number }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z" />
      <path d="M10 20.5a2 2 0 0 0 4 0" />
    </svg>
  )
}
