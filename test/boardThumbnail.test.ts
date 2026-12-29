import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import { migrationSource } from '../src/server/db/schema'

let current: TestApp | null = null
afterEach(() => {
  current?.cleanup()
  current = null
})

const png = (color = '#cc3333') => sharp({ create: { width: 300, height: 100, channels: 3, background: color } }).png().toBuffer()
const jpeg = () => sharp({ create: { width: 100, height: 300, channels: 3, background: '#3366cc' } }).jpeg().toBuffer()
const webp = () => sharp({ create: { width: 200, height: 200, channels: 3, background: '#33cc66' } }).webp().toBuffer()
const gif = () => sharp({ create: { width: 200, height: 120, channels: 3, background: '#cccc33' } }).gif().toBuffer()

function upload(bytes: Uint8Array, name: string, type: string): RequestInit {
  const form = new FormData()
  form.append('file', new Blob([bytes as BlobPart], { type }), name)
  return { method: 'POST', body: form }
}

function thumbFiles(t: TestApp): string[] {
  const dir = path.join(t.dir, 'board-thumbnails')
  return existsSync(dir) ? readdirSync(dir) : []
}

async function newBoard(t: TestApp, cookie: string, title = 'Thumb board'): Promise<string> {
  const created = await api(t.app, cookie, '/api/boards', json({ title, template: 'standard', visibility: 'workspace' }))
  expect(created.status).toBe(201)
  return created.data.id as string
}

describe('board thumbnail migration (11)', () => {
  it('migrates to schema version 11 and adds a nullable thumbnail_key to boards', () => {
    const t = (current = makeApp())
    expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(31)
    const col = t.ctx.db.all<{ name: string; notnull: number }>('PRAGMA table_info(boards)').find((c) => c.name === 'thumbnail_key')
    expect(col).toBeTruthy()
    expect(col!.notnull).toBe(0)
    expect(migrationSource(10)).toContain('thumbnail_key')
  })
})

describe('board thumbnail API', () => {
  it('uploads, serves, replaces, and removes a board thumbnail', async () => {
    const t = (current = makeApp())
    const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const id = await newBoard(t, jordan)

    const before = await api(t.app, jordan, '/api/boards')
    expect(before.data.boards.find((b: any) => b.id === id).thumbnailUrl).toBeNull()

    for (const [bytes, name, type] of [
      [await png(), 'a.png', 'image/png'],
      [await jpeg(), 'b.jpg', 'image/jpeg'],
      [await webp(), 'c.webp', 'image/webp'],
      [await gif(), 'd.gif', 'image/gif'],
    ] as const) {
      const up = await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', upload(bytes, name, type))
      expect(up.status, name).toBe(200)
      expect(up.data.thumbnailUrl, name).toMatch(new RegExp('^files/board-thumbnails/' + id + '\\?v='))
      expect(thumbFiles(t).length, name).toBe(1)
    }

    const snap = await api(t.app, jordan, '/api/boards/' + id)
    const url = snap.data.board.thumbnailUrl as string
    expect(url).toBeTruthy()
    const list = await api(t.app, jordan, '/api/boards')
    expect(list.data.boards.find((b: any) => b.id === id).thumbnailUrl).toBe(url)

    const got = await t.app.request('/' + url, { headers: { cookie: jordan } })
    expect(got.status).toBe(200)
    expect(got.headers.get('content-type')).toBe('image/webp')
    expect(got.headers.get('x-content-type-options')).toBe('nosniff')
    expect(got.headers.get('cache-control')).toContain('private')
    const meta = await sharp(Buffer.from(await got.arrayBuffer())).metadata()
    expect(meta.width).toBe(960)
    expect(meta.height).toBe(540)

    const anon = await t.app.request('/' + url)
    expect(anon.status).toBe(401)

    const del = await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', { method: 'DELETE' })
    expect(del.status).toBe(200)
    expect(del.data.thumbnailUrl).toBeNull()
    expect(thumbFiles(t).length).toBe(0)
    expect((await t.app.request('/' + url, { headers: { cookie: jordan } })).status).toBe(404)
  })

  it('rejects non-image uploads and files over 25 MB', async () => {
    const t = (current = makeApp())
    const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const id = await newBoard(t, jordan)
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    expect((await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', upload(svg, 'x.svg', 'image/svg+xml'))).status).toBe(400)
    const fake = new TextEncoder().encode('not an image')
    expect((await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', upload(fake, 'x.png', 'image/png'))).status).toBe(400)
    const big = new Uint8Array(25 * 1024 * 1024 + 10)
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect((await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', upload(big, 'big.png', 'image/png'))).status).toBe(400)
    expect((await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', { method: 'POST', body: new FormData() })).status).toBe(400)
    expect(thumbFiles(t).length).toBe(0)
  })

  it('only lets board admins change the thumbnail, and hides private boards from others', async () => {
    const t = (current = makeApp())
    const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const sam = await asUser(t.app, t.password, 'Sam Patel', 'sam')
    const created = await api(t.app, jordan, '/api/boards', json({ title: 'Private', template: 'standard', visibility: 'private' }))
    const id = created.data.id as string
    const denied = await api(t.app, sam, '/api/boards/' + id + '/thumbnail', upload(await png(), 'a.png', 'image/png'))
    expect([403, 404]).toContain(denied.status)
    const up = await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', upload(await png(), 'a.png', 'image/png'))
    expect(up.status).toBe(200)
    const seen = await t.app.request('/files/board-thumbnails/' + id, { headers: { cookie: sam } })
    expect([403, 404]).toContain(seen.status)
    expect((await t.app.request('/files/board-thumbnails/' + id, { headers: { cookie: jordan } })).status).toBe(200)
  })

  it('keeps a copied board thumbnail working after the original removes its own', async () => {
    const t = (current = makeApp())
    const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const id = await newBoard(t, jordan)
    await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', upload(await png(), 'a.png', 'image/png'))
    const copy = await api(t.app, jordan, '/api/boards/' + id + '/copy', json({ title: 'Thumb copy', includeCards: false, keepMembers: true }))
    expect(copy.status).toBe(201)
    expect(copy.data.thumbnailUrl).toBeTruthy()
    await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', { method: 'DELETE' })
    const still = await t.app.request('/files/board-thumbnails/' + copy.data.id, { headers: { cookie: jordan } })
    expect(still.status).toBe(200)
  })
})

function setUrl(url: unknown): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) }
}

describe('board thumbnail linked image URL', () => {
  it('sets a valid https URL and returns it as thumbnailUrl', async () => {
    const t = (current = makeApp())
    const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const id = await newBoard(t, jordan)
    const url = 'https://example.com/photos/plane.jpg?size=large&x=1'
    const res = await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', setUrl(url))
    expect(res.status).toBe(200)
    expect(res.data.thumbnailUrl).toBe(url)
    const list = await api(t.app, jordan, '/api/boards')
    expect(list.data.boards.find((b: any) => b.id === id).thumbnailUrl).toBe(url)
    const snap = await api(t.app, jordan, '/api/boards/' + id)
    expect(snap.data.board.thumbnailUrl).toBe(url)
    expect(t.ctx.db.get<{ thumbnail_key: string }>('SELECT thumbnail_key FROM boards WHERE id = ?', [id])?.thumbnail_key).toBe('url:' + url)
    expect(thumbFiles(t).length).toBe(0)
    // The local file route has nothing to serve for a linked image.
    expect((await t.app.request('/files/board-thumbnails/' + id, { headers: { cookie: jordan } })).status).toBe(404)
    // http:// is allowed too.
    const http = await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', setUrl('http://example.com/a.png'))
    expect(http.status).toBe(200)
    expect(http.data.thumbnailUrl).toBe('http://example.com/a.png')
  })

  it('rejects javascript:, data:, file:, empty, and malformed URLs', async () => {
    const t = (current = makeApp())
    const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const id = await newBoard(t, jordan)
    for (const bad of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:image/png;base64,iVBORw0KGgo=',
      'file:///etc/passwd',
      'blob:https://example.com/1234',
      '',
      '   ',
      'not a url',
      'https://',
      '//example.com/a.png',
      '/files/board-thumbnails/x',
      'ftp://example.com/a.png',
      'https://exa mple.com/a.png',
      'https://example.com/' + 'a'.repeat(2100),
      42,
      null,
    ]) {
      const res = await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', setUrl(bad))
      expect(res.status, String(bad)).toBe(400)
    }
    const missing = await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(missing.status).toBe(400)
    const snap = await api(t.app, jordan, '/api/boards/' + id)
    expect(snap.data.board.thumbnailUrl).toBeNull()
  })

  it('applies the same admin, archived, and embed guards as file uploads', async () => {
    const t = (current = makeApp())
    const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const sam = await asUser(t.app, t.password, 'Sam Patel', 'sam')
    const created = await api(t.app, jordan, '/api/boards', json({ title: 'Private', template: 'standard', visibility: 'private' }))
    const id = created.data.id as string
    const denied = await api(t.app, sam, '/api/boards/' + id + '/thumbnail', setUrl('https://example.com/a.png'))
    expect([403, 404]).toContain(denied.status)
    const embed = await t.app.request('/api/boards/' + id + '/thumbnail', {
      ...setUrl('https://example.com/a.png'),
      headers: { 'content-type': 'application/json', cookie: jordan, 'x-embed-token': 'whatever' },
    })
    expect(embed.status).toBe(401)
    await api(t.app, jordan, '/api/boards/' + id + '/archive', { method: 'POST' })
    const archived = await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', setUrl('https://example.com/a.png'))
    expect(archived.status).toBe(403)
  })

  it('replaces a local file with a URL and a URL with a local file without breaking cleanup', async () => {
    const t = (current = makeApp())
    const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const id = await newBoard(t, jordan)
    expect((await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', upload(await png(), 'a.png', 'image/png'))).status).toBe(200)
    expect(thumbFiles(t).length).toBe(1)

    const linked = await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', setUrl('https://example.com/linked.webp'))
    expect(linked.status).toBe(200)
    expect(linked.data.thumbnailUrl).toBe('https://example.com/linked.webp')
    expect(thumbFiles(t).length).toBe(0)

    const again = await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', setUrl('https://example.com/other.webp'))
    expect(again.status).toBe(200)
    expect(again.data.thumbnailUrl).toBe('https://example.com/other.webp')

    const file = await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', upload(await jpeg(), 'b.jpg', 'image/jpeg'))
    expect(file.status).toBe(200)
    expect(file.data.thumbnailUrl).toMatch(new RegExp('^files/board-thumbnails/' + id + '\\?v='))
    expect(thumbFiles(t).length).toBe(1)
    expect((await t.app.request('/files/board-thumbnails/' + id, { headers: { cookie: jordan } })).status).toBe(200)
  })

  it('removes a URL thumbnail', async () => {
    const t = (current = makeApp())
    const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const id = await newBoard(t, jordan)
    await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', setUrl('https://example.com/linked.webp'))
    const del = await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', { method: 'DELETE' })
    expect(del.status).toBe(200)
    expect(del.data.thumbnailUrl).toBeNull()
    expect(thumbFiles(t).length).toBe(0)
  })

  it('copies a board with a URL thumbnail and deletes boards with URL thumbnails safely', async () => {
    const t = (current = makeApp())
    const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const id = await newBoard(t, jordan)
    await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', setUrl('https://example.com/linked.webp'))
    const copy = await api(t.app, jordan, '/api/boards/' + id + '/copy', json({ title: 'URL copy', includeCards: false, keepMembers: true }))
    expect(copy.status).toBe(201)
    expect(copy.data.thumbnailUrl).toBe('https://example.com/linked.webp')
    await api(t.app, jordan, '/api/boards/' + id + '/thumbnail', { method: 'DELETE' })
    const copySnap = await api(t.app, jordan, '/api/boards/' + copy.data.id)
    expect(copySnap.data.board.thumbnailUrl).toBe('https://example.com/linked.webp')
    for (const bid of [id, copy.data.id as string]) {
      await api(t.app, jordan, '/api/boards/' + bid + '/archive', { method: 'POST' })
      const gone = await api(t.app, jordan, '/api/boards/' + bid, { method: 'DELETE' })
      expect([200, 204]).toContain(gone.status)
    }
  })
})
