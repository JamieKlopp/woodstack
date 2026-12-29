import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, ApiError } from './api'
import { useStore } from './store'
import './datePicker.css'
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

export type { DateEndpoint }

export interface DatePatch {
  startAt?: string | null
  dueAt?: string | null
  dueComplete?: boolean
}

export interface DateSaveResult {
  startAt: string | null
  dueAt: string | null
  dueComplete?: boolean
  pendingApproval?: boolean
}

const locks = new Map<string, boolean>()
const triggers = new Map<string, HTMLButtonElement>()

function triggerKey(group: string, field: DateEndpoint) {
  return `${group}:${field}`
}

function sameInstant(a: string | null | undefined, b: string | null | undefined) {
  if (!a && !b) return true
  if (!a || !b) return false
  if (a === b) return true
  const ta = new Date(a).getTime()
  const tb = new Date(b).getTime()
  return Number.isFinite(ta) && ta === tb
}

function useSheetLayout() {
  const [sheet, setSheet] = useState(false)
  useEffect(() => {
    const update = () => {
      const narrow = window.innerWidth < 768
      const shortTouch = window.innerHeight < 500 && window.matchMedia('(pointer: coarse)').matches
      setSheet(narrow || shortTouch)
    }
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  return sheet
}

function themeSource(from: HTMLElement | null): HTMLElement | null {
  return from?.closest<HTMLElement>('[data-theme]') ?? document.querySelector<HTMLElement>('.board-page[data-theme], .app[data-theme]')
}

function copyTheme(layer: HTMLElement, from: HTMLElement | null) {
  const source = themeSource(from)
  if (source) {
    for (const name of ['data-theme', 'data-theme-dark', 'data-theme-kind']) {
      const value = source.getAttribute(name)
      if (value) layer.setAttribute(name, value)
      else layer.removeAttribute(name)
    }
    const style = source.getAttribute('style')
    if (style) layer.setAttribute('style', style)
    const computed = getComputedStyle(source)
    for (const name of ['--card', '--ink', '--ink-soft', '--line', '--line-strong', '--paper', '--danger', '--th-card', '--th-text', '--th-muted', '--th-border']) {
      const value = computed.getPropertyValue(name).trim()
      if (value) layer.style.setProperty(name, value)
    }
  }
  const root = document.documentElement
  for (const name of ['data-accent', 'data-accent-ui']) {
    const value = root.getAttribute(name)
    if (value) layer.setAttribute(name, value)
  }
  const dark =
    source?.getAttribute('data-theme') === 'midnight' ||
    source?.getAttribute('data-theme') === 'forest' ||
    source?.getAttribute('data-theme-dark') === 'true'
  layer.classList.toggle('is-dark', !!dark)
}

interface Conflict {
  message: string
  detail: string
  day: string
  clock: Clock
  attempted: string
}

interface PickerProps {
  group: string
  field: DateEndpoint
  startAt: string | null
  dueAt: string | null
  dueComplete?: boolean
  isMilestone?: boolean
  cardTitle: string
  draft?: boolean
  autoSchedule?: boolean
  suggestedStart?: string | null
  suggestedDue?: string | null
  canEdit: boolean
  origin: HTMLButtonElement
  openedField: DateEndpoint
  save: (patch: DatePatch) => Promise<DateSaveResult | void>
  reload?: () => Promise<{ startAt: string | null; dueAt: string | null; dueComplete?: boolean } | null>
  onClose: (focusField: DateEndpoint) => void
}

function DatePickerDialog(props: PickerProps) {
  const sheet = useSheetLayout()
  const id = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const layerRef = useRef<HTMLDivElement>(null)
  const showToast = useStore((s) => s.showToast)
  const [field, setField] = useState<DateEndpoint>(props.field)
  const [startAt, setStartAt] = useState(props.startAt)
  const [dueAt, setDueAt] = useState(props.dueAt)
  const opened = useRef({ startAt: props.startAt, dueAt: props.dueAt })
  const [monthDay, setMonthDay] = useState(() => initialMonth(props.field, props.startAt, props.dueAt, props.suggestedStart, props.suggestedDue))
  const [focusDay, setFocusDay] = useState(() => initialFocus(props.field, props.startAt, props.dueAt, props.suggestedStart, props.suggestedDue))
  const [hoverDay, setHoverDay] = useState<string | null>(null)
  const [monthPicker, setMonthPicker] = useState(false)
  const [timeOpen, setTimeOpen] = useState(false)
  const [timeDraft, setTimeDraft] = useState<Clock | null>(null)
  const [typeOpen, setTypeOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [typedError, setTypedError] = useState('')
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [switchNote, setSwitchNote] = useState('')
  const [concurrent, setConcurrent] = useState<DatePatch | null>(null)
  const [today, setToday] = useState(() => todayKey())
  const pendingDay = useRef<string | null>(null)
  const keyboardOpen = useRef(false)

  const activeStored = readStored(field === 'start' ? startAt : dueAt)
  const otherStored = readStored(field === 'start' ? dueAt : startAt)

  useEffect(() => {
    const refresh = () => setToday(todayKey())
    const timer = window.setInterval(refresh, 30_000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])

  useLayoutEffect(() => {
    const layer = layerRef.current
    if (layer) copyTheme(layer, props.origin)
  }, [props.origin])

  useEffect(() => {
    document.body.setAttribute('data-date-picker-open', 'true')
    const previousOverflow = document.body.style.overflow
    if (sheet) document.body.style.overflow = 'hidden'
    return () => {
      document.body.removeAttribute('data-date-picker-open')
      document.body.style.overflow = previousOverflow
    }
  }, [sheet])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      props.onClose(field)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [field, props])

  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (dialogRef.current?.contains(target)) return
      if (props.origin.contains(target)) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      props.onClose(field)
    }
    window.addEventListener('pointerdown', onPointer, true)
    const swallow = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (target && dialogRef.current?.contains(target)) return
      if (target && props.origin.contains(target)) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
    }
    window.addEventListener('mousedown', swallow, true)
    window.addEventListener('click', swallow, true)
    return () => {
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('mousedown', swallow, true)
      window.removeEventListener('click', swallow, true)
    }
  }, [field, props])

  useLayoutEffect(() => {
    if (sheet) return
    const dialog = dialogRef.current
    if (!dialog) return
    const place = () => {
      const rect = props.origin.getBoundingClientRect()
      const margin = 12
      const gap = 8
      const width = Math.min(368, window.innerWidth - margin * 2)
      dialog.style.width = `${width}px`
      const height = dialog.offsetHeight
      const below = window.innerHeight - rect.bottom - gap - margin
      const above = rect.top - gap - margin
      let top = rect.bottom + gap
      let left = rect.left
      if (left + width > window.innerWidth - margin) left = rect.right - width
      if (height > below && above > below) top = rect.top - gap - height
      else if (height > below && height > above) {
        const right = window.innerWidth - rect.right - gap - margin
        const leftSpace = rect.left - gap - margin
        if (right >= width || leftSpace >= width) {
          left = right >= width ? rect.right + gap : rect.left - gap - width
          top = Math.min(Math.max(margin, rect.top), window.innerHeight - margin - Math.min(height, window.innerHeight - margin * 2))
        }
      }
      left = Math.min(Math.max(margin, left), window.innerWidth - margin - width)
      const maxHeight = window.innerHeight - margin * 2
      dialog.style.maxHeight = `${maxHeight}px`
      if (top < margin) top = margin
      if (top + Math.min(height, maxHeight) > window.innerHeight - margin) top = Math.max(margin, window.innerHeight - margin - Math.min(height, maxHeight))
      dialog.style.top = `${top}px`
      dialog.style.left = `${left}px`
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [sheet, monthPicker, timeOpen, typeOpen, conflict, error, field, monthDay])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const dayButton = dialog.querySelector<HTMLElement>(`[data-day="${focusDay}"]`)
    ;(dayButton ?? dialog).focus()
  }, [])

  const hasDraft = timeDraft !== null || (typeOpen && typed.trim() !== '')

  function switchField(next: DateEndpoint) {
    if (next === field) return
    if (hasDraft) {
      setSwitchNote('Save or cancel your changes first.')
      return
    }
    setSwitchNote('')
    setConflict(null)
    setError('')
    setField(next)
    const stored = readStored(next === 'start' ? startAt : dueAt)
    const other = readStored(next === 'start' ? dueAt : startAt)
    const suggested = next === 'start' ? props.suggestedStart : props.suggestedDue
    const day = stored.day ?? other.day ?? suggested ?? todayKey()
    setMonthDay(day)
    setFocusDay(day)
  }

  function moveFocus(next: string) {
    setFocusDay(next)
    const p = parseDayParts(next)
    if (p) setMonthDay(next)
    requestAnimationFrame(() => {
      dialogRef.current?.querySelector<HTMLElement>(`[data-day="${next}"]`)?.focus()
    })
  }

  function onGridKey(event: React.KeyboardEvent) {
    const key = event.key
    let next: string | null = null
    if (key === 'ArrowLeft') next = addDays(focusDay, -1)
    else if (key === 'ArrowRight') next = addDays(focusDay, 1)
    else if (key === 'ArrowUp') next = addDays(focusDay, -7)
    else if (key === 'ArrowDown') next = addDays(focusDay, 7)
    else if (key === 'Home') next = addDays(focusDay, -weekday(focusDay))
    else if (key === 'End') next = addDays(focusDay, 6 - weekday(focusDay))
    else if (key === 'PageUp') next = addMonths(focusDay, event.shiftKey ? -12 : -1)
    else if (key === 'PageDown') next = addMonths(focusDay, event.shiftKey ? 12 : 1)
    else if (key === 'Enter' || key === ' ') {
      event.preventDefault()
      void chooseDay(focusDay)
      return
    } else return
    event.preventDefault()
    if (next) moveFocus(next)
  }

  function trapTab(event: React.KeyboardEvent) {
    if (event.key !== 'Tab' || !dialogRef.current) return
    const nodes = [...dialogRef.current.querySelectorAll<HTMLElement>('button, input, select, [tabindex]')]
      .filter((el) => !el.hasAttribute('disabled') && el.tabIndex !== -1 && el.offsetParent !== null)
    if (nodes.length === 0) return
    const first = nodes[0]
    const last = nodes[nodes.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  function clockToUse(): Clock {
    return clockForField(activeStored, field, timeDraft)
  }

  async function chooseDay(day: string, clockOverride?: Clock) {
    setError('')
    setSwitchNote('')
    const clock = clockOverride ?? clockToUse()
    const built = buildLocal(day, clock)
    if (!built.ok) {
      setError(built.reason === 'nonexistent'
        ? "That time doesn't exist on this day because clocks change. Choose another time."
        : 'Enter a date like Jan 8, 2027 or 2027-01-08.')
      setTimeOpen(true)
      return
    }
    const savedDay = activeStored.day
    const sameDay = savedDay === day
    const timeChanged = timeDraft !== null && (!activeStored.clock || timeDraft.hour !== activeStored.clock.hour || timeDraft.minute !== activeStored.clock.minute)
    if (sameDay && !timeChanged && !props.isMilestone) {
      props.onClose(field)
      return
    }
    await commitDay(day, clock, built.iso)
  }

  async function commitDay(day: string, clock: Clock, iso: string, force = false) {
    const nextStart = field === 'start' ? iso : startAt
    const nextDue = field === 'due' ? iso : dueAt
    if (props.isMilestone) {
      await savePatch({ startAt: iso, dueAt: iso }, 'milestone', day)
      return
    }
    const start = readStored(field === 'start' ? iso : startAt)
    const due = readStored(field === 'due' ? iso : dueAt)
    if (start.day && due.day && start.raw && due.raw) {
      const startIso = field === 'start' ? iso : startAt!
      const dueIso = field === 'due' ? iso : dueAt!
      if (compareInstants(startIso, dueIso) > 0) {
        const same = start.day === due.day
        const message = same
          ? field === 'due'
            ? "Due time can't be before the start time."
            : "Start time can't be after the due time."
          : field === 'due'
            ? "Due date can't be before the start date."
            : "Start date can't be after the due date."
        const other = field === 'due' ? start : due
        const otherLabel = field === 'due' ? 'This card starts' : 'This card is due'
        const detail = other.day
          ? `${otherLabel} ${formatShort(other.day, true)} at ${formatClock(other.clock ?? defaultClock(field === 'due' ? 'start' : 'due'))}.`
          : ''
        setConflict({ message, detail, day, clock, attempted: iso })
        return
      }
    }
    void nextStart
    void nextDue
    const patch: DatePatch = field === 'start' ? { startAt: iso } : { dueAt: iso }
    await savePatch(patch, 'set', day, force)
  }

  async function savePatch(patch: DatePatch, kind: 'set' | 'clear' | 'milestone' | 'both', day?: string, force = false) {
    if (!props.canEdit) {
      setError("You can't change dates on this card.")
      return
    }
    if (!force && props.reload) {
      try {
        const latest = await props.reload()
        if (latest && (!sameInstant(latest.startAt, opened.current.startAt) || !sameInstant(latest.dueAt, opened.current.dueAt))) {
          setConcurrent(patch)
          setStartAt(latest.startAt)
          setDueAt(latest.dueAt)
          setError('These dates changed while you were editing.')
          return
        }
      } catch {
        /* If the refresh fails, the save itself will report the error. */
      }
    }
    const lockKey = props.group
    if (locks.get(lockKey)) return
    locks.set(lockKey, true)
    const previous = { startAt, dueAt, dueComplete: props.dueComplete }
    props.onClose(field)
    try {
      const body: DatePatch = { ...patch }
      if (props.autoSchedule !== undefined) (body as DatePatch & { autoSchedule?: boolean }).autoSchedule = props.autoSchedule
      const result = await props.save(body)
      if (result && result.pendingApproval) return
      if (props.draft) return
      const label = toastLabel(field, kind, patch, day)
      showToast({
        text: label,
        undo: async () => {
          const current = props.reload ? await props.reload() : null
          const savedStart = patch.startAt !== undefined ? patch.startAt : previous.startAt
          const savedDue = patch.dueAt !== undefined ? patch.dueAt : previous.dueAt
          if (current && (!sameInstant(current.startAt, savedStart ?? null) || !sameInstant(current.dueAt, savedDue ?? null))) {
            throw new Error("Couldn't undo because these dates changed again.")
          }
          const undoBody: DatePatch = { startAt: previous.startAt, dueAt: previous.dueAt }
          if (previous.dueComplete !== undefined) undoBody.dueComplete = previous.dueComplete
          await props.save(undoBody)
        },
      })
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0
      const message = status === 403
        ? "You can't change dates on this card."
        : status === 0
          ? "Couldn't save the date. Not synced"
          : "Couldn't save the date."
      showToast({ text: message })
      window.dispatchEvent(new CustomEvent('woodstack-date-picker-failed', {
        detail: { group: props.group, field, message, retry: status !== 403, patch },
      }))
    } finally {
      locks.delete(lockKey)
    }
  }

  async function clearActive() {
    if (props.isMilestone) {
      await savePatch({ startAt: null, dueAt: null, dueComplete: false }, 'clear')
      return
    }
    const patch: DatePatch = field === 'start' ? { startAt: null } : { dueAt: null, dueComplete: false }
    await savePatch(patch, 'clear')
  }

  async function saveTime() {
    if (!activeStored.day) return
    const clock = timeDraft ?? clockToUse()
    await chooseDay(activeStored.day, clock)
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

  async function saveTyped() {
    const day = validateTyped(true)
    if (!day) return
    await chooseDay(day)
  }

  const previewDay = hoverDay ?? focusDay
  const summary = useMemo(() => {
    const start = field === 'start' && previewDay ? previewIso(previewDay, clockForField(activeStored, 'start', timeDraft)) : startAt
    const due = field === 'due' && previewDay ? previewIso(previewDay, clockForField(activeStored, 'due', timeDraft)) : dueAt
    return rangeSummary(start ?? startAt, due ?? dueAt)
  }, [previewDay, field, startAt, dueAt, activeStored, timeDraft])

  const monthParts = parseDayParts(monthDay) ?? parseDayParts(todayKey())!
  const weeks = monthWeeks(monthParts.year, monthParts.month - 1)
  const startDay = readStored(startAt).day
  const dueDay = readStored(dueAt).day
  const inverted = !!(startAt && dueAt && readStored(startAt).day && readStored(dueAt).day && compareInstants(normalizeCompare(startAt), normalizeCompare(dueAt)) > 0)
  const title = field === 'due' ? 'Choose due date' : 'Choose start date'
  const displayClock = clockToUse()
  const timeLabelDay = activeStored.day ?? today
  const typedPreview = typed.trim() ? parseTypedDate(typed) : null

  const moveBoth = conflict && activeStored.day && activeStored.day !== conflict.day
  const shift = moveBoth && activeStored.day ? dayDiff(activeStored.day, conflict.day) : 0

  const dialog = (
    <div
      ref={dialogRef}
      className={`date-picker${sheet ? ' is-sheet' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      id={id}
      tabIndex={-1}
      onKeyDown={trapTab}
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {sheet && <div className="date-picker-handle" aria-hidden="true" />}
      {sheet && (
        <div className="date-picker-sheet-head">
          <div>
            <strong>{field === 'due' ? 'Due date' : 'Start date'}</strong>
            <div className="date-picker-card-name">{props.cardTitle}</div>
          </div>
          <button type="button" className="date-picker-close" onClick={() => props.onClose(field)}>Close</button>
        </div>
      )}
      <div className="date-picker-ends" role="group" aria-label="Date field">
        {(['start', 'due'] as DateEndpoint[]).map((end) => {
          const value = end === 'start' ? startAt : dueAt
          const stored = readStored(value)
          return (
            <button
              key={end}
              type="button"
              className={`date-picker-end${field === end ? ' is-active' : ''}`}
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
      {!activeStored.day && ((field === 'start' && props.suggestedStart) || (field === 'due' && props.suggestedDue)) && (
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
              aria-label={`${label}, ${formatDayLong(day)}`}
              onClick={() => void chooseDay(day)}
            >
              {label}
            </button>
          )
        })}
      </div>
      <div className="date-picker-monthbar">
        <button type="button" aria-label="Previous month" onClick={() => setMonthDay(addMonths(monthDay, -1))}>‹</button>
        <button
          type="button"
          className="date-picker-month"
          aria-live="polite"
          onClick={() => setMonthPicker((v) => !v)}
        >
          {new Date(monthParts.year, monthParts.month - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}
        </button>
        <button type="button" aria-label="Next month" onClick={() => setMonthDay(addMonths(monthDay, 1))}>›</button>
      </div>
      {monthPicker ? (
        <div className="date-picker-jump">
          <label>
            Month
            <select
              aria-label="Month"
              value={monthParts.month - 1}
              onChange={(event) => setMonthDay(`${monthParts.year}-${String(Number(event.target.value) + 1).padStart(2, '0')}-01`)}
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
              onChange={(event) => setMonthDay(`${event.target.value}-${String(monthParts.month).padStart(2, '0')}-01`)}
            >
              {Array.from({ length: 21 }, (_, i) => monthParts.year - 10 + i).map((year) => (
                <option key={year} value={year}>{year}</option>
              ))}
            </select>
          </label>
          <button type="button" onClick={() => setMonthPicker(false)}>Back to calendar</button>
        </div>
      ) : (
        <table className="date-picker-grid" role="grid" aria-label={new Date(monthParts.year, monthParts.month - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })} onKeyDown={onGridKey}>
          <thead>
            <tr>
              {['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((name) => (
                <th key={name} scope="col"><abbr title={name}>{name.slice(0, 2)}</abbr><span className="sr-only">{name}</span></th>
              ))}
            </tr>
          </thead>
          <tbody>
            {weeks.map((week, wi) => (
              <tr key={wi}>
                {week.map((day, di) => {
                  if (!day) return <td key={di} role="gridcell" />
                  const isStart = startDay === day
                  const isDue = dueDay === day
                  const activeDay = activeStored.day === day
                  const otherDay = otherStored.day === day
                  const between = !!(startDay && dueDay && !inverted && day > startDay && day < dueDay)
                  const classes = [
                    'date-picker-day',
                    activeDay ? 'is-active' : '',
                    !activeDay && otherDay ? 'is-other' : '',
                    isStart && isDue ? 'is-both' : '',
                    between ? 'is-between' : '',
                    day === today ? 'is-today' : '',
                    isStart && startDay !== dueDay ? 'is-range-start' : '',
                    isDue && startDay !== dueDay ? 'is-range-end' : '',
                  ].filter(Boolean).join(' ')
                  const bits = [formatDayLong(day)]
                  if (day === today) bits.push('today')
                  if (isStart && isDue) bits.push('start date and due date')
                  else {
                    if (isStart) bits.push('start date')
                    if (isDue) bits.push('due date')
                  }
                  if (between) bits.push('between start and due dates')
                  return (
                    <td key={day} role="gridcell" aria-selected={activeDay || undefined}>
                      <button
                        type="button"
                        className={classes}
                        data-day={day}
                        tabIndex={day === focusDay ? 0 : -1}
                        aria-label={bits.join(', ')}
                        aria-current={day === today ? 'date' : undefined}
                        onMouseEnter={() => setHoverDay(day)}
                        onMouseLeave={() => setHoverDay(null)}
                        onFocus={() => setFocusDay(day)}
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
      <p className="sr-only" id={`${id}-keys`}>Use arrow keys to move by day or week. Page Up and Page Down change month. Enter selects the focused day.</p>
      <p className="date-picker-summary">{summary}</p>
      <div className="date-picker-time">
        <span>
          {activeStored.day ? 'Time' : 'Default time'} {formatClock(displayClock)} {activeStored.day ? zoneName(timeLabelDay, displayClock) : ''}
        </span>
        {!timeOpen && (
          <button type="button" onClick={() => { setTimeOpen(true); setTimeDraft(displayClock) }}>Change time</button>
        )}
      </div>
      {timeOpen && (
        <div className="date-picker-time-panel">
          <label>
            Time
            <input
              type="time"
              step={60}
              value={clockInputValue(timeDraft ?? displayClock)}
              onChange={(event) => {
                const clock = parseClockInput(event.target.value)
                if (clock) setTimeDraft({ ...clock, second: activeStored.clock?.second ?? 0, ms: activeStored.clock?.ms ?? 0 })
              }}
            />
          </label>
          <div className="date-picker-presets">
            {[9, 12, 17].map((hour) => (
              <button key={hour} type="button" onClick={() => setTimeDraft({ hour, minute: 0, second: 0, ms: 0 })}>
                {formatClock({ hour, minute: 0, second: 0, ms: 0 })}
              </button>
            ))}
          </div>
          <div className="date-picker-actions">
            <button type="button" onClick={() => { setTimeOpen(false); setTimeDraft(null) }}>Cancel</button>
            <button type="button" disabled={!activeStored.day} onClick={() => void saveTime()}>Save time</button>
          </div>
        </div>
      )}
      {conflict && (
        <div className="date-picker-conflict" role="alert">
          <p>{conflict.message}</p>
          {conflict.detail && <p>{conflict.detail}</p>}
          <div className="date-picker-actions">
            {moveBoth && (
              <button type="button" onClick={() => void resolveMoveBoth(conflict, shift)}>Move both dates</button>
            )}
            <button type="button" onClick={() => void resolveOther(conflict)}>
              {field === 'due' ? 'Change start date' : 'Change due date'}
            </button>
            <button type="button" onClick={() => setConflict(null)}>Keep current dates</button>
          </div>
        </div>
      )}
      {concurrent && (
        <div className="date-picker-conflict" role="alert">
          <p>These dates changed while you were editing.</p>
          <div className="date-picker-actions">
            <button type="button" onClick={() => { const patch = concurrent; setConcurrent(null); opened.current = { startAt, dueAt }; void savePatch(patch, 'set', undefined, true) }}>Use my date</button>
            <button type="button" onClick={() => { setConcurrent(null); setError('') }}>Keep current dates</button>
          </div>
        </div>
      )}
      {error && !concurrent && <p className="date-picker-error" role="alert">{error}</p>}
      <div className="date-picker-footer">
        {activeStored.day && (
          <button type="button" onClick={() => void clearActive()}>{field === 'due' ? 'Clear due date' : 'Clear start date'}</button>
        )}
        {!typeOpen && <button type="button" onClick={() => setTypeOpen(true)}>Type a date</button>}
      </div>
      {typeOpen && (
        <div className="date-picker-type">
          <label>
            Type a date
            <input
              autoFocus
              value={typed}
              aria-invalid={typedError ? true : undefined}
              aria-describedby={typedError ? `${id}-typed` : undefined}
              onChange={(event) => setTyped(event.target.value)}
              onBlur={() => { if (typed.trim()) validateTyped(true) }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  event.stopPropagation()
                  void saveTyped()
                }
              }}
            />
          </label>
          {typedPreview?.ok && (
            <p className="date-picker-preview">{formatShort(typedPreview.day, true)} · {formatClock(clockToUse())}</p>
          )}
          {typedError && <p id={`${id}-typed`} role="alert">{typedError}</p>}
          <div className="date-picker-actions">
            <button type="button" onClick={() => { setTypeOpen(false); setTyped(''); setTypedError('') }}>Cancel</button>
            <button type="button" onClick={() => void saveTyped()}>Save date</button>
          </div>
        </div>
      )}
    </div>
  )

  async function resolveMoveBoth(current: Conflict, days: number) {
    const otherField: DateEndpoint = field === 'start' ? 'due' : 'start'
    const otherRaw = otherField === 'start' ? startAt : dueAt
    const other = readStored(otherRaw)
    if (!other.day || !otherRaw) {
      await resolveOther(current)
      return
    }
    const shiftedDay = addDays(other.day, days)
    const clock = other.clock ?? defaultClock(otherField)
    const built = buildLocal(shiftedDay, clock)
    let otherIso = built.ok ? (other.raw && !other.bare && days === 0 ? other.raw : built.iso) : current.attempted
    if (built.ok) {
      const startIso = field === 'start' ? current.attempted : otherIso
      const dueIso = field === 'due' ? current.attempted : otherIso
      if (compareInstants(startIso, dueIso) > 0) otherIso = current.attempted
    } else otherIso = current.attempted
    const patch: DatePatch = field === 'start'
      ? { startAt: current.attempted, dueAt: otherIso }
      : { startAt: otherIso, dueAt: current.attempted }
    await savePatch(patch, 'both', current.day)
  }

  async function resolveOther(current: Conflict) {
    const otherField: DateEndpoint = field === 'start' ? 'due' : 'start'
    const otherRaw = otherField === 'start' ? startAt : dueAt
    const other = readStored(otherRaw)
    const clock = other.clock ?? defaultClock(otherField)
    const built = buildLocal(current.day, clock)
    let otherIso = built.ok ? built.iso : current.attempted
    const startIso = field === 'start' ? current.attempted : otherIso
    const dueIso = field === 'due' ? current.attempted : otherIso
    if (compareInstants(startIso, dueIso) > 0) otherIso = current.attempted
    const patch: DatePatch = field === 'start'
      ? { startAt: current.attempted, dueAt: otherIso }
      : { startAt: otherIso, dueAt: current.attempted }
    await savePatch(patch, 'both', current.day)
  }

  void keyboardOpen
  void pendingDay

  return createPortal(
    <div ref={layerRef} className={`date-picker-layer${sheet ? ' is-sheet' : ''}`}>
      {sheet && <div className="date-picker-scrim" aria-hidden="true" />}
      {dialog}
    </div>,
    document.body,
  )
}

function normalizeCompare(value: string): string {
  const stored = readStored(value)
  if (stored.bare && stored.day) {
    const built = buildLocal(stored.day, stored.clock ?? { hour: 0, minute: 0, second: 0, ms: 0 })
    return built.ok ? built.iso : value
  }
  return value
}

function previewIso(day: string, clock: Clock): string | null {
  const built = buildLocal(day, clock)
  return built.ok ? built.iso : null
}

function initialMonth(field: DateEndpoint, startAt: string | null, dueAt: string | null, suggestedStart?: string | null, suggestedDue?: string | null) {
  return initialFocus(field, startAt, dueAt, suggestedStart, suggestedDue)
}

function initialFocus(field: DateEndpoint, startAt: string | null, dueAt: string | null, suggestedStart?: string | null, suggestedDue?: string | null) {
  const own = readStored(field === 'start' ? startAt : dueAt).day
  if (own) return own
  const suggested = field === 'start' ? suggestedStart : suggestedDue
  if (suggested && parseDayParts(suggested)) return suggested
  const other = readStored(field === 'start' ? dueAt : startAt).day
  return other ?? todayKey()
}

function toastLabel(field: DateEndpoint, kind: string, patch: DatePatch, day?: string) {
  if (kind === 'clear') return field === 'due' ? 'Due date cleared' : 'Start date cleared'
  if (kind === 'both' || kind === 'milestone') return 'Dates updated'
  const value = field === 'start' ? patch.startAt : patch.dueAt
  const stored = readStored(value ?? null)
  const shown = stored.day ? formatShort(stored.day, true) : day ? formatShort(day, true) : ''
  return `${field === 'due' ? 'Due' : 'Start'} date set to ${shown}`
}

export function DatePickerField(props: {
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
  autoSchedule?: boolean
  suggestedDay?: string | null
  testId?: string
  otherSuggestedDay?: string | null
  save: (patch: DatePatch) => Promise<DateSaveResult | void>
  reload?: () => Promise<{ startAt: string | null; dueAt: string | null; dueComplete?: boolean } | null>
}) {
  const buttonRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [openedField, setOpenedField] = useState<DateEndpoint>(props.field)
  const [optimistic, setOptimistic] = useState<string | null | undefined>(undefined)
  const [savingSlow, setSavingSlow] = useState(false)
  const [failure, setFailure] = useState('')
  const id = useId()
  const value = props.field === 'start' ? props.startAt : props.dueAt
  const shown = optimistic !== undefined ? optimistic : value
  const stored = readStored(shown)

  useEffect(() => {
    setOptimistic(undefined)
  }, [value])

  useEffect(() => {
    const el = buttonRef.current
    if (el) triggers.set(triggerKey(props.group, props.field), el)
    return () => {
      if (triggers.get(triggerKey(props.group, props.field)) === el) triggers.delete(triggerKey(props.group, props.field))
    }
  }, [props.group, props.field])

  useEffect(() => {
    const onFail = (event: Event) => {
      const detail = (event as CustomEvent).detail as { group: string; field: DateEndpoint; message: string }
      if (detail.group !== props.group || detail.field !== props.field) return
      setOptimistic(undefined)
      setFailure(detail.message)
      if (buttonRef.current) {
        setOpenedField(detail.field)
        setOpen(true)
      }
    }
    window.addEventListener('woodstack-date-picker-failed', onFail)
    return () => window.removeEventListener('woodstack-date-picker-failed', onFail)
  }, [props.group, props.field])

  useEffect(() => {
    if (!props.canEdit && open) setOpen(false)
  }, [props.canEdit, open])

  const labelName = props.field === 'due' ? 'Due date' : 'Start date'
  const accessible = stored.day
    ? `${props.includeTitle ? `${props.cardTitle}, ` : ''}${labelName}, ${formatAccessibleDate(shown)}`
    : `${props.includeTitle ? `${props.cardTitle}, ` : ''}${labelName}, no date. Choose a date`

  if (!props.canEdit) {
    const text = stored.invalid || !stored.day
      ? 'No date'
      : props.compact && props.showTime === false
        ? formatFieldValue(shown, new Date(), false)
        : formatFieldValue(shown, new Date(), props.showTime !== false)
    return <span className="date-picker-readonly" data-testid={props.testId}>{text}</span>
  }

  const visible = stored.invalid || !stored.day
    ? props.compact
      ? 'Add date'
      : props.field === 'due' ? 'Add due date' : 'Add start date'
    : formatFieldValue(shown, new Date(), props.showTime !== false)

  return (
    <span className="date-picker-field" data-testid={props.testId}>
      <button
        ref={buttonRef}
        type="button"
        className="date-picker-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={accessible}
        onClick={() => {
          setOpenedField(props.field)
          setOpen((v) => !v)
        }}
        onKeyDown={(event) => {
          if (event.altKey && event.key === 'ArrowDown') {
            event.preventDefault()
            setOpenedField(props.field)
            setOpen(true)
          }
        }}
      >
        <span className="date-picker-icon" aria-hidden="true">▦</span>
        <span>{visible}</span>
      </button>
      {savingSlow && <span className="date-picker-saving">Saving…</span>}
      {failure && <span className="date-picker-error" role="alert">{failure}</span>}
      {open && buttonRef.current && (
        <DatePickerDialog
          group={props.group}
          field={openedField}
          startAt={props.startAt}
          dueAt={props.dueAt}
          dueComplete={props.dueComplete}
          isMilestone={props.isMilestone}
          cardTitle={props.cardTitle}
          draft={props.draft}
          autoSchedule={props.autoSchedule}
          suggestedStart={props.field === 'start' ? props.suggestedDay : props.otherSuggestedDay}
          suggestedDue={props.field === 'due' ? props.suggestedDay : props.otherSuggestedDay}
          canEdit={props.canEdit}
          origin={buttonRef.current}
          openedField={openedField}
          save={async (patch) => {
            const next = props.field === 'start' ? patch.startAt : patch.dueAt
            if (next !== undefined) setOptimistic(next)
            const slow = window.setTimeout(() => setSavingSlow(true), 1000)
            try {
              return await props.save(patch)
            } finally {
              window.clearTimeout(slow)
              setSavingSlow(false)
            }
          }}
          reload={props.reload}
          onClose={(focusField) => {
            setOpen(false)
            const target = triggers.get(triggerKey(props.group, focusField)) ?? triggers.get(triggerKey(props.group, props.field)) ?? buttonRef.current
            requestAnimationFrame(() => target?.focus())
          }}
        />
      )}
    </span>
  )
}

export async function reloadCardDates(cardId: string) {
  try {
    const card = await api<{ startAt: string | null; dueAt: string | null; dueComplete?: boolean }>(`api/cards/${cardId}`)
    return { startAt: card.startAt ?? null, dueAt: card.dueAt ?? null, dueComplete: card.dueComplete }
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) throw err
    return null
  }
}
