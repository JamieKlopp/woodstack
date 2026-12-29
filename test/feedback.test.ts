import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import { createBoard } from '../src/server/services/boards'

let t: TestApp | null = null
afterEach(() => {
  t?.cleanup()
  t = null
})

const patch = (body: unknown): RequestInit => ({ ...json(body), method: 'PATCH' })

describe('Feedback window (migration 8)', () => {
  it('migrates a fresh database to schema version 8 with the feedback table', () => {
    t = makeApp()
    expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(31)
    const cols = t.ctx.db.all<{ name: string }>('PRAGMA table_info(feedback)').map((c) => c.name)
    expect(cols).toEqual([
      'id', 'member_id', 'kind', 'title', 'details', 'page_path', 'board_id', 'status', 'admin_note', 'created_at', 'updated_at',
    ])
  })

  it('lets any signed-in user submit bug reports and feature requests', async () => {
    t = makeApp()
    const admin = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const jordan = t.ctx.db.get<any>("SELECT * FROM members WHERE username = 'jordan.lee'")!
    const board = createBoard(t.ctx, { member: jordan, clientId: null }, { title: 'Launch Demo Board', visibility: 'workspace' })
    const member = await asUser(t.app, t.password, 'Pat Member', 'pat.member')

    const bug = await api(t.app, member, '/api/feedback', json({
      kind: 'bug', title: '  Card drag fails  ', details: '  Dragging a card snaps back.  ',
      pagePath: '/b/' + board.id, boardId: board.id,
    }))
    expect(bug.status).toBe(201)
    expect(bug.data.feedback.id.startsWith('fb_')).toBe(true)
    expect(bug.data.feedback.kind).toBe('bug')
    expect(bug.data.feedback.title).toBe('Card drag fails')
    expect(bug.data.feedback.details).toBe('Dragging a card snaps back.')
    expect(bug.data.feedback.status).toBe('open')
    expect(bug.data.feedback.pagePath).toBe('/b/' + board.id)
    expect(bug.data.feedback.boardId).toBe(board.id)
    expect(bug.data.feedback.boardTitle).toBe('Launch Demo Board')
    expect(bug.data.feedback.submitterName).toBe('Pat Member')

    const feature = await api(t.app, admin, '/api/feedback', json({ kind: 'feature', title: 'Dark mode', details: 'Please add a dark theme.', pagePath: '/' }))
    expect(feature.status).toBe(201)
    expect(feature.data.feedback.kind).toBe('feature')
    expect(feature.data.feedback.boardId).toBeNull()

    // Signed out is rejected.
    const anon = await t.app.request('/api/feedback', json({ kind: 'bug', title: 'x', details: 'y' }))
    expect(anon.status).toBe(401)
  })

  it('validates kind, title, and details', async () => {
    t = makeApp()
    const member = await asUser(t.app, t.password, 'Pat Member', 'pat.member')
    const app = t.app
    const bad = async (body: unknown) => (await api(app, member, '/api/feedback', json(body))).status
    expect(await bad({ kind: 'other', title: 'a', details: 'b' })).toBe(400)
    expect(await bad({ kind: 'bug', title: '   ', details: 'b' })).toBe(400)
    expect(await bad({ kind: 'bug', title: 'a', details: '' })).toBe(400)
    expect(await bad({ kind: 'bug', title: 'x'.repeat(201), details: 'b' })).toBe(400)
    expect(await bad({ kind: 'bug', title: 'a', details: 'x'.repeat(4001) })).toBe(400)
    expect(t!.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM feedback')!.n).toBe(0)

    // A full URL is not kept as the page path, and an unknown board is dropped.
    const ok = await api(t.app, member, '/api/feedback', json({ kind: 'bug', title: 'a', details: 'b', pagePath: 'https://evil.example/', boardId: 'bd_nope' }))
    expect(ok.status).toBe(201)
    expect(ok.data.feedback.pagePath).toBeNull()
    expect(ok.data.feedback.boardId).toBeNull()
  })

  it('shows members only their own items, admins all items, and lets admins update status and notes', async () => {
    t = makeApp()
    const admin = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const pat = await asUser(t.app, t.password, 'Pat Member', 'pat.member')
    const sam = await asUser(t.app, t.password, 'Sam Member', 'sam.member')

    const a = await api(t.app, pat, '/api/feedback', json({ kind: 'bug', title: 'Pat bug', details: 'details' }))
    await api(t.app, sam, '/api/feedback', json({ kind: 'feature', title: 'Sam feature', details: 'details' }))
    const patId = a.data.feedback.id

    const patList = await api(t.app, pat, '/api/feedback')
    expect(patList.status).toBe(200)
    expect(patList.data.scope).toBe('mine')
    expect(patList.data.feedback.map((f: any) => f.title)).toEqual(['Pat bug'])

    const adminList = await api(t.app, admin, '/api/feedback')
    expect(adminList.data.scope).toBe('all')
    expect(adminList.data.feedback.map((f: any) => f.title).sort()).toEqual(['Pat bug', 'Sam feature'])
    expect(adminList.data.feedback.find((f: any) => f.title === 'Sam feature').submitterUsername).toBe('sam.member')

    // Non-admins cannot update feedback.
    const denied = await api(t.app, pat, '/api/feedback/' + patId, patch({ status: 'done' }))
    expect(denied.status).toBe(403)
    const deniedOther = await api(t.app, sam, '/api/feedback/' + patId, patch({ adminNote: 'nope' }))
    expect(deniedOther.status).toBe(403)

    const updated = await api(t.app, admin, '/api/feedback/' + patId, patch({ status: 'reviewed', adminNote: '  Looking into it.  ' }))
    expect(updated.status).toBe(200)
    expect(updated.data.feedback.status).toBe('reviewed')
    expect(updated.data.feedback.adminNote).toBe('Looking into it.')

    const invalid = await api(t.app, admin, '/api/feedback/' + patId, patch({ status: 'closed' }))
    expect(invalid.status).toBe(400)
    const missing = await api(t.app, admin, '/api/feedback/fb_missing', patch({ status: 'done' }))
    expect(missing.status).toBe(404)

    // The submitter sees the status and the note.
    const patAfter = await api(t.app, pat, '/api/feedback')
    expect(patAfter.data.feedback[0].status).toBe('reviewed')
    expect(patAfter.data.feedback[0].adminNote).toBe('Looking into it.')

    const openOnly = await api(t.app, admin, '/api/feedback?status=open')
    expect(openOnly.data.feedback.map((f: any) => f.title)).toEqual(['Sam feature'])
    const badFilter = await api(t.app, admin, '/api/feedback?status=bogus')
    expect(badFilter.status).toBe(400)
  })
})
