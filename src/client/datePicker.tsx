import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { ApiError } from './api'
import { useStore, type Toast } from './store'
import './datePicker.css'
import {
  bindDateToast,
  readDateTarget,
  sameInstant,
  saveTargetDates,
  targetKey,
  type DatePatch,
  type DateSaveResult,
  type DateTarget,
  type DateValues,
} from './datePickerSave'
import {
  addDays,
  addMonths,
  buildLocal,
  clockForField,
  clockInputValue,
  compareInstants,
  dayDiff,
  defaultClock,
  formatAccessibleDate,
  formatClock,
  formatDayLong,
  formatFieldValue,
  formatShort,
  monthWeeks,
  parseClockInput,
  parseDayParts,
  parseTypedDate,
  quickPickDay,
  rangeSummary,
  readStored,
  todayKey,
  weekday,
  zoneName,
  type Clock,
  type DateEndpoint,
} from './datePickerLogic'

export type { DateEndpoint, DatePatch }

type Kind = 'set' | 'clear' | 'milestone' | 'both'

interface Attempt {
  field: DateEndpoint
  kind: Kind
  patch: DatePatch
  baseline: DateValues
  typed?: string
  label?: string
}

interface Recovery {
  attempt: Attempt
  type: 'failed' | 'concurrent'
  message: string
  offline?: boolean
  retryable: boolean
  latest?: DateValues
}

interface Conflict {
  message: string
  detail: string
  day: string
  attempted: string
}

interface Operation {
  pending: DatePatch | null
  slow: boolean
}

const operations = new Map<string, Operation>()
const operationListeners = new Set<() => void>()
const IDLE: Operation = { pending: null, slow: false }

function setOperation(key: string, op: Operation | null) {
  if (op) operations.set(key, op)
  else operations.delete(key)
  for (const listener of operationListeners) listener()
}

function subscribeOperations(listener: () => void) {
  operationListeners.add(listener)
  return () => {
    operationListeners.delete(listener)
  }
}

interface MountedField {
  field: DateEndpoint
  group: string
  element: () => HTMLElement | null
  reopen: (recovery: Recovery) => boolean
}
const mounted = new Map<string, Set<MountedField>>()

function registerMounted(group: string, item: MountedField) {
  let set = mounted.get(group)
  if (!set) {
    set = new Set()
    mounted.set(group, set)
  }
  set.add(item)
  return () => {
    set!.delete(item)
    if (set!.size === 0 && mounted.get(group) === set) mounted.delete(group)
  }
}

function findMounted(group: string, field: DateEndpoint): MountedField | undefined {
  return [...(mounted.get(group) ?? [])].find((item) => item.field === field)
}

function isSheetView() {
  if (typeof window === 'undefined') return false
  return window.innerWidth < 768 || (window.innerHeight < 500 && window.matchMedia('(pointer: coarse)').matches)
}

function useSheetLayout() {
  const [sheet, setSheet] = useState(isSheetView)
  useEffect(() => {
    const update = () => setSheet(isSheetView())
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  return sheet
}

type RGB = [number, number, number]

function toRgb(color: string): { rgb: RGB; a: number } {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return { rgb: [0, 0, 0], a: 1 }
  ctx.fillStyle = color.trim() || 'transparent'
  ctx.fillRect(0, 0, 1, 1)
  const data = ctx.getImageData(0, 0, 1, 1).data
  return { rgb: [data[0], data[1], data[2]], a: data[3] / 255 }
}

function blend(top: string, bottom: RGB): RGB {
  const c = toRgb(top)
  return c.rgb.map((v, i) => Math.round(v * c.a + bottom[i] * (1 - c.a))) as RGB
}

function luminance(c: RGB) {
  const v = c.map((x) => {
    const s = x / 255
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]
}

function contrast(a: RGB, b: RGB) {
  const x = luminance(a)
  const y = luminance(b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

function css(c: RGB) {
  return 'rgb(' + c.join(', ') + ')'
}

/** Move a color toward the nearest theme text color until it is readable on every background. */
function readable(color: string, backgrounds: RGB[], fallbacks: RGB[], min = 4.5): string {
  const start = blend(color, backgrounds[0])
  const score = (c: RGB) => Math.min(...backgrounds.map((bg) => contrast(c, bg)))
  if (score(start) >= min) return color
  for (let step = 1; step <= 20; step++) {
    for (const target of fallbacks) {
      const mixed = start.map((v, i) => Math.round(v + ((target[i] - v) * step) / 20)) as RGB
      if (score(mixed) >= min) return css(mixed)
    }
  }
  return css([...fallbacks].sort((a, b) => score(b) - score(a))[0])
}

function copyTheme(layer: HTMLElement, from: HTMLElement | null) {
  const source =
    from?.closest<HTMLElement>('[data-theme]') ??
    document.querySelector<HTMLElement>('.board-page[data-theme], .app[data-theme]') ??
    document.documentElement
  for (const name of ['data-theme', 'data-theme-dark', 'data-theme-kind']) {
    const value = source.getAttribute(name)
    if (value) layer.setAttribute(name, value)
    else layer.removeAttribute(name)
  }
  const root = document.documentElement
  for (const name of ['data-accent', 'data-accent-ui']) {
    const value = source.getAttribute(name) ?? root.getAttribute(name)
    if (value) layer.setAttribute(name, value)
    else layer.removeAttribute(name)
  }
  layer.style.cssText = source.getAttribute('style') ?? ''
  const s = getComputedStyle(source)
  const r = getComputedStyle(root)
  const get = (name: string, fallback = '') => s.getPropertyValue(name).trim() || r.getPropertyValue(name).trim() || fallback
  const white = get('--brand-white', '#ffffff')
  const black = get('--brand-black', '#111318')
  const surface = blend(get('--card', white), toRgb(white).rgb)
  const dark = s.colorScheme === 'dark' || luminance(surface) < 0.2
  layer.classList.toggle('is-dark', dark)

  const accentUi = (source.getAttribute('data-accent-ui') ?? root.getAttribute('data-accent-ui')) === 'on'
  const theme = source.getAttribute('data-theme')
  const curated = !accentUi && !!theme && theme !== 'default'
  let accent: string
  let ink: string
  let accentText: string
  let range: string
  if (curated) {
    accent = get('--accent', get('--btn-accent'))
    ink = get('--on-accent', get('--btn-accent-ink'))
    accentText = get('--th-link', accent)
    range = get('--accent-soft', accent)
  } else if (dark) {
    accent = get('--btn-accent-dark')
    ink = get('--btn-accent-ink-dark')
    accentText = get('--accent-text-dark')
    range = get('--accent-tint-dark')
  } else {
    accent = get('--btn-accent')
    ink = get('--btn-accent-ink')
    accentText = get('--accent-text')
    range = get('--accent-tint')
  }
  const text = blend(get('--ink', black), surface)
  const extremes = [text, blend(white, surface), blend(black, surface)]
  const accentRgb = blend(accent, surface)
  const rangeRgb = blend(range, surface)
  const buttonInk = readable(ink, [accentRgb], [blend(white, surface), blend(black, surface)])
  // Keep the range light enough for the theme's normal text.
  let band = rangeRgb
  if (contrast(text, band) < 4.5) {
    for (let i = 1; i <= 10; i++) {
      band = rangeRgb.map((v, j) => Math.round(v + ((surface[j] - v) * i) / 10)) as RGB
      if (contrast(text, band) >= 4.5) break
    }
  }
  const set = (name: string, value: string) => layer.style.setProperty(name, value)
  set('--dp-surface', css(surface))
  set('--dp-text', readable(css(text), [surface, band], extremes))
  set('--dp-muted', readable(get('--ink-soft', css(text)), [surface], extremes))
  set('--dp-line', get('--line'))
  set('--dp-accent', css(accentRgb))
  set('--dp-accent-ink', buttonInk)
  set('--dp-accent-text', readable(accentText, [surface, band], extremes))
  set('--dp-danger', readable(get('--danger', css(text)), [surface], extremes))
  set('--dp-range', css(band))
  set('--dp-shadow', get('--shadow', '0 8px 24px rgba(0, 0, 0, 0.1)'))
  layer.style.colorScheme = dark ? 'dark' : 'light'
  const android = /Android/i.test(navigator.userAgent) || root.classList.contains('native-android')
  layer.classList.toggle('is-android', android)
}

export interface DatePickerFieldProps {
  field: DateEndpoint
  group: string
  startAt: string | null
  dueAt: string | null
  dueComplete?: boolean
  isMilestone?: boolean
  cardTitle: string
  canEdit: boolean
  compact?: boolean
  showTime?: boolean
  includeTitle?: boolean
  draft?: boolean
  suggestedDay?: string | null
  otherSuggestedDay?: string | null
  testId?: string
  target?: DateTarget
  save?: (patch: DatePatch) => Promise<DateSaveResult | void>
}

function instant(value: string): string {
  const stored = readStored(value)
  if (stored.bare && stored.day) {
    // The server stores a bare date as UTC midnight.
    return value + 'T00:00:00.000Z'
  }
  return value
}

function isInverted(startAt: string | null | undefined, dueAt: string | null | undefined): boolean {
  if (!startAt || !dueAt || !readStored(startAt).day || !readStored(dueAt).day) return false
  return compareInstants(instant(startAt), instant(dueAt)) > 0
}

function describeInstant(value: string): string {
  const stored = readStored(value)
  if (!stored.day) return 'No date'
  return formatShort(stored.day) + ', ' + formatClock(stored.clock ?? defaultClock('due'))
}

function withYear(day: string): string {
  const p = parseDayParts(day)
  if (!p) return day
  return new Date(p.year, p.month - 1, p.date).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

function toastLabel(attempt: Attempt, moved: number): string {
  const field = attempt.field
  const name = field === 'due' ? 'Due' : 'Start'
  if (moved > 0) {
    const prefix =
      attempt.kind === 'clear'
        ? name + ' date cleared.'
        : attempt.kind === 'both' || attempt.kind === 'milestone'
          ? 'Dates updated.'
          : name + ' date updated.'
    return prefix + ' ' + moved + (moved === 1 ? ' other card moved.' : ' other cards moved.')
  }
  if (attempt.kind === 'clear') return name + ' date cleared'
  if (attempt.kind === 'both' || attempt.kind === 'milestone') return 'Dates updated'
  const stored = readStored(field === 'start' ? attempt.patch.startAt : attempt.patch.dueAt)
  return name + ' date set to ' + (stored.day ? formatShort(stored.day, true) : '')
}

function conflictFor(field: DateEndpoint, iso: string, values: DateValues): Conflict | null {
  const startAt = field === 'start' ? iso : values.startAt
  const dueAt = field === 'due' ? iso : values.dueAt
  if (!isInverted(startAt, dueAt)) return null
  const otherRaw = field === 'due' ? values.startAt! : values.dueAt!
  const other = readStored(otherRaw)
  const chosen = readStored(iso)
  const same = other.day === chosen.day
  const message = same
    ? field === 'due'
      ? "Due time can't be before the start time."
      : "Start time can't be after the due time."
    : field === 'due'
      ? "Due date can't be before the start date."
      : "Start date can't be after the due date."
  const detail = same
    ? (field === 'due' ? 'Start: ' : 'Due: ') + describeInstant(otherRaw) + '.'
    : (field === 'due' ? 'This card starts ' : 'This card is due ') +
      formatShort(other.day!, true) +
      ' at ' +
      formatClock(other.clock ?? defaultClock(field === 'due' ? 'start' : 'due')) +
      '.'
  return { message, detail, day: chosen.day!, attempted: iso }
}

function resolution(field: DateEndpoint, conflict: Conflict, values: DateValues, both: boolean): DatePatch {
  const otherField: DateEndpoint = field === 'start' ? 'due' : 'start'
  const other = readStored(otherField === 'start' ? values.startAt : values.dueAt)
  const active = readStored(field === 'start' ? values.startAt : values.dueAt)
  const delta = both && active.day ? dayDiff(active.day, conflict.day) : 0
  const day = both ? addDays(other.day ?? conflict.day, delta) : conflict.day
  const built = buildLocal(day, other.clock ?? defaultClock(otherField))
  let otherIso = built.ok ? built.iso : conflict.attempted
  const start = field === 'start' ? conflict.attempted : otherIso
  const due = field === 'due' ? conflict.attempted : otherIso
  if (compareInstants(start, due) > 0) otherIso = conflict.attempted
  return field === 'start'
    ? { startAt: conflict.attempted, dueAt: otherIso }
    : { startAt: otherIso, dueAt: conflict.attempted }
}

function changed(a: DateValues, b: DateValues) {
  return !sameInstant(a.startAt, b.startAt) || !sameInstant(a.dueAt, b.dueAt)
}

function operationKey(props: DatePickerFieldProps) {
  return props.target ? targetKey(props.target) : props.group
}

interface Context {
  props: DatePickerFieldProps
  key: string
}

/** Save independently of the dialog, which closes as soon as a day is chosen. */
async function commit(ctx: Context, attempt: Attempt, force = false): Promise<void> {
  const { props, key } = ctx
  const store = useStore.getState()
  if (operations.has(key)) return
  if (!props.canEdit) {
    store.showToast({ text: "You can't change dates on this card." })
    return
  }
  if (props.draft) {
    await props.save?.(attempt.patch)
    return
  }

  setOperation(key, { pending: attempt.patch, slow: false })
  const slowTimer = window.setTimeout(() => {
    const op = operations.get(key)
    if (op) setOperation(key, { ...op, slow: true })
  }, 1000)

  const recover = (recovery: Recovery, originalField?: DateEndpoint) => {
    const candidates = [findMounted(props.group, attempt.field), originalField ? findMounted(props.group, originalField) : undefined, ...(mounted.get(props.group) ?? [])]
    for (const candidate of candidates) {
      if (candidate && candidate.reopen(recovery)) return true
    }
    return false
  }

  try {
    let latest: DateValues | null = null
    if (props.target && !force) {
      latest = await readDateTarget(props.target)
      if (changed(latest, attempt.baseline)) {
        window.clearTimeout(slowTimer)
        setOperation(key, null)
        const shown = recover({
          attempt,
          type: 'concurrent',
          message: 'These dates changed while you were editing.',
          retryable: true,
          latest,
        })
        if (!shown) useStore.getState().showToast({ text: 'These dates changed while you were editing.' })
        return
      }
    }

    let result: DateSaveResult | void
    if (props.target) {
      const baseline = { ...attempt.baseline, dueComplete: latest?.dueComplete ?? attempt.baseline.dueComplete }
      result = await saveTargetDates(props.target, attempt.patch, baseline)
    } else {
      result = await props.save?.(attempt.patch)
    }
    window.clearTimeout(slowTimer)
    setOperation(key, null)

    if (result && result.pendingApproval) {
      useStore.getState().showToast({ text: result.message || 'Sent for approval' })
      return
    }
    const toast: Toast = {
      text: toastLabel(attempt, result?.moved ?? 0),
      pauseOnInteraction: true,
      undo: result?.undo,
    }
    useStore.getState().showToast(toast)
    if (result) bindDateToast(result, toast)
  } catch (err) {
    window.clearTimeout(slowTimer)
    setOperation(key, null)
    const status = err instanceof ApiError ? err.status : -1
    if (status === 404) {
      useStore.getState().showToast({ text: err instanceof Error ? err.message : 'Card not found' })
      return
    }
    const offline = status === 0 || (typeof navigator !== 'undefined' && navigator.onLine === false)
    const forbidden = status === 403
    const message = forbidden ? "You can't change dates on this card." : "Couldn't save the date."
    const recovery: Recovery = { attempt, type: 'failed', message, offline, retryable: !forbidden }
    if (!recover(recovery)) {
      const text = message + (offline ? ' Not synced.' : '')
      const toast: Toast = {
        text,
        pauseOnInteraction: true,
        persistent: true,
        retry: forbidden ? undefined : async () => commit(ctx, attempt),
      }
      useStore.getState().showToast(toast)
    }
  }
}

function initialFocus(field: DateEndpoint, values: DateValues, props: DatePickerFieldProps, recovery?: Recovery | null): string {
  if (recovery) {
    const attempted = readStored(field === 'start' ? recovery.attempt.patch.startAt : recovery.attempt.patch.dueAt).day
    if (attempted) return attempted
  }
  const own = readStored(field === 'start' ? values.startAt : values.dueAt).day
  if (own) return own
  const suggested = field === 'start' ? (props.field === 'start' ? props.suggestedDay : props.otherSuggestedDay) : props.field === 'due' ? props.suggestedDay : props.otherSuggestedDay
  if (suggested && parseDayParts(suggested)) return suggested
  const other = readStored(field === 'start' ? values.dueAt : values.startAt).day
  return other ?? todayKey()
}

function suggestion(field: DateEndpoint, props: DatePickerFieldProps): string | null {
  return (field === props.field ? props.suggestedDay : props.otherSuggestedDay) ?? null
}

function consumeNextPointerSequence() {
  const names = ['mousedown', 'pointerup', 'mouseup', 'touchend', 'click', 'dblclick', 'contextmenu']
  const swallow = (event: Event) => {
    event.preventDefault()
    event.stopPropagation()
    event.stopImmediatePropagation()
    if (event.type === 'click') cleanup()
  }
  const cleanup = () => {
    window.clearTimeout(timer)
    for (const name of names) window.removeEventListener(name, swallow, true)
  }
  const timer = window.setTimeout(cleanup, 800)
  for (const name of names) window.addEventListener(name, swallow, { capture: true, passive: false })
}

function DatePickerDialog({
  props,
  dialogId,
  initialField,
  initialRecovery,
  keyboard,
  origin,
  onClose,
}: {
  props: DatePickerFieldProps
  dialogId: string
  initialField: DateEndpoint
  initialRecovery: Recovery | null
  keyboard: boolean
  origin: HTMLElement
  onClose: (field: DateEndpoint) => void
}) {
  const sheet = useSheetLayout()
  const dialogRef = useRef<HTMLDivElement>(null)
  const layerRef = useRef<HTMLDivElement>(null)
  const propsRef = useRef(props)
  propsRef.current = props

  const [field, setField] = useState<DateEndpoint>(initialField)
  const [values, setValues] = useState<DateValues>(() =>
    initialRecovery?.latest ?? { startAt: props.startAt, dueAt: props.dueAt, dueComplete: props.dueComplete },
  )
  const baseline = useRef<DateValues>(
    initialRecovery?.type === 'failed'
      ? initialRecovery.attempt.baseline
      : { startAt: props.startAt, dueAt: props.dueAt, dueComplete: props.dueComplete },
  )
  const [valuesSnapshot] = useState(() => values)
  const [focusDay, setFocusDay] = useState(() => initialFocus(initialField, valuesSnapshot, props, initialRecovery))
  const [monthDay, setMonthDay] = useState(focusDay)
  const [previewDay, setPreviewDay] = useState<string | null>(null)
  const [monthPicker, setMonthPicker] = useState(false)
  const [timeOpen, setTimeOpen] = useState(false)
  const [timeDraft, setTimeDraft] = useState<Clock | null>(null)
  const [timeInvalid, setTimeInvalid] = useState(false)
  const [dstDay, setDstDay] = useState<string | null>(null)
  const [typeOpen, setTypeOpen] = useState(!!initialRecovery?.attempt.typed)
  const [typed, setTyped] = useState(initialRecovery?.attempt.typed ?? '')
  const [typedError, setTypedError] = useState('')
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [switchNote, setSwitchNote] = useState('')
  const [recovery, setRecovery] = useState<Recovery | null>(initialRecovery)
  const [today, setToday] = useState(() => todayKey())
  const [zone, setZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  const closed = useRef(false)
  const swipe = useRef<{ id: number; x: number; y: number; dy: number } | null>(null)
  const typedRef = useRef<HTMLInputElement>(null)
  const key = operationKey(props)

  const { startAt, dueAt } = values
  const activeRaw = field === 'start' ? startAt : dueAt
  const otherRaw = field === 'start' ? dueAt : startAt
  const activeStored = readStored(activeRaw)
  const otherStored = readStored(otherRaw)

  const sameClock = (a: Clock | null, b: Clock | null) =>
    !!a && !!b && a.hour === b.hour && a.minute === b.minute && a.second === b.second && a.ms === b.ms
  const baseClock = clockForField(activeStored, field)
  const effectiveTimeChanged = timeInvalid || (timeDraft !== null && !sameClock(timeDraft, baseClock))
  const hasDraft = effectiveTimeChanged || (typeOpen && typed.trim() !== '') || recovery?.type === 'failed'

  const latest = useRef({ field, hasDraft, onClose })
  latest.current = { field, hasDraft, onClose }

  function close(returnField: DateEndpoint = latest.current.field) {
    if (closed.current) return
    closed.current = true
    latest.current.onClose(returnField)
  }

  // Live updates: refresh saved values shown in the picker unless the user has a draft.
  const liveStart = props.startAt
  const liveDue = props.dueAt
  const liveComplete = props.dueComplete
  const seenLive = useRef({ startAt: liveStart, dueAt: liveDue })
  useEffect(() => {
    const next = { startAt: liveStart, dueAt: liveDue, dueComplete: liveComplete }
    if (sameInstant(seenLive.current.startAt, liveStart) && sameInstant(seenLive.current.dueAt, liveDue)) return
    seenLive.current = { startAt: liveStart, dueAt: liveDue }
    if (!latest.current.hasDraft) setValues(next)
  }, [liveStart, liveDue, liveComplete])

  useEffect(() => {
    const refresh = () => {
      setToday(todayKey())
      const currentZone = Intl.DateTimeFormat().resolvedOptions().timeZone
      setZone(currentZone)
    }
    const timer = window.setInterval(refresh, 15_000)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    const online = () => {
      const p = propsRef.current
      if (!p.target) return
      void readDateTarget(p.target)
        .then((next) => {
          if (!closed.current && !latest.current.hasDraft) setValues(next)
        })
        .catch(() => {})
    }
    window.addEventListener('online', online)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('online', online)
    }
  }, [])

  useLayoutEffect(() => {
    const apply = () => {
      if (layerRef.current) copyTheme(layerRef.current, origin)
    }
    apply()
    const observer = new MutationObserver(apply)
    const source = origin.closest<HTMLElement>('[data-theme]')
    const options = { attributes: true, attributeFilter: ['data-theme', 'data-theme-dark', 'data-theme-kind', 'data-accent', 'data-accent-ui', 'style'] }
    observer.observe(document.documentElement, options)
    if (source && source !== document.documentElement) observer.observe(source, options)
    return () => observer.disconnect()
  }, [origin])

  useEffect(() => {
    document.body.setAttribute('data-date-picker-open', 'true')
    const body = document.body
    const html = document.documentElement
    const previous = body.style.overflow
    const previousHtml = html.style.overflow
    if (sheet) {
      body.style.overflow = 'hidden'
      html.style.overflow = 'hidden'
    }
    // On phones the card itself may be the scrolling container.
    const blockOutsideScroll = (event: Event) => {
      if (!sheet) return
      const target = event.target as Node | null
      if (target && dialogRef.current?.contains(target)) return
      event.preventDefault()
    }
    document.addEventListener('touchmove', blockOutsideScroll, { passive: false })
    document.addEventListener('wheel', blockOutsideScroll, { passive: false })
    return () => {
      document.body.removeAttribute('data-date-picker-open')
      body.style.overflow = previous
      html.style.overflow = previousHtml
      document.removeEventListener('touchmove', blockOutsideScroll)
      document.removeEventListener('wheel', blockOutsideScroll)
    }
  }, [sheet])

  useEffect(() => {
    const focusable = () =>
      [...(dialogRef.current?.querySelectorAll<HTMLElement>('button, input, select, [tabindex]') ?? [])].filter(
        (el) => !el.hasAttribute('disabled') && el.tabIndex !== -1 && el.getClientRects().length > 0,
      )

    const onCapture = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        close()
        return
      }
      if (event.key === 'Tab') {
        const nodes = focusable()
        if (nodes.length === 0) {
          event.preventDefault()
          dialogRef.current?.focus()
          return
        }
        const first = nodes[0]
        const last = nodes[nodes.length - 1]
        const active = document.activeElement
        if (!dialogRef.current?.contains(active) || active === dialogRef.current) {
          event.preventDefault()
          ;(event.shiftKey ? last : first).focus()
        } else if (event.shiftKey && active === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && active === last) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    // Mark picker keyboard events after React handles them; global shortcuts ignore marked events.
    const onBubble = (event: KeyboardEvent) => {
      if (dialogRef.current?.contains(event.target as Node)) event.stopImmediatePropagation()
    }
    const keepFocus = (event: FocusEvent) => {
      const target = event.target as Node | null
      if (dialogRef.current && target && !dialogRef.current.contains(target)) {
        const nodes = focusable()
        ;(nodes[0] ?? dialogRef.current).focus()
      }
    }
    window.addEventListener('keydown', onCapture, true)
    window.addEventListener('keydown', onBubble)
    document.addEventListener('focusin', keepFocus, true)
    return () => {
      window.removeEventListener('keydown', onCapture, true)
      window.removeEventListener('keydown', onBubble)
      document.removeEventListener('focusin', keepFocus, true)
    }
  }, [])

  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target || dialogRef.current?.contains(target)) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      consumeNextPointerSequence()
      close()
    }
    window.addEventListener('pointerdown', onPointer, true)
    return () => window.removeEventListener('pointerdown', onPointer, true)
  }, [])

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const place = () => {
      if (sheet) {
        dialog.style.top = ''
        dialog.style.left = ''
        dialog.style.width = ''
        dialog.style.maxHeight = ''
        const vv = window.visualViewport
        if (vv && vv.height < window.innerHeight - 40) {
          const bottom = Math.max(0, window.innerHeight - vv.height - vv.offsetTop)
          dialog.style.bottom = bottom + 'px'
          dialog.style.maxHeight = Math.max(200, vv.height - 12) + 'px'
        } else {
          dialog.style.bottom = ''
        }
        return
      }
      dialog.style.bottom = ''
      const rect = origin.getBoundingClientRect()
      const margin = 12
      const gap = 8
      const width = Math.min(368, window.innerWidth - margin * 2)
      dialog.style.width = width + 'px'
      dialog.style.maxHeight = 'none'
      const height = dialog.offsetHeight
      const below = window.innerHeight - rect.bottom - gap - margin
      const above = rect.top - gap - margin
      let top = rect.bottom + gap
      let left = rect.left
      if (left + width > window.innerWidth - margin) left = rect.right - width
      let maxHeight = window.innerHeight - margin * 2

      if (height <= below) {
        top = rect.bottom + gap
      } else if (height <= above) {
        top = rect.top - gap - height
      } else {
        const rightSpace = window.innerWidth - rect.right - gap - margin
        const leftSpace = rect.left - gap - margin
        if (rightSpace >= width || leftSpace >= width) {
          left = rightSpace >= width ? rect.right + gap : rect.left - gap - width
          top = Math.max(margin, Math.min(rect.top, window.innerHeight - margin - Math.min(height, maxHeight)))
        } else if (above > below) {
          maxHeight = Math.max(160, above)
          top = Math.max(margin, rect.top - gap - Math.min(height, maxHeight))
        } else {
          maxHeight = Math.max(160, below)
          top = rect.bottom + gap
        }
      }
      dialog.style.maxHeight = Math.min(maxHeight, window.innerHeight - margin * 2) + 'px'
      const visibleHeight = Math.min(height, maxHeight, window.innerHeight - margin * 2)
      left = Math.min(Math.max(margin, left), window.innerWidth - margin - width)
      top = Math.min(Math.max(margin, top), Math.max(margin, window.innerHeight - margin - visibleHeight))
      dialog.style.top = top + 'px'
      dialog.style.left = left + 'px'
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    window.visualViewport?.addEventListener('resize', place)
    window.visualViewport?.addEventListener('scroll', place)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      window.visualViewport?.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('scroll', place)
    }
  })

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const dayButton = dialog.querySelector<HTMLElement>('[data-day="' + focusDay + '"]')
    if (dayButton) dayButton.focus({ preventScroll: true })
    else dialog.focus({ preventScroll: true })
    // Focus once when opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const monthParts = parseDayParts(monthDay) ?? parseDayParts(todayKey())!
  const weeks = monthWeeks(monthParts.year, monthParts.month - 1)
  const sameMonth = (a: string, b: string) => a.slice(0, 7) === b.slice(0, 7)
  const rovingDay = sameMonth(focusDay, monthDay) ? focusDay : weeks.flat().find((d): d is string => !!d)!

  function moveFocus(next: string) {
    setFocusDay(next)
    setMonthDay(next)
    setPreviewDay(next)
    requestAnimationFrame(() => {
      dialogRef.current?.querySelector<HTMLElement>('[data-day="' + next + '"]')?.focus()
    })
  }

  function changeMonth(next: string) {
    setMonthDay(next)
    const p = parseDayParts(next)!
    const f = parseDayParts(focusDay)
    const last = new Date(p.year, p.month, 0).getDate()
    const day = Math.min(f?.date ?? 1, last)
    setFocusDay(String(p.year).padStart(4, '0') + '-' + String(p.month).padStart(2, '0') + '-' + String(day).padStart(2, '0'))
    setPreviewDay(null)
  }

  function changeMonthBy(delta: number) {
    changeMonth(addMonths(monthDay, delta))
  }

  function switchField(next: DateEndpoint) {
    if (next === field) return
    if (hasDraft) {
      setSwitchNote('Save or cancel your changes first.')
      return
    }
    setSwitchNote('')
    setConflict(null)
    setError('')
    setTimeOpen(false)
    setTimeDraft(null)
    setTimeInvalid(false)
    setTypeOpen(false)
    setTyped('')
    setTypedError('')
    setDstDay(null)
    setRecovery(null)
    setField(next)
    const day = initialFocus(next, values, props)
    setMonthDay(day)
    setFocusDay(day)
    setPreviewDay(null)
  }

  function clearErrors() {
    setError('')
    setSwitchNote('')
    setConflict(null)
  }

  function submit(kind: Kind, patch: DatePatch, typedAttempt?: string, useBaseline: DateValues = baseline.current, force = false) {
    if (!props.canEdit) {
      setError("You can't change dates on this card.")
      return
    }
    if (operations.has(key)) {
      setError('Saving…')
      return
    }
    close(field)
    void commit(
      { props: propsRef.current, key },
      {
        field,
        kind,
        patch,
        baseline: useBaseline,
        typed: typedAttempt,
      },
      force,
    )
  }

  async function chooseDay(day: string, clockOverride?: Clock, typedAttempt?: string) {
    clearErrors()
    if (timeInvalid && !clockOverride) {
      setError('Choose a valid time.')
      setTimeOpen(true)
      return
    }
    const currentZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (currentZone !== zone) setZone(currentZone)
    const clock = clockOverride ?? (effectiveTimeChanged && timeDraft ? timeDraft : clockForField(activeStored, field))
    const built = buildLocal(day, clock)
    if (!built.ok) {
      setError(
        built.reason === 'nonexistent'
          ? "That time doesn't exist on this day because clocks change. Choose another time."
          : 'Enter a date like Jan 8, 2027 or 2027-01-08.',
      )
      setTimeOpen(true)
      setDstDay(day)
      if (!timeDraft) setTimeDraft(clock)
      return
    }

    if (activeStored.day === day && !effectiveTimeChanged && !clockOverride) {
      close(field)
      return
    }
    if (activeStored.day === day && clockOverride && sameClock(clockOverride, baseClock) && !dstDay) {
      close(field)
      return
    }

    const iso = built.iso
    if (props.isMilestone) {
      submit('milestone', { startAt: iso, dueAt: iso }, typedAttempt)
      return
    }
    const found = conflictFor(field, iso, values)
    if (found) {
      setConflict(found)
      return
    }
    submit('set', field === 'start' ? { startAt: iso } : { dueAt: iso }, typedAttempt)
  }

  function onGridKey(event: React.KeyboardEvent) {
    const targetDay = (event.target as HTMLElement).closest<HTMLElement>('[data-day]')?.dataset.day ?? rovingDay
    let next: string | null = null
    switch (event.key) {
      case 'ArrowLeft': next = addDays(targetDay, -1); break
      case 'ArrowRight': next = addDays(targetDay, 1); break
      case 'ArrowUp': next = addDays(targetDay, -7); break
      case 'ArrowDown': next = addDays(targetDay, 7); break
      case 'Home': next = addDays(targetDay, -weekday(targetDay)); break
      case 'End': next = addDays(targetDay, 6 - weekday(targetDay)); break
      case 'PageUp': next = addMonths(targetDay, event.shiftKey ? -12 : -1); break
      case 'PageDown': next = addMonths(targetDay, event.shiftKey ? 12 : 1); break
      case 'Enter':
      case ' ':
        event.preventDefault()
        if (props.canEdit) void chooseDay(targetDay)
        return
      default:
        return
    }
    event.preventDefault()
    if (next) moveFocus(next)
  }

  function clearActive() {
    if (props.isMilestone) submit('clear', { startAt: null, dueAt: null })
    else submit('clear', field === 'start' ? { startAt: null } : { dueAt: null })
  }

  function saveTime() {
    if (timeInvalid) {
      setError('Choose a valid time.')
      return
    }
    const day = dstDay ?? activeStored.day
    if (!day) return
    void chooseDay(day, timeDraft ?? baseClock)
  }

  function validateTyped(showError: boolean) {
    const parsed = parseTypedDate(typed)
    if (!parsed.ok) {
      if (showError) setTypedError('Enter a date like Jan 8, 2027 or 2027-01-08.')
      return null
    }
    setTypedError('')
    return parsed.day
  }

  function saveTyped() {
    const day = validateTyped(true)
    if (day) void chooseDay(day, undefined, typed)
  }

  function retry() {
    if (!recovery) return
    const attempt = recovery.attempt
    close(field)
    void commit({ props: propsRef.current, key }, attempt)
  }

  function useMyDate() {
    if (!recovery?.latest) return
    const latestValues = recovery.latest
    const attempt = recovery.attempt
    baseline.current = latestValues
    setValues(latestValues)
    setRecovery(null)
    const patch = attempt.patch
    const nextStart = patch.startAt !== undefined ? patch.startAt : latestValues.startAt
    const nextDue = patch.dueAt !== undefined ? patch.dueAt : latestValues.dueAt
    if (!props.isMilestone && isInverted(nextStart, nextDue)) {
      const own = attempt.field === 'start' ? patch.startAt : patch.dueAt
      if (own) {
        const found = conflictFor(attempt.field, own, latestValues)
        if (found) {
          setConflict(found)
          return
        }
      }
      setError('The start date is after the due date. Change either date to fix it.')
      return
    }
    close(field)
    void commit({ props: propsRef.current, key }, { ...attempt, baseline: latestValues }, true)
  }

  function swipeStart(event: React.PointerEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).closest('button')) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    swipe.current = { id: event.pointerId, x: event.clientX, y: event.clientY, dy: 0 }
    event.currentTarget.setPointerCapture?.(event.pointerId)
    if (dialogRef.current) {
      dialogRef.current.style.animation = 'none'
      dialogRef.current.style.transition = 'none'
    }
  }

  function swipeMove(event: React.PointerEvent<HTMLDivElement>) {
    const s = swipe.current
    if (!s || s.id !== event.pointerId) return
    const dy = event.clientY - s.y
    const dx = event.clientX - s.x
    s.dy = Math.abs(dx) > Math.abs(dy) && dy < 20 ? 0 : Math.max(0, dy)
    if (dialogRef.current) dialogRef.current.style.transform = 'translateY(' + s.dy + 'px)'
  }

  function swipeEnd(event: React.PointerEvent<HTMLDivElement>, cancelled = false) {
    const s = swipe.current
    if (!s || s.id !== event.pointerId) return
    swipe.current = null
    const dy = event.clientY - s.y
    const dx = event.clientX - s.x
    if (dialogRef.current) {
      dialogRef.current.style.transform = ''
      dialogRef.current.style.transition = ''
    }
    if (!cancelled && dy >= 64 && dy > Math.abs(dx)) close()
  }

  const summaryValues = (() => {
    let start = startAt
    let due = dueAt
    if (previewDay) {
      const clock = timeDraft && effectiveTimeChanged && !timeInvalid ? timeDraft : clockForField(activeStored, field)
      const built = buildLocal(previewDay, clock)
      const preview = built.ok ? built.iso : previewDay
      if (props.isMilestone) {
        start = preview
        due = preview
      } else if (field === 'start') start = preview
      else due = preview
    }
    return { start, due }
  })()
  const summary = isInverted(summaryValues.start, summaryValues.due)
    ? 'The start date is after the due date.'
    : rangeSummary(summaryValues.start, summaryValues.due)

  const startDay = readStored(startAt).day
  const dueDay = readStored(dueAt).day
  const inverted = isInverted(startAt, dueAt)
  const displayClock = timeDraft ?? baseClock
  const typedPreview = typed.trim() ? parseTypedDate(typed) : null
  const monthTitle = new Date(monthParts.year, monthParts.month - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
  const canMoveBoth = !!(conflict && activeStored.day && activeStored.day !== conflict.day)
  const bothPatch = conflict && canMoveBoth ? resolution(field, conflict, values, true) : null
  const otherPatch = conflict ? resolution(field, conflict, values, false) : null
  const otherField: DateEndpoint = field === 'start' ? 'due' : 'start'
  const disabled = !props.canEdit
  const currentYear = new Date().getFullYear()
  const firstYear = Math.max(1, Math.min(currentYear - 100, monthParts.year - 10))
  const lastYear = Math.min(9999, Math.max(currentYear + 100, monthParts.year + 10))

  const stop = (event: React.SyntheticEvent) => event.stopPropagation()

  return createPortal(
    <div
      ref={layerRef}
      className={'date-picker-layer' + (sheet ? ' is-sheet' : '')}
      onMouseDown={stop}
      onMouseUp={stop}
      onClick={stop}
      onDoubleClick={stop}
      onPointerDown={stop}
      onPointerUp={stop}
      onTouchStart={stop}
      onTouchEnd={stop}
      onContextMenu={stop}
      onDragStart={stop}
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
    >
      {sheet && <div className="date-picker-scrim" aria-hidden="true" />}
      <div
        ref={dialogRef}
        className={'date-picker' + (sheet ? ' is-sheet' : '') + (keyboard ? ' no-animation' : '')}
        role="dialog"
        aria-modal="true"
        aria-label={field === 'due' ? 'Choose due date' : 'Choose start date'}
        id={dialogId}
        tabIndex={-1}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {sheet && (
          <div
            className="date-picker-swipe"
            data-testid="date-picker-swipe"
            onPointerDown={swipeStart}
            onPointerMove={swipeMove}
            onPointerUp={(event) => swipeEnd(event)}
            onPointerCancel={(event) => swipeEnd(event, true)}
          >
            <div className="date-picker-handle" aria-hidden="true" />
            <div className="date-picker-sheet-head">
              <div>
                <strong>{field === 'due' ? 'Due date' : 'Start date'}</strong>
                <div className="date-picker-card-name">{props.cardTitle}</div>
              </div>
              <button type="button" className="date-picker-close" onClick={() => close()}>Close</button>
            </div>
          </div>
        )}

        {disabled && <p className="date-picker-error" role="alert">You can't change dates on this card.</p>}

        {recovery && recovery.type === 'failed' && (
          <div className="date-picker-failure" role="alert">
            <p>
              <strong>{recovery.message}</strong>
              {recovery.offline && <span className="date-picker-unsynced"> Not synced</span>}
            </p>
            <p className="date-picker-attempt">
              {recovery.attempt.kind === 'clear'
                ? 'Not saved: clear ' + (recovery.attempt.field === 'due' ? 'due date' : 'start date')
                : 'Not saved: ' +
                  formatFieldValue(
                    recovery.attempt.field === 'start' ? recovery.attempt.patch.startAt : recovery.attempt.patch.dueAt,
                  )}
            </p>
            {recovery.retryable && !disabled && (
              <button type="button" className="date-picker-primary" onClick={retry}>Retry</button>
            )}
          </div>
        )}

        <fieldset className="date-picker-controls" disabled={disabled}>
          <div className="date-picker-ends" role="group" aria-label="Date field">
            {(['start', 'due'] as DateEndpoint[]).map((end) => {
              const value = end === 'start' ? startAt : dueAt
              const stored = readStored(value)
              return (
                <button
                  key={end}
                  type="button"
                  className={'date-picker-end' + (field === end ? ' is-active' : '')}
                  aria-pressed={field === end}
                  onClick={() => switchField(end)}
                >
                  <span>{end === 'start' ? 'Start' : 'Due'}</span>
                  <strong>{stored.day ? formatFieldValue(value) : 'No date'}</strong>
                </button>
              )
            })}
          </div>
          {switchNote && <p className="date-picker-note" role="status">{switchNote}</p>}
          {props.isMilestone && <p className="date-picker-note">This is a milestone. Start and due dates stay the same.</p>}
          {inverted && !conflict && <p className="date-picker-note" role="alert">The start date is after the due date. Change either date to fix it.</p>}
          {!activeStored.day && suggestion(field, props) && (
            <p className="date-picker-note">Suggested by Timeline. Choose a day to save it.</p>
          )}

          <div className="date-picker-quick">
            {([
              ['today', 'Today'],
              ['tomorrow', 'Tomorrow'],
              ['next-monday', 'Next Monday'],
            ] as const).map(([kind, label]) => {
              const day = quickPickDay(kind)
              return (
                <button
                  key={kind}
                  type="button"
                  aria-label={label + ', ' + formatDayLong(day)}
                  onClick={() => void chooseDay(quickPickDay(kind))}
                >
                  {label}
                </button>
              )
            })}
          </div>

          <div className="date-picker-monthbar">
            <button type="button" aria-label="Previous month" onClick={() => changeMonthBy(-1)}>‹</button>
            <span className="date-picker-month-live" aria-live="polite" aria-atomic="true">
              <button
                type="button"
                id={dialogId + '-month'}
                className="date-picker-month"
                aria-expanded={monthPicker}
                onClick={() => setMonthPicker((v) => !v)}
              >
                {monthTitle}
              </button>
            </span>
            <button type="button" aria-label="Next month" onClick={() => changeMonthBy(1)}>›</button>
          </div>

          {monthPicker ? (
            <div className="date-picker-jump">
              <label>
                Month
                <select
                  aria-label="Month"
                  value={monthParts.month - 1}
                  onChange={(event) => changeMonth(String(monthParts.year).padStart(4, '0') + '-' + String(Number(event.target.value) + 1).padStart(2, '0') + '-01')}
                >
                  {Array.from({ length: 12 }, (_, i) => (
                    <option key={i} value={i}>{new Date(2026, i, 1).toLocaleDateString(undefined, { month: 'long' })}</option>
                  ))}
                </select>
              </label>
              <label>
                Year
                <select
                  aria-label="Year"
                  value={monthParts.year}
                  onChange={(event) => changeMonth(String(event.target.value).padStart(4, '0') + '-' + String(monthParts.month).padStart(2, '0') + '-01')}
                >
                  {Array.from({ length: lastYear - firstYear + 1 }, (_, i) => firstYear + i).map((year) => (
                    <option key={year} value={year}>{year}</option>
                  ))}
                </select>
              </label>
              <button type="button" onClick={() => setMonthPicker(false)}>Back to calendar</button>
            </div>
          ) : (
            <table className="date-picker-grid" role="grid" aria-labelledby={dialogId + '-month'} aria-describedby={dialogId + '-keys'} onKeyDown={onGridKey}>
              <thead>
                <tr>
                  {Array.from({ length: 7 }, (_, i) => {
                    // January 7, 2024 was a Sunday.
                    const d = new Date(2024, 0, 7 + i)
                    return (
                      <th key={i} scope="col">
                        <abbr title={d.toLocaleDateString(undefined, { weekday: 'long' })} aria-hidden="true">
                          {d.toLocaleDateString(undefined, { weekday: 'short' })}
                        </abbr>
                        <span className="sr-only">{d.toLocaleDateString(undefined, { weekday: 'long' })}</span>
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {weeks.map((week, wi) => (
                  <tr key={wi}>
                    {week.map((day, di) => {
                      if (!day) return <td key={di} role="gridcell" />
                      const isStart = startDay === day
                      const isDue = dueDay === day
                      const activeDay = activeStored.day === day || (isStart && isDue)
                      const otherDay = otherStored.day === day
                      const between = !!(startDay && dueDay && !inverted && day > startDay && day < dueDay)
                      const inRange = !inverted && !!startDay && !!dueDay && startDay !== dueDay && day >= startDay && day <= dueDay
                      const prev = week[di - 1]
                      const following = week[di + 1]
                      const startsBand = inRange && (day === startDay || !prev)
                      const endsBand = inRange && (day === dueDay || !following || following > dueDay!)
                      const bits = [formatDayLong(day)]
                      if (day === today) bits.push('today')
                      if (isStart && isDue) bits.push('start date and due date')
                      else {
                        if (isStart) bits.push('start date')
                        if (isDue) bits.push('due date')
                      }
                      if (between) bits.push('between start and due dates')
                      const classes = [
                        'date-picker-day',
                        activeDay ? 'is-active' : '',
                        !activeDay && otherDay ? 'is-other' : '',
                        isStart && isDue ? 'is-both' : '',
                        day === today ? 'is-today' : '',
                      ].filter(Boolean).join(' ')
                      const cellClasses = [
                        inRange ? 'in-range' : '',
                        startsBand ? 'range-begin' : '',
                        endsBand ? 'range-finish' : '',
                      ].filter(Boolean).join(' ')
                      return (
                        <td key={day} role="gridcell" className={cellClasses} aria-selected={activeDay}>
                          <button
                            type="button"
                            className={classes}
                            data-day={day}
                            tabIndex={day === rovingDay ? 0 : -1}
                            aria-label={bits.join(', ')}
                            aria-current={day === today ? 'date' : undefined}
                            onPointerEnter={(event) => {
                              if (event.pointerType === 'mouse') setPreviewDay(day)
                            }}
                            onPointerLeave={(event) => {
                              if (event.pointerType === 'mouse') setPreviewDay(null)
                            }}
                            onFocus={(event) => {
                              setFocusDay(day)
                            }}
                            onBlur={() => setPreviewDay(null)}
                            onClick={() => void chooseDay(day)}
                          >
                            {Number(day.slice(8))}
                          </button>
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="sr-only" id={dialogId + '-keys'}>Use arrow keys to move by day or week. Home and End go to the start and end of the week. Page Up and Page Down change month. Enter selects the focused day.</p>
          <p className="date-picker-summary">{summary}</p>

          <div className="date-picker-time">
            <span>
              {activeStored.day ? 'Time' : 'Default time'} <strong>{timeInvalid ? '—' : formatClock(displayClock)}</strong>{' '}
              {zoneName(dstDay ?? activeStored.day ?? today, displayClock)}
            </span>
            {!timeOpen && (
              <button type="button" aria-expanded={false} onClick={() => { setTimeOpen(true); setTimeDraft(baseClock) }}>
                Change time
              </button>
            )}
          </div>
          {timeOpen && (
            <div className="date-picker-time-panel">
              <label>
                Time
                <input
                  type="time"
                  step={60}
                  value={timeInvalid ? '' : clockInputValue(timeDraft ?? displayClock)}
                  aria-invalid={timeInvalid || dstDay ? true : undefined}
                  aria-describedby={error ? dialogId + '-error' : undefined}
                  onFocus={(event) => {
                    if (sheet) event.currentTarget.closest('.date-picker-time-panel')?.scrollIntoView({ block: 'nearest' })
                  }}
                  onChange={(event) => {
                    const clock = parseClockInput(event.target.value)
                    if (clock) {
                      setTimeInvalid(false)
                      setTimeDraft(clock)
                    } else {
                      setTimeInvalid(true)
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      saveTime()
                    }
                  }}
                />
              </label>
              <div className="date-picker-presets">
                {[9, 12, 17].map((hour) => (
                  <button key={hour} type="button" onClick={() => { setTimeInvalid(false); setTimeDraft({ hour, minute: 0, second: 0, ms: 0 }) }}>
                    {formatClock({ hour, minute: 0, second: 0, ms: 0 })}
                  </button>
                ))}
              </div>
              <div className="date-picker-actions">
                <button type="button" onClick={() => { setTimeOpen(false); setTimeDraft(null); setTimeInvalid(false); setDstDay(null); setError(''); setSwitchNote('') }}>Cancel</button>
                <button type="button" className="date-picker-primary" disabled={!activeStored.day && !dstDay} onClick={saveTime}>Save time</button>
              </div>
            </div>
          )}

          {conflict && (
            <div className="date-picker-conflict" role="alert">
              <p><span aria-hidden="true">⚠ </span>{conflict.message}</p>
              <p>{conflict.detail}</p>
              <div className="date-picker-actions date-picker-resolution">
                {bothPatch && (
                  <button type="button" onClick={() => submit('both', bothPatch)}>
                    Move both dates
                    <span className="date-picker-result">{describeInstant(bothPatch.startAt!)} – {describeInstant(bothPatch.dueAt!)}</span>
                  </button>
                )}
                {otherPatch && (
                  <button type="button" onClick={() => submit('both', otherPatch)}>
                    Set {otherField === 'start' ? 'start' : 'due'} to {describeInstant((otherField === 'start' ? otherPatch.startAt : otherPatch.dueAt)!)}
                  </button>
                )}
                <button type="button" onClick={() => { setConflict(null); moveFocus(rovingDay) }}>Keep current dates</button>
              </div>
            </div>
          )}

          {recovery && recovery.type === 'concurrent' && (
            <div className="date-picker-conflict" role="alert">
              <p><span aria-hidden="true">⚠ </span>These dates changed while you were editing.</p>
              <p>Latest: Start {recovery.latest?.startAt ? formatFieldValue(recovery.latest.startAt) : 'No date'} · Due {recovery.latest?.dueAt ? formatFieldValue(recovery.latest.dueAt) : 'No date'}</p>
              <div className="date-picker-actions">
                <button type="button" className="date-picker-primary" onClick={useMyDate}>Use my date</button>
                <button type="button" onClick={() => {
                  if (recovery.latest) {
                    setValues(recovery.latest)
                    baseline.current = recovery.latest
                  }
                  setRecovery(null)
                }}>Keep current dates</button>
              </div>
            </div>
          )}

          {error && <p className="date-picker-error" id={dialogId + '-error'} role="alert">{error}</p>}

          <div className="date-picker-footer">
            {(activeStored.day || activeStored.invalid) && (
              <button type="button" onClick={clearActive}>{field === 'due' ? 'Clear due date' : 'Clear start date'}</button>
            )}
            {!typeOpen && (
              <button type="button" onClick={() => {
                setTypeOpen(true)
                requestAnimationFrame(() => typedRef.current?.focus())
              }}>Type a date</button>
            )}
          </div>
          {typeOpen && (
            <div className="date-picker-type">
              <label>
                Type a date
                <input
                  ref={typedRef}
                  value={typed}
                  placeholder="Jan 8, 2027 or 2027-01-08"
                  aria-invalid={typedError ? true : undefined}
                  aria-describedby={typedError ? dialogId + '-typed' : dialogId + '-typed-preview'}
                  onChange={(event) => {
                    setTyped(event.target.value)
                    setTypedError('')
                  }}
                  onFocus={(event) => {
                    if (sheet) event.currentTarget.closest('.date-picker-type')?.scrollIntoView({ block: 'nearest' })
                  }}
                  onBlur={(event) => {
                    // Let Cancel discard an invalid draft without being interrupted.
                    if ((event.relatedTarget as HTMLElement | null)?.dataset.cancel === 'true') return
                    if (typed.trim()) validateTyped(true)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      event.stopPropagation()
                      saveTyped()
                    }
                  }}
                />
              </label>
              <p className="date-picker-preview" id={dialogId + '-typed-preview'}>
                {typedPreview?.ok ? withYear(typedPreview.day) + ' · ' + formatClock(displayClock) : ''}
              </p>
              {typedError && <p id={dialogId + '-typed'} className="date-picker-error" role="alert">{typedError}</p>}
              <div className="date-picker-actions">
                <button type="button" data-cancel="true" onClick={() => { setTypeOpen(false); setTyped(''); setTypedError(''); setSwitchNote('') }}>Cancel</button>
                <button type="button" className="date-picker-primary" onClick={saveTyped}>Save date</button>
              </div>
            </div>
          )}
        </fieldset>
        {disabled && !sheet && (
          <div className="date-picker-actions">
            <button type="button" onClick={() => close()}>Close</button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}

export function DatePickerField(props: DatePickerFieldProps) {
  const wrapperRef = useRef<HTMLSpanElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const [session, setSession] = useState<{ field: DateEndpoint; recovery: Recovery | null; keyboard: boolean; nonce: number } | null>(null)
  const id = useId()
  const key = operationKey(props)
  const operation = useSyncExternalStore(
    subscribeOperations,
    () => operations.get(key) ?? IDLE,
    () => IDLE,
  )
  const canEditRef = useRef(props.canEdit)
  canEditRef.current = props.canEdit
  const open = session !== null

  useEffect(() => {
    return registerMounted(props.group, {
      field: props.field,
      group: props.group,
      element: () => wrapperRef.current,
      reopen: (recovery) => {
        if (!wrapperRef.current?.isConnected) return false
        setSession((current) => ({
          field: recovery.attempt.field,
          recovery,
          keyboard: true,
          nonce: (current?.nonce ?? 0) + 1,
        }))
        return true
      },
    })
  }, [props.group, props.field])

  const value = props.field === 'start' ? props.startAt : props.dueAt
  const pendingValue = operation.pending
    ? props.field === 'start'
      ? operation.pending.startAt
      : operation.pending.dueAt
    : undefined
  const shown = pendingValue !== undefined ? pendingValue : value
  const stored = readStored(shown)

  const labelName = props.field === 'due' ? 'Due date' : 'Start date'
  const prefix = props.includeTitle ? props.cardTitle + ', ' : ''
  const accessible = stored.day
    ? prefix + labelName + ', ' + formatAccessibleDate(shown)
    : prefix + labelName + ', no date. Choose a date'

  const suggested = !stored.day && props.compact ? props.suggestedDay : null
  const visible = stored.invalid || !stored.day
    ? suggested
      ? formatShort(suggested)
      : props.compact
        ? 'Add date'
        : props.field === 'due'
          ? 'Add due date'
          : 'Add start date'
    : formatFieldValue(shown, new Date(), props.showTime !== false)

  function openPicker(keyboard: boolean) {
    if (!props.canEdit) return
    if (operations.has(key)) return
    setSession({ field: props.field, recovery: null, keyboard, nonce: 0 })
  }

  function closePicker(focusField: DateEndpoint) {
    setSession(null)
    requestAnimationFrame(() => {
      const targetField = findMounted(props.group, focusField) ?? findMounted(props.group, props.field)
      const wrapper = targetField?.element()
      const button = wrapper?.querySelector<HTMLElement>('.date-picker-trigger') ?? buttonRef.current
      if (button) button.focus({ preventScroll: true })
      else if (wrapper) wrapper.focus({ preventScroll: true })
    })
  }

  const origin = buttonRef.current ?? wrapperRef.current

  return (
    <span
      ref={wrapperRef}
      className={'date-picker-field' + (props.compact ? ' is-compact' : '')}
      data-testid={props.testId}
      tabIndex={-1}
    >
      {props.canEdit ? (
        <button
          ref={buttonRef}
          type="button"
          className={'date-picker-trigger' + (!stored.day ? ' is-empty' : '')}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={id}
          aria-label={accessible}
          title={props.compact ? visible : undefined}
          aria-disabled={operation.pending ? true : undefined}
          onClick={(event) => {
            if (open) closePicker(props.field)
            else openPicker(event.detail === 0)
          }}
          onKeyDown={(event) => {
            if (event.altKey && event.key === 'ArrowDown') {
              event.preventDefault()
              openPicker(true)
            }
          }}
        >
          <svg className="date-picker-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="4" width="18" height="18" rx="2" />
            <path d="M16 2v4M8 2v4M3 10h18" />
          </svg>
          <span>{visible}</span>
        </button>
      ) : (
        <span className="date-picker-readonly">
          {stored.day
            ? formatFieldValue(shown, new Date(), props.showTime !== false)
            : suggested
              ? formatShort(suggested)
              : 'No date'}
        </span>
      )}
      {operation.slow && <span className="date-picker-saving" role="status">Saving…</span>}
      {session && origin && (
        <DatePickerDialog
          key={session.nonce}
          props={props}
          dialogId={id}
          initialField={session.field}
          initialRecovery={session.recovery}
          keyboard={session.keyboard}
          origin={origin}
          onClose={closePicker}
        />
      )}
    </span>
  )
}
