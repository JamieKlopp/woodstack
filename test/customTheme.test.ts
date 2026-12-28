
import { describe, expect, it } from 'vitest'
import { THEME_PRESET_TOKENS, THEME_TOKEN_KEYS } from '../src/shared/customTheme'
import { api, asUser, json, makeApp } from './helpers'

const patch = (body: unknown): RequestInit => ({
  method: 'PATCH',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})
const del: RequestInit = { method: 'DELETE' }

async function workspace() {
  const t = makeApp()
  const avery = await asUser(t.app, t.password, 'Avery Chen', 'avery')
  return { ...t, avery }
}

describe('custom theme designer', () => {
  it('migration 12 creates the custom_themes table and moves the schema to version 12', async () => {
    const t = makeApp()
    try {
      expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(25)
      const cols = t.ctx.db.all<{ name: string }>('PRAGMA table_info(custom_themes)').map((c) => c.name)
      expect(cols).toEqual(['id', 'name', 'tokens_json', 'created_by', 'created_at', 'updated_at'])
    } finally {
      t.cleanup()
    }
  })

  it('requires sign-in and validates the name and every #rrggbb color', async () => {
    const t = await workspace()
    try {
      const anon = await t.app.request('/api/themes/custom')
      expect(anon.status).toBe(401)
      const tokens = { ...THEME_PRESET_TOKENS.cobalt }
      expect(THEME_TOKEN_KEYS.length).toBe(25)
      const noName = await api(t.app, t.avery, '/api/themes/custom', json({ name: '   ', tokens }))
      expect(noName.status).toBe(400)
      const badHex = await api(t.app, t.avery, '/api/themes/custom', json({ name: 'Bad', tokens: { ...tokens, accent: 'blue' } }))
      expect(badHex.status).toBe(400)
      const short = await api(t.app, t.avery, '/api/themes/custom', json({ name: 'Short', tokens: { ...tokens, bg: '#fff' } }))
      expect(short.status).toBe(400)
      const missing = { ...tokens } as Record<string, string>
      delete missing.topbar
      const miss = await api(t.app, t.avery, '/api/themes/custom', json({ name: 'Missing', tokens: missing }))
      expect(miss.status).toBe(400)
      const list = await api(t.app, t.avery, '/api/themes/custom')
      expect(list.data.themes).toEqual([])
    } finally {
      t.cleanup()
    }
  })

  it('creates, lists, renames, and recolors a custom theme, and applies it to a board', async () => {
    const t = await workspace()
    try {
      const tokens = { ...THEME_PRESET_TOKENS.forest, accent: '#ABCDEF' }
      const created = await api(t.app, t.avery, '/api/themes/custom', json({ name: '  Night   Shift ', tokens }))
      expect(created.status).toBe(201)
      expect(created.data.name).toBe('Night Shift')
      expect(created.data.tokens.accent).toBe('#abcdef')
      expect(created.data.key).toBe('custom:' + created.data.id)
      const list = await api(t.app, t.avery, '/api/themes/custom')
      expect(list.data.themes.map((x: { name: string }) => x.name)).toEqual(['Night Shift'])

      const board = await api(t.app, t.avery, '/api/boards', json({ title: 'Custom', template: 'blank' }))
      const boardId = board.data.id as string
      const applied = await api(t.app, t.avery, '/api/boards/' + boardId, patch({ theme: created.data.key }))
      expect(applied.status).toBe(200)
      expect(applied.data.theme).toBe(created.data.key)
      expect(applied.data.background.color).toBe(THEME_PRESET_TOKENS.forest.bg)

      const snap = await api(t.app, t.avery, '/api/boards/' + boardId)
      expect(snap.data.board.theme).toBe(created.data.key)
      expect(snap.data.customThemes).toHaveLength(1)
      expect(snap.data.customThemes[0].tokens.bg).toBe(THEME_PRESET_TOKENS.forest.bg)
      const boards = await api(t.app, t.avery, '/api/boards')
      expect(boards.data.customThemes).toHaveLength(1)

      const renamed = await api(t.app, t.avery, '/api/themes/custom/' + created.data.id, patch({ name: 'Night Crew' }))
      expect(renamed.status).toBe(200)
      expect(renamed.data.name).toBe('Night Crew')
      const recolored = await api(
        t.app,
        t.avery,
        '/api/themes/custom/' + created.data.id,
        patch({ tokens: { ...THEME_PRESET_TOKENS.midnight } }),
      )
      expect(recolored.data.tokens.bg).toBe(THEME_PRESET_TOKENS.midnight.bg)
      const after = await api(t.app, t.avery, '/api/boards/' + boardId)
      expect(after.data.board.background.color).toBe(THEME_PRESET_TOKENS.midnight.bg)
      const badPatch = await api(t.app, t.avery, '/api/themes/custom/' + created.data.id, patch({ tokens: { ...tokens, card: '#12345g' } }))
      expect(badPatch.status).toBe(400)

      const unknown = await api(t.app, t.avery, '/api/boards/' + boardId, patch({ theme: 'custom:th_doesnotexist' }))
      expect(unknown.status).toBe(400)

      const fromStart = await api(t.app, t.avery, '/api/boards', json({ title: 'Custom start', template: 'blank', theme: created.data.key }))
      expect(fromStart.status).toBe(201)
      expect(fromStart.data.theme).toBe(created.data.key)
    } finally {
      t.cleanup()
    }
  })

  it('deleting a custom theme resets boards using it to the default theme', async () => {
    const t = await workspace()
    try {
      const created = await api(t.app, t.avery, '/api/themes/custom', json({ name: 'Temp', tokens: THEME_PRESET_TOKENS.lavender }))
      const board = await api(t.app, t.avery, '/api/boards', json({ title: 'Uses temp', template: 'blank', theme: created.data.key }))
      const boardId = board.data.id as string
      expect(board.data.theme).toBe(created.data.key)
      const other = await api(t.app, t.avery, '/api/boards', json({ title: 'Other', template: 'blank', theme: 'coastal' }))
      const removed = await api(t.app, t.avery, '/api/themes/custom/' + created.data.id, del)
      expect(removed.status).toBe(200)
      expect(removed.data.resetBoardIds).toEqual([boardId])
      const snap = await api(t.app, t.avery, '/api/boards/' + boardId)
      expect(snap.data.board.theme).toBe('default')
      expect(snap.data.board.background.color).toBeNull()
      expect(snap.data.customThemes).toEqual([])
      const untouched = await api(t.app, t.avery, '/api/boards/' + other.data.id)
      expect(untouched.data.board.theme).toBe('coastal')
      const again = await api(t.app, t.avery, '/api/themes/custom/' + created.data.id, del)
      expect(again.status).toBe(404)
    } finally {
      t.cleanup()
    }
  })

  it('going back to the default theme clears a custom theme background', async () => {
    const t = await workspace()
    try {
      const created = await api(t.app, t.avery, '/api/themes/custom', json({ name: 'Cedar copy', tokens: THEME_PRESET_TOKENS.cedar }))
      const board = await api(t.app, t.avery, '/api/boards', json({ title: 'Back', template: 'blank', theme: created.data.key }))
      const back = await api(t.app, t.avery, '/api/boards/' + board.data.id, patch({ theme: 'default' }))
      expect(back.data.theme).toBe('default')
      expect(back.data.background.color).toBeNull()
    } finally {
      t.cleanup()
    }
  })
})
