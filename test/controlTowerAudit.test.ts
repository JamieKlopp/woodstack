import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ACCENTS, ACCENT_KEYS, type AccentKey } from '../src/shared/accents'
import { DiffPreview } from '../src/client/approvalsDrawer'
import { WaypointLogotype } from '../src/client/logotype'
import {
  formatDiffTitle,
  formatDiffValue,
  formatFieldLabel,
  formatFullTimestamp,
  formatRelativeTime,
  formatSummaryText,
  formatSummaryTitle,
  parseDisplayDate,
} from '../src/client/controlTowerFormat'

const css = readFileSync(new URL('../src/client/styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')

type Rule = { selector: string; body: string }
const rules: Rule[] = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selector: m[1].trim().replace(/\s+/g, ' '),
  body: m[2],
}))

function rule(selector: string): string {
  return rules.filter((r) => r.selector === selector).map((r) => r.body).join(';')
}
function vars(selector: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of rule(selector).matchAll(/(--[\w-]+)\s*:\s*([^;]+);?/g)) out[m[1]] = m[2].trim()
  return out
}
function theme(accent: AccentKey, mode: 'light' | 'dark') {
  const paletteStart = css.indexOf('/* ====') >= 0 ? css.indexOf('Flexible Accent Palette v2 + adaptive') : 0
  const palette = css.slice(paletteStart, css.indexOf('}', css.indexOf('  --accent-base: #F43F5E;')))
  const base: Record<string, string> = {}
  for (const m of palette.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) base[m[1]] = m[2].trim()
  const t = {
    ...base,
    ...vars(':root[data-accent="' + accent + '"]'),
    ...(accent === 'coral-rose' ? rootAdapter() : {}),
    ...vars('.ct-root'),
    ...(mode === 'dark' ? vars(".ct-root[data-ct-mode='dark']") : {}),
  } as Record<string, string>
  const get = (name: string, depth = 0): string => {
    if (depth > 20) throw new Error('Cyclic token ' + name)
    const value = name.startsWith('--') ? t[name] : name
    if (value === undefined) throw new Error('Missing token ' + name)
    return value.replace(/var\((--[\w-]+)(?:\s*,\s*([^()]+))?\)/g, (_all, key: string, fallback?: string) => {
      if (t[key] !== undefined) return get(key, depth + 1)
      if (fallback) return fallback.trim()
      throw new Error('Missing token ' + key)
    })
  }
  return get
}
function rootAdapter(): Record<string, string> {
  const out: Record<string, string> = {}
  const start = css.indexOf('  --accent-base: #F43F5E;')
  const body = css.slice(start, css.indexOf('}', start))
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);?/g)) out[m[1]] = m[2].trim()
  return out
}

type RGBA = [number, number, number, number]
function over(a: RGBA, b: RGBA): RGBA {
  const alpha = a[3] + b[3] * (1 - a[3])
  if (alpha === 0) return [0, 0, 0, 0]
  return [0, 1, 2].map((i) => (a[i] * a[3] + b[i] * b[3] * (1 - a[3])) / alpha).concat(alpha) as RGBA
}
function color(c: string): RGBA {
  c = c.trim()
  if (c === 'transparent') return [0, 0, 0, 0]
  if (/^#[0-9a-f]{6}$/i.test(c)) return [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)).concat(1) as RGBA
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(c)
  if (rgb) {
    const p = rgb[1].split(',').map(Number)
    return [p[0], p[1], p[2], p[3] ?? 1]
  }
  const mix = /^color-mix\(in srgb,\s*(.+?)\s+(\d+(?:\.\d+)?)%,\s*(.+)\)$/i.exec(c)
  if (mix) {
    const a = color(mix[1])
    const b = color(mix[3])
    const w = Number(mix[2]) / 100
    const alpha = a[3] * w + b[3] * (1 - w)
    if (!alpha) return [0, 0, 0, 0]
    return [0, 1, 2].map((i) => (a[i] * a[3] * w + b[i] * b[3] * (1 - w)) / alpha).concat(alpha) as RGBA
  }
  throw new Error('Unsupported color: ' + c)
}
function luminance(c: RGBA): number {
  const [r, g, b] = c.slice(0, 3).map((v) => {
    const x = v / 255
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
function contrast(fg: string, bg: RGBA): number {
  const a = luminance(over(color(fg), bg))
  const b = luminance(bg)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

const modes = ['light', 'dark'] as const

describe('Control Tower theme contrast for all eight accents', () => {
  for (const accent of ACCENT_KEYS) {
    for (const mode of modes) {
      it(accent + ' / ' + mode, () => {
        const get = theme(accent, mode)
        const palette = ACCENTS[accent][mode]
        expect(get('--ws-accent').toLowerCase()).toBe(palette.accent.toLowerCase())
        expect(get('--ct-accent').toLowerCase()).toBe(get('--ws-accent').toLowerCase())
        expect(get('--ct-accent-cta').toLowerCase()).toBe(get('--ws-accent-button').toLowerCase())
        expect(get('--ct-accent-soft').toLowerCase()).toBe(get('--ws-accent-soft').toLowerCase())
        if (mode === 'dark') {
          expect(get('--ct-focus').toLowerCase()).toBe(get('--ws-accent-dark').toLowerCase())
          expect(get('--ws-accent-dark').toLowerCase()).toBe(ACCENTS[accent].dark.accent.toLowerCase())
        }

        for (const surface of ['--ct-bg', '--ct-surface', '--ct-surface-alt', '--ct-surface-hover']) {
          const bg = color(get(surface))
          const soft = over(color(get('--ws-accent-soft')), bg)
          for (const [label, background] of [[surface, bg], [surface + ' soft', soft]] as const) {
            const where = accent + ' ' + mode + ' on ' + label
            expect(contrast(get('--ct-focus'), background), 'focus ' + where).toBeGreaterThanOrEqual(3)
            expect(contrast(get('--ct-accent'), background), 'playhead ' + where).toBeGreaterThanOrEqual(3)
            // Control borders are measured against the surfaces surrounding the control.
            if (!label.endsWith('soft')) {
              expect(contrast(get('--ct-control-border'), background), 'border ' + where).toBeGreaterThanOrEqual(3)
            }
          }
          expect(contrast(get('--ct-ink-muted'), soft), 'selected subtitle').toBeGreaterThanOrEqual(4.5)
          expect(contrast(get('--ct-ink-muted'), bg), 'hover subtitle').toBeGreaterThanOrEqual(4.5)
          expect(contrast(get('--ct-accent-text'), soft), 'accent text ' + surface).toBeGreaterThanOrEqual(4.5)
        }
        expect(contrast(get('--ws-accent-button-ink'), color(get('--ws-accent-button')))).toBeGreaterThanOrEqual(4.5)
        expect(contrast(get('--ws-accent-button-hover-ink'), color(get('--ws-accent-button-hover')))).toBeGreaterThanOrEqual(4.5)
        for (const board of ACCENT_KEYS) {
          expect(contrast(get('--ct-board-' + board), color(get('--ct-surface'))), 'board ' + board).toBeGreaterThanOrEqual(3)
        }
      })
    }
  }

  it('uses the specified Cobalt dark focus color and scoped focus, border, and subtitle styles', () => {
    expect(theme('blueprint-cobalt', 'dark')('--ct-focus').toLowerCase()).toBe('#74b0f5')
    const focus = rules.filter((r) => r.selector.startsWith('.ct-root :is(button, a, [tabindex]')).map((r) => r.body).join(';')
    expect(focus).toMatch(/outline:\s*2px solid var\(--ct-focus\)/)
    expect(focus).toMatch(/outline-offset:\s*2px/)
    expect(rules.some((r) => r.selector.includes('.ct-cmd-box') && r.selector.includes('.ct-comms-input') && r.body.includes('var(--ct-control-border)'))).toBe(true)
    expect(rule('.ct-root .ct-gantt-row.is-selected .ct-strip-sub, .ct-root .ct-gantt-row:hover .ct-strip-sub, .ct-root .ct-gantt-row.is-on-freq .ct-strip-sub')).toContain('var(--ct-ink-muted)')
  })

  it('themes approval diffs and keeps dock, tablet, and motion rules', () => {
    expect(rule('.ct-root .proposal-diff')).toContain('var(--ct-surface-alt)')
    expect(rule('.ct-root .proposal-diff-before')).toContain('var(--ct-ink-muted)')
    expect(rule('.ct-root .proposal-diff-after')).toContain('var(--ct-ink)')
    for (const mode of modes) {
      const get = theme('coral-rose', mode)
      expect(contrast(get('--ct-ink-muted'), color(get('--ct-surface')))).toBeGreaterThanOrEqual(4.5)
      expect(contrast(get('--ct-ink'), color(get('--ct-surface')))).toBeGreaterThanOrEqual(4.5)
    }
    expect(rule('.ct-root .ct-comms-dock.is-expanded')).toContain('max-height: 132px')
    expect(rule('.ct-root .ct-comms-dock.has-readback')).toContain('max-height: 240px')
    expect(rule('.ct-root .ct-readback-content')).toContain('overflow-y: auto')
    expect(rule('.ct-root')).toContain('var(--ct-dock-h')
    expect(rule('.ct-bar.is-live-shimmer')).toMatch(/ct-calm-shimmer 8s/)
    expect(rule('.ct-bar.is-live-shimmer')).toContain('var(--ws-accent)')
    const reduced = css.slice(css.lastIndexOf('@media (prefers-reduced-motion: reduce)'))
    expect(reduced).toMatch(/\.ct-root \.ct-bar\.is-live-shimmer\s*\{[^}]*animation:\s*none/)

    const ct = css.slice(css.indexOf('.ct-root {'), css.indexOf('.card-bulk-check {'))
    // Per-board palette entries identify each board; every active UI accent uses shared tokens.
    const ui = ct.replace(/--ct-board-[a-z-]+: #[0-9a-f]{6};/gi, '')
    expect(ui).not.toMatch(/#(?:f43f5e|e11d48|be123c|fff1f2|fda4af|fb7185)\b/i)
    expect(ui).not.toMatch(/rgba?\(\s*(?:244\s*,\s*63\s*,\s*94|225\s*,\s*29\s*,\s*72)/i)
  })
})

describe('W-Joinery Monogram binding', () => {
  it('binds the truss to currentColor and the signal to var(--ws-accent)', () => {
    const html = renderToStaticMarkup(createElement(WaypointLogotype, { tone: 'dark', className: 'ct-logo' }))
    expect(html).toMatch(/<polygon class="ws-truss"[^>]*fill="currentColor"/)
    expect(html).toMatch(/<polygon class="ws-signal"[^>]*fill="var\(--ws-accent, #F43F5E\)"/)
    expect(rule('.wp-mark .ws-truss')).toMatch(/fill:\s*currentColor/)
    expect(rule('.wp-mark .ws-signal')).toContain('fill: var(--ws-accent, #F43F5E)')
    expect(rule('.wp-logotype.wp-dark')).toContain('color: #111318')
    expect(rule('.wp-logotype.wp-dark')).toContain('--ws-accent: var(--brand-signal, #F43F5E)')
    expect(rule('.wp-logotype.wp-light')).toContain('color: #FFFFFF')
    expect(rule('.wp-logotype.wp-light')).toContain('--ws-accent: var(--brand-signal-dark, #F43F5E)')
    expect(read('../src/client/controlTower.tsx')).toContain(
      "<WaypointLogotype tone={ctMode === 'dark' ? 'light' : 'dark'} className=\"ct-logo\" />",
    )
  })

  it('uses the same binding for the other adaptive marks', () => {
    for (const p of ['../src/client/public/brand/mark-adaptive.svg', '../src/client/public/brand/wordmark-adaptive.svg']) {
      const svg = read(p)
      expect(svg, p).toMatch(/<polygon class="ws-truss"[^>]*fill="currentColor"/)
      expect(svg, p).toMatch(/<polygon class="ws-signal"[^>]*fill="var\(--ws-accent, #F43F5E\)"/)
    }
    const connector = read('../src/server/http/connectors.ts')
    expect(connector).toMatch(/\.mark \.ws-truss\s*\{\s*fill:\s*currentColor/)
    expect(connector).toMatch(/\.mark \.ws-signal\s*\{\s*fill:\s*var\(--ws-accent/)
  })
})

describe('Control Tower readable labels and times', () => {
  const now = Date.parse('2026-12-28T20:00:00.000Z')
  const opts = { now, locale: 'en-US', timeZone: 'America/Los_Angeles' }

  it('turns field and gate keys into readable labels', () => {
    expect(formatFieldLabel('dueAt')).toBe('Due date')
    expect(formatFieldLabel('startAt')).toBe('Start date')
    expect(formatFieldLabel('cardTitle')).toBe('Card')
    expect(formatFieldLabel('percentComplete')).toBe('Progress')
    expect(formatFieldLabel('schedule_shift')).toBe('Schedule shift')
    expect(formatFieldLabel('custom_field_name')).toBe('Custom field name')
    expect(formatFieldLabel('targetBoardUrl')).toBe('Target board URL')
    expect(formatFieldLabel('constructor')).toBe('Constructor')
  })

  it('formats past and future relative times', () => {
    expect(formatRelativeTime('2026-12-28T19:59:50Z', opts)).toBe('just now')
    expect(formatRelativeTime('2026-12-28T19:55:00Z', opts)).toBe('5 minutes ago')
    expect(formatRelativeTime('2026-12-28T22:00:00Z', opts)).toBe('in 2 hours')
    expect(formatRelativeTime('2026-12-27T20:00:00Z', opts)).toBe('yesterday')
    expect(formatRelativeTime('2026-12-29T20:00:00Z', opts)).toBe('tomorrow')
    expect(formatRelativeTime('2026-12-31T20:00:00Z', opts)).toBe('in 3 days')
    expect(formatRelativeTime('2026-12-29T20:00:00Z', { ...opts, locale: 'fr-FR' })).toBe('demain')
    expect(formatRelativeTime(null, opts)).toBe('—')
    expect(formatRelativeTime('not a date', opts)).toBe('not a date')
  })

  it('shows full local timestamps with a time zone in tooltips', () => {
    const full = formatFullTimestamp('2026-12-29T01:57:54.609Z', opts)
    expect(full).toContain('December 28, 2026')
    expect(full).toContain('5:57:54')
    expect(full).toContain('PM')
    expect(full).toContain('PST')
    const german = formatFullTimestamp('2026-12-29T01:57:54.609Z', { locale: 'de-DE', timeZone: 'Europe/Berlin' })
    expect(german).toContain('Dezember')
    expect(german).toContain('2:57:54')
    expect(parseDisplayDate('2026-02-31')).toBeNull()
  })

  it('rewrites timestamps in summaries without changing other text', () => {
    const text = 'Update "Launch": due date 2026-12-28T22:00:00.000Z -> 2026-12-29T20:00:00Z'
    expect(formatSummaryText(text, opts)).toBe('Update "Launch": due date in 2 hours -> tomorrow')
    expect(formatSummaryTitle(text, opts)).toContain('PST')
    expect(formatSummaryText('Drafting help center articles', opts)).toBe('Drafting help center articles')
    expect(formatDiffValue(true, 'archived', opts)).toBe('Yes')
    expect(formatDiffValue(null, 'dueAt', opts)).toBe('—')
    expect(formatDiffValue(0, 'index', opts)).toBe('0')
    expect(formatDiffValue('2026-12-29', 'dueAt', opts)).toBe(formatRelativeTime('2026-12-29', opts))
    expect(formatDiffValue('2026-12-29', 'dueAt', opts)).not.toBe('2026-12-29')
    expect(formatDiffValue('2026-12-29', 'title', opts)).toBe('2026-12-29')
    expect(formatDiffTitle('2026-12-29T01:57:54Z', 'dueAt', opts)).toContain('PST')
  })

  it('renders readable approval diffs and keeps unchanged fields available', () => {
    const html = renderToStaticMarkup(
      createElement(DiffPreview, {
        before: { cardTitle: 'Launch', dueAt: '2026-12-29T01:57:54Z' },
        after: { cardTitle: 'Launch', dueAt: '2026-12-30T03:57:54Z' },
        compact: true,
      }),
    )
    expect(html).toContain('>Due date<')
    expect(html).toContain('dateTime="2026-12-29T01:57:54Z"')
    expect(html).toContain('1 unchanged field')
    expect(html).toContain('>Card<')
    const visible = html.replace(/<[^>]+>/g, ' ')
    expect(visible).not.toContain('>dueAt<')
    expect(visible).not.toMatch(/\d{4}-\d{2}-\d{2}T/)
  })
})
