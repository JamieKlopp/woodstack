import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ACCENTS, ACCENT_KEYS, accentForTheme, isAccentTheme, nearestAccent } from '../src/shared/accents'
import { BOARD_THEMES, BOARD_THEME_KEYS, boardTheme } from '../src/shared/palette'
import { api, asUser, json, makeApp } from './helpers'

const css = readFileSync(new URL('../src/client/styles.css', import.meta.url), 'utf8')
const logotype = readFileSync(new URL('../src/client/logotype.tsx', import.meta.url), 'utf8')

const patch = (body: unknown): RequestInit => ({
  method: 'PATCH',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

function block(selector: string): string {
  const start = css.indexOf(selector + ' {')
  expect(start, selector).toBeGreaterThan(-1)
  return css.slice(start, css.indexOf('}', start)).toLowerCase()
}

describe('flexible accent palette v2', () => {
  it('defines the eight bespoke accents with the locked light and dark tokens', () => {
    expect(ACCENT_KEYS).toEqual([
      'coral-rose',
      'signal-orange',
      'ochre-amber',
      'timber-pine',
      'lagoon-teal',
      'blueprint-cobalt',
      'plum-iris',
      'carbon-mono',
    ])
    const want: Record<string, [string, string, string, string]> = {
      // light base, light button, dark companion, dark button
      'coral-rose': ['#F43F5E', '#E11D48', '#F43F5E', '#F43F5E'],
      'signal-orange': ['#EA580C', '#EA580C', '#EA580C', '#EA580C'],
      'ochre-amber': ['#B45309', '#B45309', '#F59E0B', '#F59E0B'],
      'timber-pine': ['#2B6B2A', '#2B6B2A', '#4ADE80', '#4ADE80'],
      'lagoon-teal': ['#0F766E', '#0F766E', '#2DD4BF', '#2DD4BF'],
      'blueprint-cobalt': ['#0E5CAD', '#0E5CAD', '#74B0F5', '#74B0F5'],
      'plum-iris': ['#8B2D8A', '#8B2D8A', '#D48FD9', '#D48FD9'],
      'carbon-mono': ['#111318', '#111318', '#E2E8F0', '#E2E8F0'],
    }
    for (const key of ACCENT_KEYS) {
      const a = ACCENTS[key]
      expect([a.light.accent, a.light.button, a.dark.accent, a.dark.button], key).toEqual(want[key])
      expect(a.light.signal).toBe(a.light.accent)
      expect(a.dark.signal).toBe(a.dark.accent)
    }
    // Coral-Rose buttons: white label on #E11D48 (light), Carbon label on #F43F5E (dark).
    expect(ACCENTS['coral-rose'].light.buttonInk).toBe('#FFFFFF')
    expect(ACCENTS['coral-rose'].light.buttonHover).toBe('#BE123C')
    expect(ACCENTS['coral-rose'].dark.buttonInk).toBe('#111318')
  })

  it('defaults the in-app brand accent to Coral-Rose', () => {
    const rootStart = css.lastIndexOf(':root {')
    const root = css.slice(rootStart, css.indexOf('}', rootStart)).toLowerCase()
    expect(root).toContain('--brand-signal: #f43f5e')
    expect(root).toContain('--btn-accent: #e11d48')
    expect(root).toContain('--btn-accent-ink: #ffffff')
    expect(BOARD_THEMES.default.name).toBe('Coral-Rose')
    expect(BOARD_THEMES.default.preview.accent).toBe('#f43f5e')
    expect(css).toContain('.primary { background: var(--btn-accent, #E11D48); color: var(--btn-accent-ink, #FFFFFF);')
  })

  it('wires every accent into the stylesheet with light and dark-surface tokens', () => {
    for (const key of ACCENT_KEYS) {
      if (key === 'coral-rose') continue
      const b = block(`:root[data-accent="${key}"]`)
      const a = ACCENTS[key]
      expect(b, key).toContain(`--brand-signal: ${a.light.signal.toLowerCase()}`)
      expect(b, key).toContain(`--btn-accent: ${a.light.button.toLowerCase()}`)
      expect(b, key).toContain(`--brand-signal-dark: ${a.dark.signal.toLowerCase()}`)
      expect(b, key).toContain(`--btn-accent-dark: ${a.dark.button.toLowerCase()}`)
    }
  })

  it('offers the accents in the theme picker with real color previews and keeps the older themes', () => {
    for (const key of ['signal-orange', 'ochre-amber', 'timber-pine', 'lagoon-teal', 'blueprint-cobalt', 'plum-iris', 'carbon-mono']) {
      expect(BOARD_THEME_KEYS).toContain(key)
      expect(BOARD_THEMES[key].preview.accent).toBe(ACCENTS[key as keyof typeof ACCENTS].light.accent.toLowerCase())
      expect(BOARD_THEMES[key].canvas).toBeNull()
    }
    for (const key of ['cobalt', 'coral', 'terracotta', 'cedar', 'coastal', 'lavender', 'midnight', 'forest']) {
      expect(BOARD_THEME_KEYS).toContain(key)
      expect(boardTheme(key)).toBe(key)
    }
    const picker = readFileSync(new URL('../src/client/themePicker.tsx', import.meta.url), 'utf8')
    expect(picker).toContain('accent={info.preview.accent}')
    expect(css).toContain('.theme-picker .theme-preview {')
  })

  it('keeps older saved theme keys working and maps them to an accent for the mark', () => {
    expect(boardTheme('coral-rose')).toBe('default')
    expect(boardTheme('signal-orange')).toBe('signal-orange')
    expect(boardTheme('midnight')).toBe('midnight')
    expect(boardTheme('nonsense')).toBe('default')
    expect(accentForTheme('default')).toBe('coral-rose')
    expect(accentForTheme(null)).toBe('coral-rose')
    expect(accentForTheme('cobalt')).toBe('blueprint-cobalt')
    expect(accentForTheme('coral')).toBe('coral-rose')
    expect(accentForTheme('cedar')).toBe('ochre-amber')
    expect(accentForTheme('terracotta')).toBe('ochre-amber')
    expect(accentForTheme('coastal')).toBe('lagoon-teal')
    expect(accentForTheme('lavender')).toBe('plum-iris')
    expect(accentForTheme('midnight')).toBe('blueprint-cobalt')
    expect(accentForTheme('forest')).toBe('timber-pine')
    expect(accentForTheme('plum-iris')).toBe('plum-iris')
    expect(isAccentTheme('default')).toBe(true)
    expect(isAccentTheme('timber-pine')).toBe(true)
    expect(isAccentTheme('midnight')).toBe(false)
    expect(nearestAccent('#1d4ed8')).toBe('blueprint-cobalt')
    expect(nearestAccent('#7c3aed')).toBe('plum-iris')
    expect(nearestAccent('#16a34a')).toBe('timber-pine')
    expect(nearestAccent('#808080')).toBe('carbon-mono')
  })

  it('draws the adaptive W-Joinery Monogram whose signal beam follows --ws-accent and whose truss follows the surface', () => {
    expect(logotype).toContain('className="ws-truss"')
    expect(logotype).toContain('className="ws-signal"')
    expect(logotype).toContain('points="35,96 109,96 164,287.3 219,96 293,96 327.2,214.9 290.2,343.6 256,224.7 201,416 127,416"')
    expect(logotype).toContain('points="403,96 477,96 385,416 311,416"')
    expect(logotype).toContain('fill="currentColor"')
    expect(logotype).toContain('fill="var(--ws-accent, #F43F5E)"')
    expect(logotype).not.toContain('className="signal"')
    expect(logotype).not.toContain('--wp-mark-tile')
    expect(css).toContain('.wp-mark .ws-truss { fill: currentColor; }')
    expect(css).toContain('.wp-mark .ws-signal { fill: var(--ws-accent, #F43F5E); }')
    expect(css).toContain('.wp-logotype.wp-light { --ws-accent: var(--brand-signal-dark, #F43F5E); color: #FFFFFF; }')
    expect(css).toContain('.wp-logotype.wp-dark { --ws-accent: var(--brand-signal, #F43F5E); color: #111318; }')
    expect(css).toContain('letter-spacing: -0.032em;')
    // Every accent defines both surface signal colors that --ws-accent binds to.
    for (const key of ['signal-orange', 'ochre-amber', 'timber-pine', 'lagoon-teal', 'blueprint-cobalt', 'plum-iris', 'carbon-mono']) {
      const block = css.slice(css.indexOf(':root[data-accent="' + key + '"]'))
      const body = block.slice(0, block.indexOf('}'))
      expect(body, key).toContain('--brand-signal:')
      expect(body, key).toContain('--brand-signal-dark:')
    }
  })

  it('saves accent themes, accepts the coral-rose alias, and keeps legacy themes', async () => {
    const t = makeApp()
    try {
      const avery = await asUser(t.app, t.password, 'Avery Chen', 'avery')
      const created = await api(t.app, avery, '/api/boards', json({ title: 'Accents', template: 'standard', visibility: 'workspace' }))
      const id = created.data.id as string
      expect(created.data.theme).toBe('default')
      for (const key of ['signal-orange', 'timber-pine', 'carbon-mono']) {
        const r = await api(t.app, avery, `/api/boards/${id}`, patch({ theme: key }))
        expect(r.status, key).toBe(200)
        expect(r.data.theme).toBe(key)
      }
      const dark = await api(t.app, avery, `/api/boards/${id}`, patch({ theme: 'midnight' }))
      expect(dark.data.background.color).toBe(BOARD_THEMES.midnight.canvas)
      // Switching from a dark curated theme to an accent clears the curated canvas.
      const pine = await api(t.app, avery, `/api/boards/${id}`, patch({ theme: 'timber-pine' }))
      expect(pine.data.theme).toBe('timber-pine')
      expect(pine.data.background.color).toBeNull()
      const legacy = await api(t.app, avery, `/api/boards/${id}`, patch({ theme: 'lavender' }))
      expect(legacy.data.theme).toBe('lavender')
      expect(legacy.data.background.color).toBe(BOARD_THEMES.lavender.canvas)
      const alias = await api(t.app, avery, `/api/boards/${id}`, patch({ theme: 'coral-rose' }))
      expect(alias.status).toBe(200)
      expect(alias.data.theme).toBe('default')
      const fresh = await api(t.app, avery, '/api/boards', json({ title: 'Pine from start', template: 'blank', theme: 'lagoon-teal' }))
      expect(fresh.status).toBe(201)
      expect(fresh.data.theme).toBe('lagoon-teal')
      const bad = await api(t.app, avery, `/api/boards/${id}`, patch({ theme: 'neon' }))
      expect(bad.status).toBe(400)
    } finally {
      t.cleanup()
    }
  })
})
