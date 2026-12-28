/** Local calendar helpers. Day keys are YYYY-MM-DD in the viewer's timezone. */

export function localDay(iso: string | null | undefined): string | null {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function todayKey(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

export function parseDay(day: string): Date {
  const [year, month, date] = day.split('-').map((part) => Number(part))
  return new Date(year, month - 1, date, 0, 0, 0, 0)
}

export function addDays(day: string, delta: number): string {
  const date = parseDay(day)
  date.setDate(date.getDate() + delta)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function dayDiff(fromDay: string, toDay: string): number {
  const a = parseDay(fromDay).getTime()
  const b = parseDay(toDay).getTime()
  return Math.round((b - a) / 86_400_000)
}

export function isWeekend(day: string): boolean {
  const dow = parseDay(day).getDay()
  return dow === 0 || dow === 6
}

export function formatShortDay(day: string | null | undefined): string {
  if (!day) return '—'
  const date = parseDay(day)
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function formatMonthYear(year: number, month: number): string {
  return new Date(year, month, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
}

export function addLocalDays(iso: string, days: number): string {
  const date = new Date(iso)
  date.setDate(date.getDate() + days)
  return date.toISOString()
}

export function atLocalHour(day: string, hour = 17): string {
  const [year, month, date] = day.split('-').map((part) => Number(part))
  return new Date(year, month - 1, date, hour, 0, 0, 0).toISOString()
}

/** Keeps the clock time and moves the calendar day. */
export function withDay(iso: string, day: string): string {
  const date = new Date(iso)
  const [year, month, dateNum] = day.split('-').map((part) => Number(part))
  date.setFullYear(year, month - 1, dateNum)
  return date.toISOString()
}

export interface ScheduleRange {
  startAt: string | null
  dueAt: string | null
}

/** Normalizes a start/due pair into inclusive local day bounds [start, end]. */
export function rangeDays(range: ScheduleRange): { start: string; end: string } | null {
  const s = localDay(range.startAt)
  const d = localDay(range.dueAt)
  if (!s && !d) return null
  if (s && d) return s <= d ? { start: s, end: d } : { start: d, end: s }
  const single = (s || d)!
  return { start: single, end: single }
}

export function durationDays(range: ScheduleRange): number | null {
  const bounds = rangeDays(range)
  if (!bounds) return null
  return dayDiff(bounds.start, bounds.end) + 1
}

/**
 * Drops a card or task on a day. A start and due date move together so the duration stays.
 * A card with only a due date keeps its clock time on the new day.
 */
export function moveSchedule(card: ScheduleRange, day: string): ScheduleRange {
  const dueDay = localDay(card.dueAt)
  const startDay = localDay(card.startAt)
  const anchor = dueDay || startDay
  if (!anchor) return { startAt: null, dueAt: atLocalHour(day, 17) }
  const delta = dayDiff(anchor, day)
  if (card.startAt && card.dueAt) {
    return { startAt: addLocalDays(card.startAt, delta), dueAt: addLocalDays(card.dueAt, delta) }
  }
  if (card.dueAt) return { startAt: null, dueAt: withDay(card.dueAt, day) }
  const start = withDay(card.startAt!, day)
  return { startAt: start, dueAt: atLocalHour(day, 17) }
}

export function moveScheduleByDelta(range: ScheduleRange, deltaDays: number): ScheduleRange {
  if (deltaDays === 0) return range
  return {
    startAt: range.startAt ? addLocalDays(range.startAt, deltaDays) : null,
    dueAt: range.dueAt ? addLocalDays(range.dueAt, deltaDays) : null,
  }
}

export function resizeSchedule(card: ScheduleRange, edge: 'start' | 'due', day: string): ScheduleRange {
  if (edge === 'due') {
    const dueAt = card.dueAt ? withDay(card.dueAt, day) : atLocalHour(day, 17)
    let startAt = card.startAt
    if (startAt && Date.parse(startAt) > Date.parse(dueAt)) startAt = atLocalHour(day, 9)
    return { startAt, dueAt }
  }
  const startAt = card.startAt ? withDay(card.startAt, day) : atLocalHour(day, 9)
  let dueAt = card.dueAt
  if (dueAt && Date.parse(dueAt) < Date.parse(startAt)) dueAt = atLocalHour(day, 17)
  if (!dueAt) dueAt = atLocalHour(day, 17)
  return { startAt, dueAt }
}

export interface GridCell {
  day: string
  inMonth: boolean
}

export function monthGrid(year: number, month: number): GridCell[] {
  const first = new Date(year, month, 1)
  const start = new Date(first)
  start.setDate(1 - first.getDay())
  const cells: GridCell[] = []
  for (let i = 0; i < 42; i++) {
    const date = new Date(start)
    date.setDate(start.getDate() + i)
    const pad = (n: number) => String(n).padStart(2, '0')
    cells.push({
      day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
      inMonth: date.getMonth() === month,
    })
  }
  return cells
}

/** Splits a month into 5 or 6 7-day week rows (omits an all-next-month trailing row). */
export function monthWeeks(year: number, month: number): GridCell[][] {
  const cells = monthGrid(year, month)
  const weeks: GridCell[][] = []
  for (let i = 0; i < cells.length; i += 7) {
    const row = cells.slice(i, i + 7)
    if (i >= 35 && row.every((cell) => !cell.inMonth)) continue
    weeks.push(row)
  }
  return weeks
}

/** Returns the 7 days (Sun..Sat) of the week containing anchorDay. */
export function weekGrid(anchorDay: string): GridCell[] {
  const anchor = parseDay(anchorDay)
  const month = anchor.getMonth()
  const start = new Date(anchor)
  start.setDate(anchor.getDate() - anchor.getDay())
  const cells: GridCell[] = []
  for (let i = 0; i < 7; i++) {
    const date = new Date(start)
    date.setDate(start.getDate() + i)
    const pad = (n: number) => String(n).padStart(2, '0')
    cells.push({
      day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
      inMonth: date.getMonth() === month,
    })
  }
  return cells
}

export interface WeekSpan<T> {
  id: string
  item: T
  startDay: string
  endDay: string
  colStart: number
  colSpan: number
  continuesLeft: boolean
  continuesRight: boolean
  lane: number
}

/**
 * Packs multi-day items into non-overlapping horizontal lanes for a 7-day week row.
 * Longer spans and earlier starts get upper lanes so continuous bars stay readable.
 */
export function layoutWeekSpans<T>(
  items: Array<{ id: string; range: ScheduleRange; item: T }>,
  weekStart: string,
  weekEnd: string,
): WeekSpan<T>[] {
  const clipped: Array<Omit<WeekSpan<T>, 'lane'> & { totalDays: number }> = []
  for (const entry of items) {
    const bounds = rangeDays(entry.range)
    if (!bounds) continue
    if (bounds.end < weekStart || bounds.start > weekEnd) continue
    const visStart = bounds.start < weekStart ? weekStart : bounds.start
    const visEnd = bounds.end > weekEnd ? weekEnd : bounds.end
    const colStart = Math.max(0, Math.min(6, dayDiff(weekStart, visStart)))
    const colEnd = Math.max(colStart, Math.min(6, dayDiff(weekStart, visEnd)))
    clipped.push({
      id: entry.id,
      item: entry.item,
      startDay: bounds.start,
      endDay: bounds.end,
      colStart,
      colSpan: colEnd - colStart + 1,
      continuesLeft: bounds.start < weekStart,
      continuesRight: bounds.end > weekEnd,
      totalDays: dayDiff(bounds.start, bounds.end) + 1,
    })
  }

  clipped.sort((a, b) => {
    if (a.colStart !== b.colStart) return a.colStart - b.colStart
    if (b.colSpan !== a.colSpan) return b.colSpan - a.colSpan
    if (b.totalDays !== a.totalDays) return b.totalDays - a.totalDays
    return a.id.localeCompare(b.id)
  })

  const laneEnds: number[] = []
  const placed: WeekSpan<T>[] = []
  for (const seg of clipped) {
    const segEnd = seg.colStart + seg.colSpan - 1
    let lane = laneEnds.findIndex((endCol) => endCol < seg.colStart)
    if (lane === -1) {
      lane = laneEnds.length
      laneEnds.push(segEnd)
    } else {
      laneEnds[lane] = segEnd
    }
    placed.push({
      id: seg.id,
      item: seg.item,
      startDay: seg.startDay,
      endDay: seg.endDay,
      colStart: seg.colStart,
      colSpan: seg.colSpan,
      continuesLeft: seg.continuesLeft,
      continuesRight: seg.continuesRight,
      lane,
    })
  }
  return placed
}

export type ScheduleZoom = 'day' | 'week' | 'month'

export interface TimelineMonthGroup {
  key: string
  label: string
  startIndex: number
  span: number
}

export interface TimelineAxis {
  days: string[]
  dayWidth: number
  months: TimelineMonthGroup[]
  startDay: string
  endDay: string
}

export function zoomDayWidth(zoom: ScheduleZoom): number {
  if (zoom === 'day') return 42
  if (zoom === 'week') return 26
  return 14
}

export function zoomSpanDays(zoom: ScheduleZoom): number {
  if (zoom === 'day') return 35
  if (zoom === 'week') return 63
  return 120
}

export function buildTimelineAxis(startDay: string, zoom: ScheduleZoom, totalDays = zoomSpanDays(zoom)): TimelineAxis {
  const days: string[] = []
  const months: TimelineMonthGroup[] = []
  for (let i = 0; i < totalDays; i++) {
    const day = addDays(startDay, i)
    days.push(day)
    const key = day.slice(0, 7)
    const last = months[months.length - 1]
    if (last && last.key === key) {
      last.span += 1
    } else {
      const d = parseDay(day)
      months.push({
        key,
        label: d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' }),
        startIndex: i,
        span: 1,
      })
    }
  }
  return {
    days,
    dayWidth: zoomDayWidth(zoom),
    months,
    startDay: days[0],
    endDay: days[days.length - 1],
  }
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/
const MIDNIGHT_UTC_RE = /^\d{4}-\d{2}-\d{2}T00:00:00(?:\.000)?Z$/

/** True when a stored ISO string represents a calendar date-only value (YYYY-MM-DD or midnight UTC). */
export function isDateOnlyIso(iso: string | null | undefined): boolean {
  if (!iso) return false
  return DATE_ONLY_RE.test(iso) || MIDNIGHT_UTC_RE.test(iso)
}

export interface TimeBounds {
  startMs: number
  endMs: number
  hasSubDayPrecision: boolean
}

/**
 * Resolves exact epoch-ms bounds for a card on sub-day views (Hour / Minute zoom).
 * Date-only cards (YYYY-MM-DD / midnight UTC) expand to full local day [00:00, 24:00)
 * so they never collapse to zero width when zoomed in.
 */
export function cardTimeBounds(card: {
  startAt: string | null
  dueAt: string | null
  isMilestone?: boolean
}): TimeBounds | null {
  const { startAt, dueAt, isMilestone } = card
  if (!startAt && !dueAt) return null

  const startDateOnly = isDateOnlyIso(startAt)
  const dueDateOnly = isDateOnlyIso(dueAt)

  const resolveStart = (iso: string, dateOnly: boolean): number | null => {
    if (dateOnly) return parseDay(iso.slice(0, 10)).getTime()
    const t = Date.parse(iso)
    return Number.isNaN(t) ? null : t
  }

  const resolveDue = (iso: string, dateOnly: boolean): number | null => {
    if (dateOnly) {
      const d = parseDay(iso.slice(0, 10))
      return d.getTime() + (isMilestone ? 0 : 86_400_000)
    }
    const t = Date.parse(iso)
    return Number.isNaN(t) ? null : t
  }

  let s = startAt ? resolveStart(startAt, startDateOnly) : null
  let e = dueAt ? resolveDue(dueAt, dueDateOnly) : null
  if (s === null && e === null) return null

  const hasSubDayPrecision = Boolean((startAt && !startDateOnly) || (dueAt && !dueDateOnly))

  if (isMilestone) {
    const anchor = s ?? e!
    return { startMs: anchor, endMs: anchor, hasSubDayPrecision }
  }

  if (s === null && e !== null) {
    s = dueDateOnly ? e - 86_400_000 : e - 3_600_000
  } else if (e === null && s !== null) {
    e = startDateOnly ? s + 86_400_000 : s + 3_600_000
  }

  if (s! > e!) {
    const tmp = s!
    s = e!
    e = tmp
  }
  if (e! - s! < 60_000) {
    e = s! + 900_000 // 15-minute minimum visual span
  }
  return { startMs: s!, endMs: e!, hasSubDayPrecision }
}

/** Snaps an epoch timestamp (ms) to the nearest interval in minutes. */
export function snapMsToMinutes(ms: number, stepMinutes: number): number {
  const stepMs = stepMinutes * 60_000
  return Math.round(ms / stepMs) * stepMs
}

export function formatShortTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatShortDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  if (isDateOnlyIso(iso)) return formatShortDay(iso.slice(0, 10))
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
