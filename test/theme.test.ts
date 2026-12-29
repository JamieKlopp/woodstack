import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/server/config'
import { createCtx } from '../src/server/context'
import { migrationSource } from '../src/server/db/schema'
import { BOARD_THEMES, BOARD_THEME_KEYS, boardTheme } from '../src/shared/palette'
import { api, asUser, json, login, makeApp } from './helpers'

async function workspace() {
  const t = makeApp()
  const avery = await asUser(t.app, t.password, 'Avery Chen', 'avery')
  const rileyCookie = await login(t.app, t.password)
  const rileyRes = await api(t.app, rileyCookie, '/api/session/identity', json({ displayName: 'Riley Okonkwo', username: 'riley' }))
  expect(rileyRes.status).toBe(201)
  return { ...t, avery, riley: rileyCookie, rileyId: rileyRes.data.me.id as string }
}

const patch = (body: unknown): RequestInit => ({
  method: 'PATCH',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

describe('built-in palette', () => {
  it('ships the Coral-Rose default theme and no instance themes', () => {
    expect(BOARD_THEMES.default.name).toBe('Coral-Rose')
    expect(BOARD_THEME_KEYS).not.toContain('brand')
    expect(boardTheme(null)).toBe('default')
    expect(boardTheme('other')).toBe('default')
  })
})

describe('board theme', () => {
  it('defaults to the default theme and persists a curated theme with its canvas', async () => {
    const t = await workspace()
    try {
      const created = await api(t.app, t.avery, '/api/boards', json({ title: 'Launch Plan', template: 'standard' }))
      const boardId = created.data.id as string
      expect(created.data.theme).toBe('default')

      const themed = await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ theme: 'midnight' }))
      expect(themed.status).toBe(200)
      expect(themed.data.theme).toBe('midnight')
      expect(themed.data.background.color).toBe(BOARD_THEMES.midnight.canvas)

      const snap = await api(t.app, t.avery, `/api/boards/${boardId}`)
      expect(snap.data.board.theme).toBe('midnight')
      const list = await api(t.app, t.avery, '/api/boards')
      const boards = Array.isArray(list.data) ? list.data : list.data.boards
      expect(boards.find((b: { id: string }) => b.id === boardId).theme).toBe('midnight')

      // An individual background color changes only the canvas; the theme stays.
      const shale = await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ backgroundColor: '#717760' }))
      expect(shale.data.theme).toBe('midnight')
      expect(shale.data.background.color).toBe('#717760')

      // Theme and background in one request: the explicit background wins.
      const both = await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ theme: 'midnight', backgroundColor: '#cf4520' }))
      expect(both.data.background.color).toBe('#cf4520')

      // Back to Default clears a curated theme canvas.
      await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ theme: 'midnight' }))
      const back = await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ theme: 'default' }))
      expect(back.data.theme).toBe('default')
      expect(back.data.background.color).toBeNull()

      // Back to Default keeps a background that is not a theme canvas.
      await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ theme: 'midnight' }))
      await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ backgroundColor: '#123456' }))
      const kept = await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ theme: 'default' }))
      expect(kept.data.background.color).toBe('#123456')
    } finally {
      t.cleanup()
    }
  })

  it('rejects unknown themes and non-admin changes', async () => {
    const t = await workspace()
    try {
      const created = await api(t.app, t.avery, '/api/boards', json({ title: 'Shared', template: 'standard', visibility: 'workspace' }))
      const boardId = created.data.id as string
      const bad = await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ theme: 'neon' }))
      expect(bad.status).toBe(400)
      const riley = await api(t.app, t.riley, `/api/boards/${boardId}`, patch({ theme: 'midnight' }))
      expect([403, 404]).toContain(riley.status)
      const snap = await api(t.app, t.avery, `/api/boards/${boardId}`)
      expect(snap.data.board.theme).toBe('default')
    } finally {
      t.cleanup()
    }
  })

  it('shows the theme in the read-only Miro embed data and copies it with the board', async () => {
    const t = await workspace()
    try {
      const created = await api(t.app, t.avery, '/api/boards', json({ title: 'Embed me', template: 'standard' }))
      const boardId = created.data.id as string
      await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ theme: 'midnight' }))
      const made = await api(t.app, t.avery, `/api/boards/${boardId}/embed`, json({}))
      expect(made.status).toBe(200)
      const embed = await t.app.request(`/embed/api/boards/${boardId}?token=${made.data.token}`)
      expect(embed.status).toBe(200)
      const payload = (await embed.json()) as { snapshot: { board: { theme: string } } }
      expect(payload.snapshot.board.theme).toBe('midnight')

      const copy = await api(t.app, t.avery, `/api/boards/${boardId}/copy`, json({ title: 'Embed me copy' }))
      expect([200, 201]).toContain(copy.status)
      expect(copy.data.theme).toBe('midnight')
    } finally {
      t.cleanup()
    }
  })
})

describe('theme migration', () => {
  it('adds the theme column to a version-5 database and keeps existing boards on the default theme', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'waypoint-theme-'))
    try {
      const config = loadConfig({ WAYPOINT_PASSWORD: 'correct horse battery', WAYPOINT_SEED: 'none', WAYPOINT_DATA_DIR: dir })
      const raw = new DatabaseSync(config.dbPath)
      for (let v = 0; v < 5; v++) raw.exec(migrationSource(v))
      raw.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
      raw.exec('INSERT INTO schema_version (version) VALUES (5)')
      raw.exec(`INSERT INTO workspaces (id, name, created_at) VALUES ('ws_main', 'Kept', '2020-01-01T00:00:00.000Z')`)
      raw.exec(
        `INSERT INTO boards (id, workspace_id, title, visibility, created_at, updated_at, activity_at, background_color)
         VALUES ('bd_old', 'ws_main', 'Existing board', 'workspace', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', '#e8a317')`,
      )
      raw.close()
      const ctx = createCtx(config)
      expect(ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(29)
      const row = ctx.db.get<{ theme: string; background_color: string }>('SELECT theme, background_color FROM boards WHERE id = ?', ['bd_old'])
      expect(row?.theme).toBe('default')
      expect(row?.background_color).toBe('#e8a317')
      ctx.db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('curated board themes', () => {
  it('offers the default theme and eight curated themes with preview swatches', () => {
    expect(BOARD_THEME_KEYS).toEqual(['default', 'signal-orange', 'ochre-amber', 'timber-pine', 'lagoon-teal', 'blueprint-cobalt', 'plum-iris', 'carbon-mono', 'cobalt', 'coral', 'terracotta', 'cedar', 'coastal', 'lavender', 'midnight', 'forest'])
    for (const key of BOARD_THEME_KEYS) {
      const info = BOARD_THEMES[key]
      expect(info.name.length).toBeGreaterThan(0)
      expect(info.mood.length).toBeGreaterThan(0)
      for (const hex of Object.values(info.preview)) expect(hex).toMatch(/^#[0-9a-f]{6}$/)
    }
    expect(boardTheme('midnight')).toBe('midnight')
    expect(boardTheme('#829995')).toBe('default')
  })

  it('keeps text readable (WCAG AA) on every curated theme surface', () => {
    const lum = (hex: string) => {
      const ch = (o: number) => {
        const v = parseInt(hex.slice(o, o + 2), 16) / 255
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5)
    }
    const contrast = (a: string, b: string) => {
      const x = lum(a)
      const y = lum(b)
      return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
    }
    const css = readFileSync(new URL('../src/client/styles.css', import.meta.url), 'utf8')
    for (const key of ['cobalt', 'coral', 'terracotta', 'cedar', 'coastal', 'lavender', 'midnight', 'forest']) {
      const start = css.indexOf(`.app[data-theme="${key}"]`)
      expect(start).toBeGreaterThan(-1)
      const block = css.slice(start, css.indexOf('}', start))
      const v = (name: string) => {
        const m = block.match(new RegExp(`${name}: (#[0-9a-f]{6})`))
        expect(m, `${key} ${name}`).toBeTruthy()
        return m![1]
      }
      const text = v('--th-text')
      const muted = v('--th-muted')
      for (const surface of ['--th-bg', '--th-list', '--th-card', '--th-modal', '--th-surface-2', '--th-input']) {
        expect(contrast(text, v(surface)), `${key} text on ${surface}`).toBeGreaterThanOrEqual(4.5)
        expect(contrast(muted, v(surface)), `${key} muted on ${surface}`).toBeGreaterThanOrEqual(4.5)
      }
      expect(contrast(v('--th-accent-text'), v('--th-accent')), `${key} accent button`).toBeGreaterThanOrEqual(4.5)
      expect(contrast(v('--th-topbar-text'), v('--th-topbar')), `${key} top bar`).toBeGreaterThanOrEqual(4.5)
      expect(v('--th-bg')).toBe(BOARD_THEMES[key].canvas)
    }
  })

  it('saves a curated theme, paints its canvas, and clears it when returning to Classic', async () => {
    const t = await workspace()
    try {
      const created = await api(t.app, t.avery, '/api/boards', json({ title: 'Themed', template: 'standard', visibility: 'workspace' }))
      const boardId = created.data.id as string
      const dark = await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ theme: 'midnight' }))
      expect(dark.status).toBe(200)
      expect(dark.data.theme).toBe('midnight')
      expect(dark.data.background.color).toBe(BOARD_THEMES.midnight.canvas)
      const earthy = await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ theme: 'terracotta' }))
      expect(earthy.data.theme).toBe('terracotta')
      expect(earthy.data.background.color).toBe(BOARD_THEMES.terracotta.canvas)
      const custom = await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ backgroundColor: '#123456' }))
      expect(custom.data.theme).toBe('terracotta')
      expect(custom.data.background.color).toBe('#123456')
      const kept = await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ theme: 'default' }))
      expect(kept.data.theme).toBe('default')
      expect(kept.data.background.color).toBe('#123456')

      await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ theme: 'coastal' }))
      const back = await api(t.app, t.avery, `/api/boards/${boardId}`, patch({ theme: 'default' }))
      expect(back.data.background.color).toBeNull()

      const fresh = await api(t.app, t.avery, '/api/boards', json({ title: 'Dark from start', template: 'blank', theme: 'forest' }))
      expect(fresh.status).toBe(201)
      expect(fresh.data.theme).toBe('forest')
      expect(fresh.data.background.color).toBe(BOARD_THEMES.forest.canvas)
      const bad = await api(t.app, t.avery, '/api/boards', json({ title: 'Bad theme', template: 'blank', theme: 'neon' }))
      expect(bad.status).toBe(400)
    } finally {
      t.cleanup()
    }
  })
})
