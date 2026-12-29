import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/server/config'
import { createCtx } from '../src/server/context'
import { migrationSource } from '../src/server/db/schema'
import { api, json, login, makeApp } from './helpers'

type T = ReturnType<typeof makeApp>

async function join(t: T, displayName: string, username: string) {
  const cookie = await login(t.app, t.password)
  const res = await api(t.app, cookie, '/api/session/identity', json({ displayName, username }))
  expect(res.status).toBe(201)
  return { cookie, id: res.data.me.id as string, role: res.data.me.role as string }
}

/** Avery is the first person in, so a workspace admin. Jordan, Riley and Quinn are plain workspace members. */
async function setup() {
  const t = makeApp()
  const avery = await join(t, 'Avery Chen', 'avery')
  const jordan = await join(t, 'Jordan Lee', 'jordan.lee')
  const riley = await join(t, 'Riley Okonkwo', 'riley')
  const quinn = await join(t, 'Quinn Alvarez', 'quinn')
  expect(avery.role).toBe('admin')
  expect(jordan.role).toBe('member')
  return { t, avery, jordan, riley, quinn }
}

async function mkBoard(t: T, who: { cookie: string }, title: string, visibility = 'workspace') {
  const res = await api(t.app, who.cookie, '/api/boards', json({ title, template: 'standard', visibility }))
  expect(res.status).toBe(201)
  return res.data.id as string
}

async function roles(t: T, who: { cookie: string }, boardId: string): Promise<Record<string, string>> {
  const snap = await api(t.app, who.cookie, '/api/boards/' + boardId)
  expect(snap.status).toBe(200)
  const out: Record<string, string> = {}
  for (const m of snap.data.members) out[m.memberId] = m.role
  return out
}

const patchJson = (body: unknown): RequestInit => ({ method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const del: RequestInit = { method: 'DELETE' }
const post: RequestInit = { method: 'POST' }

describe('board admin role', () => {
  it('makes the creator a board admin and lists everyone else as a member', async () => {
    const { t, jordan, riley } = await setup()
    try {
      const id = await mkBoard(t, jordan, 'Jordan board')
      expect(await roles(t, jordan, id)).toEqual({ [jordan.id]: 'admin' })
      const summary = await api(t.app, jordan.cookie, '/api/boards/' + id)
      expect(summary.data.board.canAdmin).toBe(true)
      expect(summary.data.board.myRole).toBe('admin')
      const added = await api(t.app, jordan.cookie, '/api/boards/' + id + '/members', json({ memberId: riley.id }))
      expect(added.status).toBe(200)
      expect((await roles(t, jordan, id))[riley.id]).toBe('member')
      const asRiley = await api(t.app, riley.cookie, '/api/boards/' + id)
      expect(asRiley.data.board.canAdmin).toBe(false)
      expect(asRiley.data.board.myRole).toBe('member')
      expect(asRiley.data.board.canEdit).toBe(true)
    } finally {
      t.cleanup()
    }
  })

  it('promotes and demotes per board without touching other boards', async () => {
    const { t, jordan, riley, quinn } = await setup()
    try {
      const a = await mkBoard(t, jordan, 'A')
      const b = await mkBoard(t, jordan, 'B')
      for (const id of [a, b]) {
        await api(t.app, jordan.cookie, '/api/boards/' + id + '/members', json({ memberId: riley.id }))
        await api(t.app, jordan.cookie, '/api/boards/' + id + '/members', json({ memberId: quinn.id }))
      }
      // Promote Riley on A only.
      const up = await api(t.app, jordan.cookie, '/api/boards/' + a + '/members/' + riley.id, patchJson({ role: 'admin' }))
      expect(up.status).toBe(200)
      expect((await roles(t, jordan, a))[riley.id]).toBe('admin')
      expect((await roles(t, jordan, b))[riley.id]).toBe('member')
      // Riley is now an admin on A and can promote Quinn there, but has no power on B.
      expect((await api(t.app, riley.cookie, '/api/boards/' + a + '/members/' + quinn.id, patchJson({ role: 'admin' }))).status).toBe(200)
      expect((await api(t.app, riley.cookie, '/api/boards/' + b + '/members/' + quinn.id, patchJson({ role: 'admin' }))).status).toBe(403)
      expect((await roles(t, jordan, b))[quinn.id]).toBe('member')
      // Demote Riley and Quinn on A.
      expect((await api(t.app, jordan.cookie, '/api/boards/' + a + '/members/' + riley.id, patchJson({ role: 'member' }))).status).toBe(200)
      expect((await api(t.app, jordan.cookie, '/api/boards/' + a + '/members/' + quinn.id, patchJson({ role: 'member' }))).status).toBe(200)
      const final = await roles(t, jordan, a)
      expect(final[riley.id]).toBe('member')
      expect(final[quinn.id]).toBe('member')
      expect(final[jordan.id]).toBe('admin')
      expect((await api(t.app, riley.cookie, '/api/boards/' + a + '/members/' + quinn.id, patchJson({ role: 'admin' }))).status).toBe(403)
    } finally {
      t.cleanup()
    }
  })

  it('lets Jordan make himself or another person admin on one board only', async () => {
    const { t, avery, jordan, riley } = await setup()
    try {
      // Avery owns two boards. Jordan can see them (workspace boards) but is not on them.
      const one = await mkBoard(t, avery, 'Avery one')
      const two = await mkBoard(t, avery, 'Avery two')
      expect((await roles(t, avery, one))[jordan.id]).toBeUndefined()
      // Jordan has no admin power yet, so he cannot add himself.
      expect((await api(t.app, jordan.cookie, '/api/boards/' + one + '/members', json({ memberId: jordan.id, role: 'admin' }))).status).toBe(403)
      // Avery (creator and board admin) makes Jordan admin on board one only.
      const res = await api(t.app, avery.cookie, '/api/boards/' + one + '/members', json({ memberId: jordan.id, role: 'admin' }))
      expect(res.status).toBe(200)
      expect((await roles(t, avery, one))[jordan.id]).toBe('admin')
      expect((await roles(t, avery, two))[jordan.id]).toBeUndefined()
      // Jordan, now admin of board one, can make Riley an admin there, and cannot do the same on board two.
      expect((await api(t.app, jordan.cookie, '/api/boards/' + one + '/members', json({ memberId: riley.id, role: 'admin' }))).status).toBe(200)
      expect((await roles(t, avery, one))[riley.id]).toBe('admin')
      expect((await api(t.app, jordan.cookie, '/api/boards/' + two + '/members', json({ memberId: riley.id, role: 'admin' }))).status).toBe(403)
      // Adding an existing member as admin promotes them.
      await api(t.app, avery.cookie, '/api/boards/' + two + '/members', json({ memberId: riley.id }))
      await api(t.app, avery.cookie, '/api/boards/' + two + '/members', json({ memberId: riley.id, role: 'admin' }))
      expect((await roles(t, avery, two))[riley.id]).toBe('admin')
      expect((await roles(t, avery, two))[jordan.id]).toBeUndefined()
    } finally {
      t.cleanup()
    }
  })

  it('lets a workspace admin manage board admins on any board', async () => {
    const { t, avery, jordan, riley } = await setup()
    try {
      const id = await mkBoard(t, jordan, 'Jordan only', 'private')
      const add = await api(t.app, avery.cookie, '/api/boards/' + id + '/members', json({ memberId: riley.id, role: 'admin' }))
      expect(add.status).toBe(200)
      expect((await roles(t, jordan, id))[riley.id]).toBe('admin')
      expect((await api(t.app, avery.cookie, '/api/boards/' + id + '/members/' + riley.id, patchJson({ role: 'member' }))).status).toBe(200)
    } finally {
      t.cleanup()
    }
  })

  it('never leaves a board without an admin', async () => {
    const { t, jordan, riley } = await setup()
    try {
      const id = await mkBoard(t, jordan, 'Solo admin')
      await api(t.app, jordan.cookie, '/api/boards/' + id + '/members', json({ memberId: riley.id }))
      const demote = await api(t.app, jordan.cookie, '/api/boards/' + id + '/members/' + jordan.id, patchJson({ role: 'member' }))
      expect(demote.status).toBe(400)
      const remove = await api(t.app, jordan.cookie, '/api/boards/' + id + '/members/' + jordan.id, del)
      expect(remove.status).toBe(400)
      expect((await roles(t, jordan, id))[jordan.id]).toBe('admin')
      // Once Riley is an admin too, Jordan can step down. Then Riley is the last admin and is protected.
      await api(t.app, jordan.cookie, '/api/boards/' + id + '/members/' + riley.id, patchJson({ role: 'admin' }))
      expect((await api(t.app, jordan.cookie, '/api/boards/' + id + '/members/' + jordan.id, patchJson({ role: 'member' }))).status).toBe(200)
      expect((await api(t.app, riley.cookie, '/api/boards/' + id + '/members/' + riley.id, patchJson({ role: 'member' }))).status).toBe(400)
      expect((await api(t.app, riley.cookie, '/api/boards/' + id + '/members/' + riley.id, del)).status).toBe(400)
      expect((await roles(t, riley, id))[riley.id]).toBe('admin')
    } finally {
      t.cleanup()
    }
  })

  it('lets a board admin remove members, edit settings, and change the background', async () => {
    const { t, jordan, riley } = await setup()
    try {
      const id = await mkBoard(t, jordan, 'Settings board')
      await api(t.app, jordan.cookie, '/api/boards/' + id + '/members', json({ memberId: riley.id }))
      const edit = await api(t.app, jordan.cookie, '/api/boards/' + id, patchJson({ title: 'Renamed', description: 'New words', visibility: 'private' }))
      expect(edit.status).toBe(200)
      expect(edit.data.title).toBe('Renamed')
      expect(edit.data.visibility).toBe('private')
      const bg = await api(t.app, jordan.cookie, '/api/boards/' + id, patchJson({ backgroundColor: '#fcbd56', backgroundFit: 'contain' }))
      expect(bg.status).toBe(200)
      expect(bg.data.background.color).toBe('#fcbd56')
      const cleared = await api(t.app, jordan.cookie, '/api/boards/' + id + '/background', del)
      expect(cleared.status).toBe(200)
      expect(cleared.data.background.color).toBeNull()
      const removed = await api(t.app, jordan.cookie, '/api/boards/' + id + '/members/' + riley.id, del)
      expect(removed.status).toBe(200)
      expect((await roles(t, jordan, id))[riley.id]).toBeUndefined()
    } finally {
      t.cleanup()
    }
  })

  it('deletes a board for admins only, after it is archived', async () => {
    const { t, jordan, riley } = await setup()
    try {
      const id = await mkBoard(t, jordan, 'Doomed')
      await api(t.app, jordan.cookie, '/api/boards/' + id + '/members', json({ memberId: riley.id }))
      expect((await api(t.app, riley.cookie, '/api/boards/' + id + '/archive', post)).status).toBe(403)
      expect((await api(t.app, riley.cookie, '/api/boards/' + id, del)).status).toBe(403)
      expect((await api(t.app, jordan.cookie, '/api/boards/' + id, del)).status).toBe(400)
      expect((await api(t.app, jordan.cookie, '/api/boards/' + id + '/archive', post)).status).toBe(200)
      expect((await api(t.app, riley.cookie, '/api/boards/' + id, del)).status).toBe(403)
      expect((await api(t.app, jordan.cookie, '/api/boards/' + id, del)).status).toBe(200)
      expect((await api(t.app, jordan.cookie, '/api/boards/' + id)).status).toBe(404)
    } finally {
      t.cleanup()
    }
  })

  it('gives non-admin members a 403 on member roles, settings, and background, but keeps cards open', async () => {
    const { t, jordan, riley, quinn } = await setup()
    try {
      const id = await mkBoard(t, jordan, 'Locked down')
      await api(t.app, jordan.cookie, '/api/boards/' + id + '/members', json({ memberId: riley.id }))
      await api(t.app, jordan.cookie, '/api/boards/' + id + '/members', json({ memberId: quinn.id }))
      const base = '/api/boards/' + id
      const expect403 = async (res: Promise<{ status: number }>) => expect((await res).status).toBe(403)
      await expect403(api(t.app, riley.cookie, base + '/members/' + quinn.id, patchJson({ role: 'admin' })))
      await expect403(api(t.app, riley.cookie, base + '/members/' + riley.id, patchJson({ role: 'admin' })))
      await expect403(api(t.app, riley.cookie, base + '/members', json({ memberId: riley.id, role: 'admin' })))
      await expect403(api(t.app, riley.cookie, base + '/members/' + quinn.id, del))
      await expect403(api(t.app, riley.cookie, base, patchJson({ title: 'Hijacked' })))
      await expect403(api(t.app, riley.cookie, base, patchJson({ description: 'Hijacked' })))
      await expect403(api(t.app, riley.cookie, base, patchJson({ visibility: 'private' })))
      await expect403(api(t.app, riley.cookie, base, patchJson({ backgroundColor: '#000000' })))
      await expect403(api(t.app, riley.cookie, base, patchJson({ backgroundFit: 'contain' })))
      await expect403(api(t.app, riley.cookie, base + '/background', del))
      const form = new FormData()
      form.append('file', new File([new Uint8Array([1, 2, 3])], 'x.png', { type: 'image/png' }))
      await expect403(api(t.app, riley.cookie, base + '/background', { method: 'POST', body: form }))
      await expect403(api(t.app, riley.cookie, base, del))
      const after = await api(t.app, jordan.cookie, base)
      expect(after.data.board.title).toBe('Locked down')
      expect(after.data.board.background.color).toBeNull()
      expect((await roles(t, jordan, id))[quinn.id]).toBe('member')
      // Everyday work is still open to members.
      const list = await api(t.app, riley.cookie, base + '/lists', json({ title: 'Riley list' }))
      expect(list.status).toBe(201)
      const card = await api(t.app, riley.cookie, '/api/lists/' + list.data.id + '/cards', json({ title: 'Riley card' }))
      expect(card.status).toBe(201)
    } finally {
      t.cleanup()
    }
  })

  it('lets a board admin manage and delete any list or card, including other people\'s', async () => {
    const { t, jordan, riley } = await setup()
    try {
      const id = await mkBoard(t, jordan, 'Open floor')
      await api(t.app, jordan.cookie, '/api/boards/' + id + '/members', json({ memberId: riley.id }))
      const list = (await api(t.app, riley.cookie, '/api/boards/' + id + '/lists', json({ title: 'Riley list' }))).data
      const other = (await api(t.app, riley.cookie, '/api/boards/' + id + '/lists', json({ title: 'Riley second list' }))).data
      const c1 = (await api(t.app, riley.cookie, '/api/lists/' + list.id + '/cards', json({ title: 'Card one' }))).data.cards[0].id as string
      const c2 = (await api(t.app, riley.cookie, '/api/lists/' + list.id + '/cards', json({ title: 'Card two' }))).data.cards[0].id as string
      // Riley archives a card, but a plain member cannot delete it for good.
      expect((await api(t.app, riley.cookie, '/api/cards/' + c1 + '/archive', post)).status).toBe(200)
      expect((await api(t.app, riley.cookie, '/api/cards/' + c1, del)).status).toBe(403)
      // Jordan edits, moves, archives, and deletes Riley's work.
      expect((await api(t.app, jordan.cookie, '/api/cards/' + c2, patchJson({ title: 'Card two, edited' }))).status).toBe(200)
      expect((await api(t.app, jordan.cookie, '/api/lists/' + list.id, patchJson({ title: 'Edited by admin' }))).status).toBe(200)
      expect((await api(t.app, jordan.cookie, '/api/lists/' + other.id + '/move', json({ index: 0 }))).status).toBe(200)
      expect((await api(t.app, jordan.cookie, '/api/cards/' + c1, del)).status).toBe(200)
      expect((await api(t.app, jordan.cookie, '/api/cards/' + c1)).status).toBe(404)
      // A list must be archived first; a member cannot delete it, an admin can, and its cards go with it.
      expect((await api(t.app, jordan.cookie, '/api/lists/' + list.id, del)).status).toBe(400)
      expect((await api(t.app, jordan.cookie, '/api/lists/' + list.id + '/archive', post)).status).toBe(200)
      expect((await api(t.app, riley.cookie, '/api/lists/' + list.id, del)).status).toBe(403)
      expect((await api(t.app, jordan.cookie, '/api/lists/' + list.id, del)).status).toBe(200)
      expect((await api(t.app, jordan.cookie, '/api/cards/' + c2)).status).toBe(404)
      const snap = await api(t.app, jordan.cookie, '/api/boards/' + id)
      expect(snap.data.lists.map((l: { id: string }) => l.id)).not.toContain(list.id)
      expect(snap.data.lists.map((l: { id: string }) => l.id)).toContain(other.id)
    } finally {
      t.cleanup()
    }
  })
})

describe('board admin migration', () => {
  it('fills in board admins on an existing database and leaves every board with an admin', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'waypoint-admin-mig-'))
    try {
      const config = loadConfig({ WAYPOINT_PASSWORD: 'correct horse battery', WAYPOINT_SEED: 'none', WAYPOINT_DATA_DIR: dir })
      const raw = new DatabaseSync(config.dbPath)
      raw.exec(migrationSource(0))
      raw.exec(migrationSource(1))
      raw.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
      raw.exec('INSERT INTO schema_version (version) VALUES (2)')
      const at = '2020-01-01T00:00:00.000Z'
      raw.exec("INSERT INTO workspaces (id, name, created_at) VALUES ('ws', 'W', '" + at + "')")
      for (const [id, user, role] of [['mb_av', 'avery', 'admin'], ['mb_jm', 'jordan.lee', 'member'], ['mb_ri', 'riley', 'member'], ['mb_qu', 'quinn', 'member']]) {
        raw.exec(
          "INSERT INTO members (id, workspace_id, username, display_name, initials, color, role, created_at) VALUES ('" +
            id + "', 'ws', '" + user + "', '" + user + "', 'XX', '#000000', '" + role + "', '" + at + "')",
        )
      }
      const board = (id: string, creator: string | null) =>
        raw.exec(
          "INSERT INTO boards (id, workspace_id, title, visibility, created_by, created_at, updated_at, activity_at) VALUES ('" +
            id + "', 'ws', '" + id + "', 'workspace', " + (creator ? "'" + creator + "'" : 'NULL') + ", '" + at + "', '" + at + "', '" + at + "')",
        )
      const bm = (b: string, m: string, role: string, added: string) =>
        raw.exec("INSERT INTO board_members (board_id, member_id, role, added_at) VALUES ('" + b + "', '" + m + "', '" + role + "', '" + added + "')")
      // bd_creator: no admin, creator Riley is a plain member -> Riley becomes admin.
      board('bd_creator', 'mb_ri')
      bm('bd_creator', 'mb_qu', 'member', '2020-01-01T00:00:01.000Z')
      bm('bd_creator', 'mb_ri', 'member', '2020-01-01T00:00:02.000Z')
      // bd_first: no admin and no known creator -> earliest member (Quinn) becomes admin.
      board('bd_first', null)
      bm('bd_first', 'mb_qu', 'member', '2020-01-01T00:00:01.000Z')
      bm('bd_first', 'mb_ri', 'member', '2020-01-01T00:00:02.000Z')
      // bd_empty: nobody on it -> the workspace admin (Avery) is added as admin.
      board('bd_empty', null)
      // bd_ok: already has an admin (Avery) and must keep it.
      board('bd_ok', 'mb_av')
      bm('bd_ok', 'mb_av', 'admin', at)
      raw.close()

      const ctx = createCtx(config)
      const roleOf = (b: string, m: string) =>
        ctx.db.get<{ role: string }>('SELECT role FROM board_members WHERE board_id = ? AND member_id = ?', [b, m])?.role ?? null
      expect(roleOf('bd_creator', 'mb_ri')).toBe('admin')
      expect(roleOf('bd_creator', 'mb_qu')).toBe('member')
      expect(roleOf('bd_first', 'mb_qu')).toBe('admin')
      expect(roleOf('bd_first', 'mb_ri')).toBe('member')
      expect(roleOf('bd_empty', 'mb_av')).toBe('admin')
      expect(roleOf('bd_ok', 'mb_av')).toBe('admin')
      // Nobody else was promoted, and no board is admin-less.
      expect(roleOf('bd_ok', 'mb_ri')).toBeNull()
      const adminless = ctx.db.all("SELECT id FROM boards b WHERE NOT EXISTS (SELECT 1 FROM board_members x WHERE x.board_id = b.id AND x.role = 'admin')")
      expect(adminless).toEqual([])
      expect(ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(30)
      ctx.db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
