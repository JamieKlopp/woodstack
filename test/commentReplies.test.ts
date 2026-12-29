import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import { migrate, migrationSource } from '../src/server/db/schema'

let current: TestApp | null = null
afterEach(() => {
  current?.cleanup()
  current = null
})

async function setup() {
  const t = (current = makeApp())
  const morgan = await asUser(t.app, t.password, 'Morgan Reed', 'morgan')
  const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan')
  const riley = await asUser(t.app, t.password, 'Riley Okonkwo', 'riley')
  const morganId = (await api(t.app, morgan, '/api/session')).data.me.id as string
  const jordanId = (await api(t.app, jordan, '/api/session')).data.me.id as string
  const board = await api(t.app, morgan, '/api/boards', json({ title: 'Threads', template: 'standard' }))
  const boardId = board.data.id as string
  const snap = await api(t.app, morgan, `/api/boards/${boardId}`)
  const listId = snap.data.lists[0].id as string
  const made = await api(t.app, morgan, `/api/lists/${listId}/cards`, json({ title: 'Card A' }))
  const cardId = made.data.cards[0].id as string
  const made2 = await api(t.app, morgan, `/api/lists/${listId}/cards`, json({ title: 'Card B' }))
  const otherCardId = made2.data.cards.find((c: { title: string }) => c.title === 'Card B').id as string
  return { t, morgan, jordan, riley, morganId, jordanId, boardId, cardId, otherCardId }
}

async function notes(t: TestApp, cookie: string) {
  const r = await api(t.app, cookie, '/api/notifications')
  return r.data.notifications as Array<{ type: string; cardId: string | null }>
}

describe('threaded comment replies', () => {
  it('migration 14 adds parent_comment_id and its index', () => {
    const t = (current = makeApp())
    expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(29)
    const cols = t.ctx.db.all<{ name: string }>('PRAGMA table_info(comments)').map((c) => c.name)
    expect(cols).toContain('parent_comment_id')
    const idx = t.ctx.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'comments'").map((i) => i.name)
    expect(idx).toContain('comments_parent')
    const fk = t.ctx.db.all<{ table: string; from: string; on_delete: string }>('PRAGMA foreign_key_list(comments)')
    expect(fk.some((f) => f.from === 'parent_comment_id' && f.table === 'comments' && f.on_delete === 'SET NULL')).toBe(true)
    expect(migrationSource(13)).toContain('parent_comment_id')
    expect(typeof migrate).toBe('function')
  })

  it('creates a reply with parentCommentId and returns it on card detail', async () => {
    const s = await setup()
    const top = await api(s.t.app, s.morgan, `/api/cards/${s.cardId}/comments`, json({ body: 'First thought' }))
    expect(top.status).toBe(201)
    expect(top.data.parentCommentId).toBeNull()
    const reply = await api(s.t.app, s.jordan, `/api/cards/${s.cardId}/comments`, json({ body: '@morgan agreed', parentCommentId: top.data.id }))
    expect(reply.status).toBe(201)
    expect(reply.data.parentCommentId).toBe(top.data.id)
    const detail = await api(s.t.app, s.morgan, `/api/cards/${s.cardId}`)
    const rows = detail.data.comments as Array<{ id: string; parentCommentId: string | null }>
    expect(rows.find((c) => c.id === reply.data.id)?.parentCommentId).toBe(top.data.id)
    expect(rows.find((c) => c.id === top.data.id)?.parentCommentId).toBeNull()
  })

  it('rejects a parent comment from another card or a missing comment', async () => {
    const s = await setup()
    const other = await api(s.t.app, s.morgan, `/api/cards/${s.otherCardId}/comments`, json({ body: 'On card B' }))
    const bad = await api(s.t.app, s.jordan, `/api/cards/${s.cardId}/comments`, json({ body: 'nope', parentCommentId: other.data.id }))
    expect(bad.status).toBe(400)
    const missing = await api(s.t.app, s.jordan, `/api/cards/${s.cardId}/comments`, json({ body: 'nope', parentCommentId: 'cm_missing' }))
    expect(missing.status).toBe(400)
    const wrongType = await api(s.t.app, s.jordan, `/api/cards/${s.cardId}/comments`, json({ body: 'nope', parentCommentId: 42 }))
    expect(wrongType.status).toBe(400)
    const detail = await api(s.t.app, s.morgan, `/api/cards/${s.cardId}`)
    expect(detail.data.comments.length).toBe(0)
  })

  it('flattens a reply to a reply onto the top-level parent', async () => {
    const s = await setup()
    const top = await api(s.t.app, s.morgan, `/api/cards/${s.cardId}/comments`, json({ body: 'Root' }))
    const r1 = await api(s.t.app, s.jordan, `/api/cards/${s.cardId}/comments`, json({ body: '@morgan reply one', parentCommentId: top.data.id }))
    const r2 = await api(s.t.app, s.riley, `/api/cards/${s.cardId}/comments`, json({ body: '@jordan reply to the reply', parentCommentId: r1.data.id }))
    expect(r2.status).toBe(201)
    expect(r2.data.parentCommentId).toBe(top.data.id)
  })

  it('notifies the replied-to author once through the mention flow', async () => {
    const s = await setup()
    const top = await api(s.t.app, s.jordan, `/api/cards/${s.cardId}/comments`, json({ body: 'Jordan asks' }))
    const before = (await notes(s.t, s.jordan)).length
    const reply = await api(s.t.app, s.morgan, `/api/cards/${s.cardId}/comments`, json({ body: '@jordan here is the answer', parentCommentId: top.data.id }))
    expect(reply.status).toBe(201)
    const after = await notes(s.t, s.jordan)
    const mentions = after.filter((n) => n.type === 'mention' && n.cardId === s.cardId)
    expect(mentions.length).toBe(1)
    expect(after.length).toBe(before + 1)
    // Replying to your own comment does not notify yourself.
    const self = await api(s.t.app, s.morgan, `/api/cards/${s.cardId}/comments`, json({ body: 'Morgan root' }))
    const mineBefore = (await notes(s.t, s.morgan)).length
    await api(s.t.app, s.morgan, `/api/cards/${s.cardId}/comments`, json({ body: '@morgan adding more', parentCommentId: self.data.id }))
    expect((await notes(s.t, s.morgan)).length).toBe(mineBefore)
  })

  it('keeps replies when the parent comment is deleted, as top-level comments', async () => {
    const s = await setup()
    const top = await api(s.t.app, s.morgan, `/api/cards/${s.cardId}/comments`, json({ body: 'Root' }))
    const r1 = await api(s.t.app, s.jordan, `/api/cards/${s.cardId}/comments`, json({ body: '@morgan reply', parentCommentId: top.data.id }))
    const del = await api(s.t.app, s.morgan, `/api/comments/${top.data.id}`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    const detail = await api(s.t.app, s.morgan, `/api/cards/${s.cardId}`)
    const rows = detail.data.comments as Array<{ id: string; parentCommentId: string | null }>
    expect(rows.map((c) => c.id)).toEqual([r1.data.id])
    expect(rows[0].parentCommentId).toBeNull()
    expect(s.t.ctx.db.all('PRAGMA foreign_key_check').length).toBe(0)
    // Deleting a reply leaves the parent alone.
    const top2 = await api(s.t.app, s.morgan, `/api/cards/${s.cardId}/comments`, json({ body: 'Root 2' }))
    const r2 = await api(s.t.app, s.jordan, `/api/cards/${s.cardId}/comments`, json({ body: 'reply 2', parentCommentId: top2.data.id }))
    await api(s.t.app, s.jordan, `/api/comments/${r2.data.id}`, { method: 'DELETE' })
    const detail2 = await api(s.t.app, s.morgan, `/api/cards/${s.cardId}`)
    expect((detail2.data.comments as Array<{ id: string }>).some((c) => c.id === top2.data.id)).toBe(true)
  })
})
