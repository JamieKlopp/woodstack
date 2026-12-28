import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import { defaultHandleFor } from '../src/shared/mentions'

let current: TestApp | null = null
afterEach(() => {
  current?.cleanup()
  current = null
})

async function png(color = '#cc3333'): Promise<Buffer> {
  return sharp({ create: { width: 64, height: 40, channels: 3, background: color } }).png().toBuffer()
}
async function jpeg(): Promise<Buffer> {
  return sharp({ create: { width: 40, height: 64, channels: 3, background: '#3366cc' } }).jpeg().toBuffer()
}

function upload(bytes: Uint8Array, name: string, type: string): RequestInit {
  const form = new FormData()
  form.append('file', new Blob([bytes as BlobPart], { type }), name)
  return { method: 'POST', body: form }
}

describe('Default @firstlast tags', () => {
  it('builds lowercase letter-only tags from names', () => {
    expect(defaultHandleFor('Morgan Reed')).toBe('morganreed')
    expect(defaultHandleFor('  Mary-Jane  O\'Neil 2 ')).toBe('maryjaneoneil')
    expect(defaultHandleFor('José Álvarez')).toBe('josealvarez')
  })

  it('gives new people @firstlast and adds 2, 3 on collisions', async () => {
    const t = (current = makeApp())
    const admin = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const a = await api(t.app, admin, '/api/members', json({ displayName: 'Sam Taylor' }))
    expect(a.status).toBe(201)
    expect(a.data.username).toBe('samtaylor')
    const b = await api(t.app, admin, '/api/members', json({ displayName: 'Sam Taylor' }))
    expect(b.data.username).toBe('samtaylor2')
    const c = await api(t.app, admin, '/api/members', json({ displayName: 'Sam.Taylor 3' }))
    expect(c.data.username).toBe('samtaylor3')

    // Admin-created user without a tag: from the name, not the email.
    const d = await api(t.app, admin, '/api/admin/users', json({ displayName: 'Sam Taylor', email: 'st99@example.com' }))
    expect(d.status).toBe(201)
    expect(d.data.username ?? d.data.user?.username).toBe('samtaylor4')

    // Invited user: from the name they enter.
    const inv = await api(t.app, admin, '/api/admin/invites', json({ email: 'x.y7@example.com', role: 'member' }))
    expect(inv.status).toBe(201)
    const acc = await t.app.request('/api/invites/' + inv.data.token + '/accept', json({ name: 'Sam Taylor', password: 'a-long-personal-password' }))
    expect(acc.status).toBe(200)
    expect((await acc.json()).me.username).toBe('samtaylor5')
  })
})

describe('Self-service profile', () => {
  it('lets a user change their own name and tag, and forbids editing others', async () => {
    const t = (current = makeApp())
    const riley = await asUser(t.app, t.password, 'Riley Okonkwo', 'riley')
    const sam = await asUser(t.app, t.password, 'Sam Patel', 'sam')
    const meRes = await api(t.app, riley, '/api/session')
    const rileyId = meRes.data.me.id as string
    const samId = (await api(t.app, sam, '/api/session')).data.me.id as string

    const ok = await api(t.app, riley, '/api/profile', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ displayName: 'Riley O.', username: '@rileyokonkwo' }) })
    expect(ok.status).toBe(200)
    expect(ok.data.displayName).toBe('Riley O.')
    expect(ok.data.username).toBe('rileyokonkwo')
    expect(ok.data.initials).toBe('RO')

    const taken = await api(t.app, riley, '/api/profile', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'sam' }) })
    expect(taken.status).toBe(409)

    for (const bad of ['riley.o', 'riley o', 'ri_ley', '2riley']) {
      const res = await api(t.app, riley, '/api/profile', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: bad }) })
      expect(res.status, bad).toBe(400)
    }

    const other = await api(t.app, sam, '/api/members/' + rileyId + '/profile', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ displayName: 'Hacked' }) })
    expect(other.status).toBe(403)
    const still = t.ctx.db.get<{ display_name: string; username: string }>('SELECT display_name, username FROM members WHERE id = ?', [rileyId])!
    expect(still.display_name).toBe('Riley O.')
    expect(still.username).toBe('rileyokonkwo')
    void samId

    // Keeping an existing legacy tag with a dot is allowed when the name is saved unchanged.
    const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const keep = await api(t.app, jordan, '/api/profile', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ displayName: 'Jordan Lee', username: 'jordan.lee' }) })
    expect(keep.status).toBe(200)
    expect(keep.data.username).toBe('jordan.lee')
  })
})

describe('Profile pictures', () => {
  it('accepts PNG and JPEG, serves them with nosniff, and removes them', async () => {
    const t = (current = makeApp())
    const riley = await asUser(t.app, t.password, 'Riley Okonkwo', 'riley')
    const id = (await api(t.app, riley, '/api/session')).data.me.id as string

    const up = await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await png(), 'me.png', 'image/png'))
    expect(up.status).toBe(200)
    expect(up.data.avatarUrl).toMatch(new RegExp('^files/avatars/' + id + '\\?v='))
    const got = await t.app.request('/' + up.data.avatarUrl, { headers: { cookie: riley } })
    expect(got.status).toBe(200)
    expect(got.headers.get('content-type')).toBe('image/webp')
    expect(got.headers.get('x-content-type-options')).toBe('nosniff')
    const meta = await sharp(Buffer.from(await got.arrayBuffer())).metadata()
    expect(meta.width).toBe(512)
    expect(meta.height).toBe(512)
    const dir = path.join(t.dir, 'avatars')
    expect(existsSync(dir)).toBe(true)
    expect(readdirSync(dir).length).toBe(1)

    const up2 = await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await jpeg(), 'me.jpg', 'image/jpeg'))
    expect(up2.status).toBe(200)
    expect(up2.data.avatarUrl).not.toBe(up.data.avatarUrl)
    expect(readdirSync(dir).length).toBe(1)

    const session = await api(t.app, riley, '/api/session')
    expect(session.data.me.avatarUrl).toBe(up2.data.avatarUrl)
    expect(session.data.members.find((m: any) => m.id === id).avatarUrl).toBe(up2.data.avatarUrl)

    const anon = await t.app.request('/' + up2.data.avatarUrl)
    expect(anon.status).toBe(401)

    const del = await api(t.app, riley, '/api/members/' + id + '/avatar', { method: 'DELETE' })
    expect(del.status).toBe(200)
    expect(del.data.avatarUrl).toBeNull()
    expect(readdirSync(dir).length).toBe(0)
  })

  it('rejects non-image files and other users\' pictures', async () => {
    const t = (current = makeApp())
    const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee') // first person: admin
    const riley = await asUser(t.app, t.password, 'Riley Okonkwo', 'riley')
    const sam = await asUser(t.app, t.password, 'Sam Patel', 'sam')
    const id = (await api(t.app, riley, '/api/session')).data.me.id as string
    const enc = new TextEncoder()
    const bad: [Uint8Array, string, string][] = [
      [enc.encode('<html><script>alert(1)</script></html>'), 'x.html', 'text/html'],
      [enc.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'x.svg', 'image/svg+xml'],
      [new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]), 'x.exe', 'application/octet-stream'],
      [enc.encode('just some text'), 'x.txt', 'text/plain'],
      // HTML renamed and labelled as a PNG is still rejected by the magic-byte check.
      [enc.encode('<html>hi</html>'), 'fake.png', 'image/png'],
    ]
    for (const [bytes, name, type] of bad) {
      const res = await api(t.app, riley, '/api/members/' + id + '/avatar', upload(bytes, name, type))
      expect(res.status, name).toBe(400)
    }
    const big = new Uint8Array(25 * 1024 * 1024 + 10)
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect((await api(t.app, riley, '/api/members/' + id + '/avatar', upload(big, 'big.png', 'image/png'))).status).toBe(400)

    const other = await api(t.app, sam, '/api/members/' + id + '/avatar', upload(await png(), 'me.png', 'image/png'))
    expect(other.status).toBe(403)
    expect(t.ctx.db.get<{ avatar_key: string | null }>('SELECT avatar_key FROM members WHERE id = ?', [id])!.avatar_key).toBeNull()

    // An admin may set someone else's picture.
    const byAdmin = await api(t.app, jordan, '/api/members/' + id + '/avatar', upload(await png(), 'me.png', 'image/png'))
    expect(byAdmin.status).toBe(200)
  })

  it('accepts a real image larger than the old 5 MB limit and resizes it to 512px', async () => {
    const t = (current = makeApp())
    const riley = await asUser(t.app, t.password, 'Riley Okonkwo', 'riley')
    const id = (await api(t.app, riley, '/api/session')).data.me.id as string
    // Random noise does not compress, so this PNG is comfortably over 6 MB.
    const width = 1600
    const height = 1600
    const noise = Buffer.alloc(width * height * 3)
    for (let i = 0; i < noise.length; i += 65536) {
      const chunk = Buffer.from(crypto.getRandomValues(new Uint8Array(Math.min(65536, noise.length - i))))
      chunk.copy(noise, i)
    }
    const bigPng = await sharp(noise, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer()
    expect(bigPng.length).toBeGreaterThan(6 * 1024 * 1024)
    expect(bigPng.length).toBeLessThanOrEqual(25 * 1024 * 1024)
    const up = await api(t.app, riley, '/api/members/' + id + '/avatar', upload(bigPng, 'big.png', 'image/png'))
    expect(up.status).toBe(200)
    const got = await t.app.request('/' + up.data.avatarUrl, { headers: { cookie: riley } })
    expect(got.status).toBe(200)
    const meta = await sharp(Buffer.from(await got.arrayBuffer())).metadata()
    expect(meta.width).toBe(512)
    expect(meta.height).toBe(512)
  })

  it('adds the avatar column to an older database', () => {
    const t = (current = makeApp())
    expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(25)
    const cols = t.ctx.db.all<{ name: string }>('PRAGMA table_info(members)').map((c) => c.name)
    expect(cols).toContain('avatar_key')
  })
})
