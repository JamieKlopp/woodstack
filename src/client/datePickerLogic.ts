/** Date-picker calendar logic. All day math uses local year, month, and day. */

export type DateEndpoint = 'start' | 'due'

export interface Clock {
  hour: number
  minute: number
  second: number
  ms: number
}

export interface StoredDate {
  /** Literal local calendar day, or null when missing/unparseable. */
  day: string | null
  clock: Clock | null
  /** Original stored string, preserved when untouched. */
  raw: string | null
  invalid: boolean
  bare: boolean
}

const BARE = /^(\d{4})-(\d{2})-(\d{2})$/
const pad = (n: number) => String(n).padStart(2, '0')

export function dayKey(year: number, monthIndex: number, date: number): string {
  const d = new Date(year, monthIndex, date)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function parseDayParts(day: string): { year: number; month: number; date: number } | null {
  const m = BARE.exec(day)
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const date = Number(m[3])
  const probe = new Date(year, month - 1, date)
  if (probe.getFullYear() !== year || probe.getMonth() !== month - 1 || probe.getDate() !== date) return null
  return { year, month, date }
}

export function todayKey(now = new Date()): string {
  return dayKey(now.getFullYear(), now.getMonth(), now.getDate())
}

export function addDays(day: string, delta: number): string {
  const p = parseDayParts(day)
  if (!p) return day
  return dayKey(p.year, p.month - 1, p.date + delta)
}

export function addMonths(day: string, delta: number): string {
  const p = parseDayParts(day)
  if (!p) return day
  const target = new Date(p.year, p.month - 1 + delta, 1)
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate()
  return dayKey(target.getFullYear(), target.getMonth(), Math.min(p.date, last))
}

export function dayDiff(fromDay: string, toDay: string): number {
  const a = parseDayParts(fromDay)
  const b = parseDayParts(toDay)
  if (!a || !b) return 0
  const ms = Date.UTC(b.year, b.month - 1, b.date) - Date.UTC(a.year, a.month - 1, a.date)
  return Math.round(ms / 86_400_000)
}

export function weekday(day: string): number {
  const p = parseDayParts(day)
  if (!p) return 0
  return new Date(p.year, p.month - 1, p.date).getDay()
}

export function readStored(value: string | null | undefined): StoredDate {
  if (!value) return { day: null, clock: null, raw: value ?? null, invalid: false, bare: false }
  const bare = BARE.exec(value)
  if (bare) {
    const day = parseDayParts(value) ? value : null
    return { day, clock: day ? { hour: 0, minute: 0, second: 0, ms: 0 } : null, raw: value, invalid: !day, bare: true }
  }
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return { day: null, clock: null, raw: value, invalid: true, bare: false }
  return {
    day: dayKey(date.getFullYear(), date.getMonth(), date.getDate()),
    clock: { hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds(), ms: date.getMilliseconds() },
    raw: value,
    invalid: false,
    bare: false,
  }
}

export function defaultClock(field: DateEndpoint): Clock {
  return { hour: field === 'start' ? 9 : 17, minute: 0, second: 0, ms: 0 }
}

export type LocalBuild = { ok: true; iso: string; date: Date } | { ok: false; reason: 'nonexistent' | 'invalid' }

/** Build a local timestamp. Nonexistent DST times are rejected. Repeated times use the earlier occurrence. */
export function buildLocal(day: string, clock: Clock): LocalBuild {
  const p = parseDayParts(day)
  if (!p) return { ok: false, reason: 'invalid' }
  const date = new Date(p.year, p.month - 1, p.date, clock.hour, clock.minute, clock.second, clock.ms)
  if (
    date.getFullYear() !== p.year ||
    date.getMonth() !== p.month - 1 ||
    date.getDate() !== p.date ||
    date.getHours() !== clock.hour ||
    date.getMinutes() !== clock.minute
  ) {
    return { ok: false, reason: 'nonexistent' }
  }
  // Repeated hour: Date picks one occurrence. Prefer the earlier one.
  const earlier = new Date(date.getTime() - 60 * 60 * 1000)
  if (
    earlier.getFullYear() === p.year &&
    earlier.getMonth() === p.month - 1 &&
    earlier.getDate() === p.date &&
    earlier.getHours() === clock.hour &&
    earlier.getMinutes() === clock.minute &&
    earlier.getSeconds() === clock.second
  ) {
    return { ok: true, iso: earlier.toISOString(), date: earlier }
  }
  return { ok: true, iso: date.toISOString(), date }
}

export function clockForField(stored: StoredDate, field: DateEndpoint, override?: Clock | null): Clock {
  if (override) return override
  if (stored.day && stored.clock && !stored.bare) return stored.clock
  if (stored.day && stored.bare) return stored.clock ?? defaultClock(field)
  return defaultClock(field)
}

export function compareInstants(a: string, b: string): number {
  return new Date(a).getTime() - new Date(b).getTime()
}

export function quickPickDay(kind: 'today' | 'tomorrow' | 'next-monday', now = new Date()): string {
  const today = todayKey(now)
  if (kind === 'today') return today
  if (kind === 'tomorrow') return addDays(today, 1)
  const dow = weekday(today)
  const delta = dow === 1 ? 7 : (8 - dow) % 7 || 7
  return addDays(today, delta)
}

const MONTHS: Record<string, number> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4, may: 5,
  june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8, september: 9, sep: 9, sept: 9,
  october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
}

const WEEKDAYS: Record<string, number> = {
  sunday: 0, sun: 0, monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2, wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4, friday: 5, fri: 5, saturday: 6, sat: 6,
}

export type ParsedTyped = { ok: true; day: string } | { ok: false }

function validYmd(year: number, month: number, date: number): string | null {
  const day = `${year}-${pad(month)}-${pad(date)}`
  return parseDayParts(day) ? day : null
}

export function parseTypedDate(input: string, now = new Date()): ParsedTyped {
  const text = input.trim().replace(/\s+/g, ' ')
  if (!text) return { ok: false }
  const lower = text.toLowerCase()
  const today = todayKey(now)
  if (lower === 'today') return { ok: true, day: today }
  if (lower === 'tomorrow') return { ok: true, day: addDays(today, 1) }
  if (lower === 'yesterday') return { ok: true, day: addDays(today, -1) }
  if (WEEKDAYS[lower] !== undefined) {
    const target = WEEKDAYS[lower]
    const dow = weekday(today)
    const delta = target === dow ? 7 : (target - dow + 7) % 7
    return { ok: true, day: addDays(today, delta) }
  }
  if (/^\d{1,2}[\/.-]\d{1,2}([\/.-]\d{2,4})?$/.test(text)) return { ok: false }
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text)
  if (iso) {
    const day = validYmd(Number(iso[1]), Number(iso[2]), Number(iso[3]))
    return day ? { ok: true, day } : { ok: false }
  }
  const monthFirst = /^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$/.exec(text)
  if (monthFirst) {
    const month = MONTHS[monthFirst[1].toLowerCase()]
    if (!month) return { ok: false }
    const year = monthFirst[3] ? Number(monthFirst[3]) : now.getFullYear()
    const day = validYmd(year, month, Number(monthFirst[2]))
    return day ? { ok: true, day } : { ok: false }
  }
  const dayFirst = /^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\.?(?:\s+(\d{4}))?$/.exec(text)
  if (dayFirst) {
    const month = MONTHS[dayFirst[2].toLowerCase()]
    if (!month) return { ok: false }
    const year = dayFirst[3] ? Number(dayFirst[3]) : now.getFullYear()
    const day = validYmd(year, month, Number(dayFirst[1]))
    return day ? { ok: true, day } : { ok: false }
  }
  return { ok: false }
}

export function monthWeeks(year: number, monthIndex: number): (string | null)[][] {
  const first = new Date(year, monthIndex, 1)
  const lead = first.getDay()
  const count = new Date(year, monthIndex + 1, 0).getDate()
  const cells: (string | null)[] = []
  for (let i = 0; i < lead; i++) cells.push(null)
  for (let d = 1; d <= count; d++) cells.push(dayKey(year, monthIndex, d))
  while (cells.length % 7 !== 0) cells.push(null)
  const weeks: (string | null)[][] = []
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7))
  return weeks
}

export function formatFieldValue(value: string | null | undefined, now = new Date(), showTime = true): string {
  const stored = readStored(value)
  if (!stored.day) return ''
  const p = parseDayParts(stored.day)!
  const date = new Date(p.year, p.month - 1, p.date, stored.clock?.hour ?? 0, stored.clock?.minute ?? 0)
  const opts: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' }
  if (p.year !== now.getFullYear()) opts.year = 'numeric'
  const day = date.toLocaleDateString(undefined, opts)
  if (!showTime) return day
  const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  return `${day} · ${time}`
}

export function formatAccessibleDate(value: string | null | undefined): string {
  const stored = readStored(value)
  if (!stored.day) return ''
  const p = parseDayParts(stored.day)!
  const date = new Date(p.year, p.month - 1, p.date, stored.clock?.hour ?? 0, stored.clock?.minute ?? 0)
  const day = date.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
  const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  return `${day}, ${time}`
}

export function formatDayLong(day: string): string {
  const p = parseDayParts(day)
  if (!p) return day
  return new Date(p.year, p.month - 1, p.date).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
}

export function formatShort(day: string, withWeekday = false, now = new Date()): string {
  const p = parseDayParts(day)
  if (!p) return day
  const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }
  if (withWeekday) opts.weekday = 'short'
  if (p.year !== now.getFullYear()) opts.year = 'numeric'
  return new Date(p.year, p.month - 1, p.date).toLocaleDateString(undefined, opts)
}

export function formatClock(clock: Clock, locale?: string): string {
  return new Date(2026, 0, 1, clock.hour, clock.minute).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
}

export function zoneName(day: string, clock: Clock): string {
  const built = buildLocal(day, clock)
  const date = built.ok ? built.date : new Date()
  const part = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(date).find((p) => p.type === 'timeZoneName')
  return part?.value ?? ''
}

export function clockInputValue(clock: Clock): string {
  return `${pad(clock.hour)}:${pad(clock.minute)}`
}

export function parseClockInput(value: string): Clock | null {
  const m = /^(\d{2}):(\d{2})$/.exec(value)
  if (!m) return null
  return { hour: Number(m[1]), minute: Number(m[2]), second: 0, ms: 0 }
}

export function inclusiveDays(startDay: string, dueDay: string): number {
  return Math.abs(dayDiff(startDay, dueDay)) + 1
}

export function rangeSummary(startAt: string | null, dueAt: string | null, now = new Date()): string {
  const start = readStored(startAt)
  const due = readStored(dueAt)
  if (start.day && due.day) {
    const cross = parseDayParts(start.day)!.year !== parseDayParts(due.day)!.year
    const outside = parseDayParts(start.day)!.year !== now.getFullYear() || parseDayParts(due.day)!.year !== now.getFullYear()
    const fmt = (day: string) => {
      const p = parseDayParts(day)!
      const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }
      if (cross || outside) opts.year = 'numeric'
      return new Date(p.year, p.month - 1, p.date).toLocaleDateString(undefined, opts)
    }
    const days = inclusiveDays(start.day, due.day)
    return `${fmt(start.day)} – ${fmt(due.day)} · ${days} day${days === 1 ? '' : 's'}`
  }
  if (start.day) return `Starts ${formatShort(start.day, true, now)} · No due date`
  if (due.day) return `Due ${formatShort(due.day, true, now)} · No start date`
  return 'No dates set'
}
