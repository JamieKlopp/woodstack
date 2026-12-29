import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  addDays,
  addMonths,
  buildLocal,
  dayDiff,
  formatFieldValue,
  inclusiveDays,
  monthWeeks,
  parseTypedDate,
  quickPickDay,
  rangeSummary,
  readStored,
} from '../src/client/datePickerLogic'

describe('date picker logic', () => {
  it('keeps a bare date on its literal calendar day', () => {
    const stored = readStored('2026-12-31')
    expect(stored.day).toBe('2026-12-31')
    expect(stored.bare).toBe(true)
  })

  it('reads a timestamp in local time', () => {
    const local = new Date(2026, 11, 31, 17, 0, 0)
    const stored = readStored(local.toISOString())
    expect(stored.day).toBe('2026-12-31')
    expect(stored.clock?.hour).toBe(17)
  })

  it('adds days across month, year, and DST boundaries', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2026-03-07', 1)).toBe('2026-03-08')
    expect(addDays('2026-03-08', 1)).toBe('2026-03-09')
    expect(addDays('2026-11-01', 1)).toBe('2026-11-02')
    expect(dayDiff('2026-03-07', '2026-03-09')).toBe(2)
  })

  it('clamps month and year steps at month ends and leap days', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28')
    expect(addMonths('2024-01-31', 1)).toBe('2024-02-29')
    expect(addMonths('2024-02-29', 12)).toBe('2025-02-28')
    expect(addMonths('2026-12-15', 1)).toBe('2027-01-15')
  })

  it('computes quick picks, including Next Monday on a Monday', () => {
    const tuesday = new Date(2026, 11, 29, 12)
    expect(quickPickDay('today', tuesday)).toBe('2026-12-29')
    expect(quickPickDay('tomorrow', tuesday)).toBe('2026-12-30')
    expect(quickPickDay('next-monday', tuesday)).toBe('2027-01-04')
    const monday = new Date(2026, 11, 28, 12)
    expect(quickPickDay('next-monday', monday)).toBe('2027-01-04')
  })

  it('parses typed dates and rejects ambiguous numeric dates', () => {
    const now = new Date(2026, 11, 29, 12)
    expect(parseTypedDate('2027-01-08', now)).toEqual({ ok: true, day: '2027-01-08' })
    expect(parseTypedDate('Jan 8, 2027', now)).toEqual({ ok: true, day: '2027-01-08' })
    expect(parseTypedDate('January 8', now)).toEqual({ ok: true, day: '2026-01-08' })
    expect(parseTypedDate('8 Jan 2027', now)).toEqual({ ok: true, day: '2027-01-08' })
    expect(parseTypedDate('today', now)).toEqual({ ok: true, day: '2026-12-29' })
    expect(parseTypedDate('tomorrow', now)).toEqual({ ok: true, day: '2026-12-30' })
    expect(parseTypedDate('yesterday', now)).toEqual({ ok: true, day: '2026-12-28' })
    expect(parseTypedDate('monday', now)).toEqual({ ok: true, day: '2027-01-04' })
    expect(parseTypedDate('tuesday', now)).toEqual({ ok: true, day: '2027-01-05' })
    expect(parseTypedDate('01/08/2027', now)).toEqual({ ok: false })
    expect(parseTypedDate('Feb 30, 2027', now)).toEqual({ ok: false })
  })

  it('rejects a nonexistent local time and keeps a real local time', () => {
    const skipped = buildLocal('2026-03-08', { hour: 2, minute: 30, second: 0, ms: 0 })
    const offset = new Date(2026, 2, 8).getTimezoneOffset()
    const offsetAfter = new Date(2026, 2, 9).getTimezoneOffset()
    if (offset !== offsetAfter) {
      // Only assert rejection when this zone actually skips 02:30.
      const probe = new Date(2026, 2, 8, 2, 30)
      if (probe.getHours() !== 2) expect(skipped.ok).toBe(false)
    }
    const normal = buildLocal('2026-12-31', { hour: 17, minute: 0, second: 12, ms: 0 })
    expect(normal.ok).toBe(true)
    if (normal.ok) {
      const back = new Date(normal.iso)
      expect(back.getHours()).toBe(17)
      expect(back.getSeconds()).toBe(12)
    }
  })

  it('uses the earlier occurrence of a repeated local time', () => {
    const built = buildLocal('2026-11-01', { hour: 1, minute: 30, second: 0, ms: 0 })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const earlier = new Date(built.date.getTime() - 3600_000)
    const repeated =
      earlier.getHours() === 1 && earlier.getMinutes() === 30 && earlier.getDate() === 1 && earlier.getMonth() === 10
    if (repeated) expect(built.date.getTime()).toBeLessThan(new Date(2026, 10, 1, 1, 30).getTime() + 1)
    expect(built.date.getHours()).toBe(1)
  })

  it('summarizes ranges with inclusive days', () => {
    const start = new Date(2026, 11, 21, 9).toISOString()
    const due = new Date(2026, 11, 31, 17).toISOString()
    expect(inclusiveDays('2026-12-21', '2026-12-31')).toBe(11)
    expect(rangeSummary(start, due, new Date(2026, 11, 29))).toContain('11 days')
    expect(rangeSummary(start, null, new Date(2026, 11, 29))).toContain('No due date')
    expect(rangeSummary(null, null)).toBe('No dates set')
  })

  it('builds only the weeks a month needs and starts on Sunday', () => {
    const weeks = monthWeeks(2026, 11)
    expect(weeks.every((week) => week.length === 7)).toBe(true)
    expect(weeks[0][2]).toBe('2026-12-01')
    expect(weeks.flat().filter(Boolean)).toHaveLength(31)
  })

  it('formats a field with weekday and time', () => {
    const due = new Date(2026, 11, 31, 17).toISOString()
    const text = formatFieldValue(due, new Date(2026, 11, 29))
    expect(text).toContain('Dec')
    expect(text).toContain('31')
  })
})

describe('date picker logic across time zones', () => {
  function run(tz: string) {
    const url = pathToFileURL(path.resolve('src/client/datePickerLogic.ts')).href
    const script = `
      import * as d from ${JSON.stringify(url)};
      const c = (hour, minute = 0, second = 0) => ({ hour, minute, second, ms: 0 });
      const iso = (r) => r.ok ? r.iso : r.reason;
      console.log(JSON.stringify({
        stored: d.readStored('2026-12-31T20:15:07.000Z'),
        bare: d.readStored('2026-12-31').day,
        skipped: iso(d.buildLocal('2026-03-08', c(2, 30))),
        repeated: iso(d.buildLocal('2026-11-01', c(1, 30))),
        halfSkipped: iso(d.buildLocal('2026-10-04', c(2, 15))),
        day: d.addDays('2026-03-08', 1),
        diff: d.dayDiff('2026-10-31', '2026-11-02'),
        preserved: iso(d.buildLocal('2026-03-09', c(17, 5, 12))),
      }));
    `
    const out = execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script], {
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
    })
    return JSON.parse(out)
  }

  it.each([
    ['America/Los_Angeles', '2026-12-31', '2027'],
    ['Asia/Tokyo', '2027-01-01', '2027'],
    ['Europe/Berlin', '2026-12-31', '2027'],
  ])('displays and builds dates in %s', (tz, expectedDay) => {
    const result = run(tz)
    expect(result.stored.day).toBe(expectedDay)
    expect(result.stored.clock.second).toBe(7)
    expect(result.bare).toBe('2026-12-31')
    expect(result.day).toBe('2026-03-09')
    expect(result.diff).toBe(2)
  })

  it('rejects skipped DST times and chooses the earlier repeated time', () => {
    const la = run('America/Los_Angeles')
    expect(la.skipped).toBe('nonexistent')
    expect(la.repeated).toBe('2026-11-01T08:30:00.000Z')
    expect(la.preserved).toBe('2026-03-10T00:05:12.000Z')
    const tokyo = run('Asia/Tokyo')
    expect(tokyo.skipped).toBe('2026-03-07T17:30:00.000Z')
  })
})
