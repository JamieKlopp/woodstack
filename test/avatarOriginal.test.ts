import { afterEach, describe, expect, it } from 'vitest'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { api, asUser, makeApp, type TestApp } from './helpers'

let current: TestApp | null = null
afterEach(() => {
  current?.cleanup()
  current = null
})

async function wide(w = 1600, h = 600): Promise<Buffer> {
  return sharp({ create: { width: w, height: h, channels: 3, background: '#cc8833' } }).jpeg().toBuffer()
}
async function square(): Promise<Buffer> {
  return sharp({ create: { width: 512, height: 512, channels: 3, background: '#336699' } }).png().toBuffer()
}

function upload(cropped: Buffer, opts: { original?: Buffer; crop?: unknown; recrop?: boolean } = {}): RequestInit {
  const form = new FormData()
  form.append('file', new Blob([cropped as BlobPart], { type: 'image/png' }), 'profile-picture.png')
  if (opts.original) form.append('original', new Blob([opts.original as BlobPart], { type: 'image/jpeg' }), 'photo.jpg')
  if (opts.crop !== undefined) form.append('crop', typeof opts.crop === 'string' ? opts.crop : JSON.stringify(opts.crop))
  if (opts.recrop) form.append('recrop', '1')
  return { method: 'POST', body: form }
}

type Row = { avatar_key: string | null; avatar_original_key: string | null; avatar_crop_json: string | null }
function row(t: TestApp, id: string): Row {
  return t.ctx.db.get<Row>('SELECT avatar_key, avatar_original_key, avatar_crop_json FROM members WHERE id = ?', [id])!
}
function files(t: TestApp): string[] {
  try {
    return readdirSync(path.join(t.dir, 'avatars')).sort()
  } catch {
    return []
  }
}
async function dims(res: Response) {
  const m = await sharp(Buffer.from(await res.arrayBuffer())).metadata()
  return { w: m.width, h: m.height }
}

const CROP_A = { zoom: 2.5, panX: 40, panY: -12, view: 300 }
const CROP_B = { zoom: 1, panX: 0, panY: 0, view: 280 }

describe('Original avatar and saved crop', () => {
  it('migration 13 adds the original and crop columns', () => {
    const t = (current = makeApp())
    expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(25)
    const cols = t.ctx.db.all<{ name: string }>('PRAGMA table_info(members)').map((c) => c.name)
    expect(cols).toContain('avatar_original_key')
    expect(cols).toContain('avatar_crop_json')
  })

  it('stores the uncropped original and crop settings with a new upload, and serves the original', async () => {
    const t = (current = makeApp())
    const riley = await asUser(t.app, t.password, 'Riley Okonkwo', 'riley')
    const id = (await api(t.app, riley, '/api/session')).data.me.id as string

    const up = await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await square(), { original: await wide(), crop: CROP_A }))
    expect(up.status).toBe(200)
    const r = row(t, id)
    expect(r.avatar_key).toBeTruthy()
    expect(r.avatar_original_key).toBeTruthy()
    expect(r.avatar_original_key).not.toBe(r.avatar_key)
    expect(JSON.parse(r.avatar_crop_json!)).toEqual(CROP_A)
    expect(files(t).length).toBe(2)

    const shown = await t.app.request('/' + up.data.avatarUrl, { headers: { cookie: riley } })
    expect(await dims(shown)).toEqual({ w: 512, h: 512 })

    const info = await api(t.app, riley, '/api/members/' + id + '/avatar-edit')
    expect(info.status).toBe(200)
    expect(info.data.hasOriginal).toBe(true)
    expect(info.data.crop).toEqual(CROP_A)
    expect(info.data.imageUrl).toMatch(new RegExp('^api/members/' + id + '/avatar-original'))

    const orig = await t.app.request('/' + info.data.imageUrl, { headers: { cookie: riley } })
    expect(orig.status).toBe(200)
    expect(orig.headers.get('content-type')).toBe('image/webp')
    expect(orig.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await dims(orig)).toEqual({ w: 1600, h: 600 })
    expect((await t.app.request('/' + info.data.imageUrl)).status).toBe(401)
  })

  it('bounds a very large original to 2048px and keeps its aspect ratio', async () => {
    const t = (current = makeApp())
    const riley = await asUser(t.app, t.password, 'Riley Okonkwo', 'riley')
    const id = (await api(t.app, riley, '/api/session')).data.me.id as string
    const up = await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await square(), { original: await wide(4000, 1000), crop: CROP_B }))
    expect(up.status).toBe(200)
    const orig = await t.app.request('/api/members/' + id + '/avatar-original', { headers: { cookie: riley } })
    expect(await dims(orig)).toEqual({ w: 2048, h: 512 })
  })

  it('re-crops from the original without losing it, and updates the saved crop', async () => {
    const t = (current = makeApp())
    const riley = await asUser(t.app, t.password, 'Riley Okonkwo', 'riley')
    const id = (await api(t.app, riley, '/api/session')).data.me.id as string
    await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await square(), { original: await wide(), crop: CROP_A }))
    const first = row(t, id)

    const again = await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await square(), { crop: CROP_B, recrop: true }))
    expect(again.status).toBe(200)
    const second = row(t, id)
    expect(second.avatar_original_key).toBe(first.avatar_original_key)
    expect(second.avatar_key).not.toBe(first.avatar_key)
    expect(JSON.parse(second.avatar_crop_json!)).toEqual(CROP_B)
    expect(files(t).length).toBe(2)
    expect(files(t)).not.toContain(first.avatar_key)

    const info = await api(t.app, riley, '/api/members/' + id + '/avatar-edit')
    expect(info.data.crop).toEqual(CROP_B)
    const orig = await t.app.request('/api/members/' + id + '/avatar-original', { headers: { cookie: riley } })
    expect(await dims(orig)).toEqual({ w: 1600, h: 600 })

    // Uploading a different photo replaces both files.
    const replaced = await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await square(), { original: await wide(900, 1200), crop: CROP_A }))
    expect(replaced.status).toBe(200)
    const third = row(t, id)
    expect(third.avatar_original_key).not.toBe(first.avatar_original_key)
    expect(files(t).sort()).toEqual([third.avatar_key, third.avatar_original_key].sort())
  })

  it('falls back to the displayed picture for older avatars uploaded before originals were kept', async () => {
    const t = (current = makeApp())
    const riley = await asUser(t.app, t.password, 'Riley Okonkwo', 'riley')
    const id = (await api(t.app, riley, '/api/session')).data.me.id as string
    // Old client: cropped file only.
    const up = await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await square()))
    expect(up.status).toBe(200)
    expect(row(t, id).avatar_original_key).toBeNull()

    const info = await api(t.app, riley, '/api/members/' + id + '/avatar-edit')
    expect(info.status).toBe(200)
    expect(info.data.hasOriginal).toBe(false)
    expect(info.data.crop).toBeNull()
    const orig = await t.app.request('/api/members/' + id + '/avatar-original', { headers: { cookie: riley } })
    expect(orig.status).toBe(200)
    expect(await dims(orig)).toEqual({ w: 512, h: 512 })

    // Re-adjusting a legacy picture still works and does not invent an original.
    const again = await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await square(), { crop: CROP_A, recrop: true }))
    expect(again.status).toBe(200)
    expect(row(t, id).avatar_original_key).toBeNull()
    expect(files(t).length).toBe(1)
  })

  it('removes the displayed picture, the original, and the crop settings together', async () => {
    const t = (current = makeApp())
    const riley = await asUser(t.app, t.password, 'Riley Okonkwo', 'riley')
    const id = (await api(t.app, riley, '/api/session')).data.me.id as string
    await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await square(), { original: await wide(), crop: CROP_A }))
    expect(files(t).length).toBe(2)
    const del = await api(t.app, riley, '/api/members/' + id + '/avatar', { method: 'DELETE' })
    expect(del.status).toBe(200)
    expect(row(t, id)).toEqual({ avatar_key: null, avatar_original_key: null, avatar_crop_json: null })
    expect(files(t).length).toBe(0)
    expect((await api(t.app, riley, '/api/members/' + id + '/avatar-edit')).status).toBe(404)
    expect((await t.app.request('/api/members/' + id + '/avatar-original', { headers: { cookie: riley } })).status).toBe(404)
  })

  it('keeps originals private to the member and admins, and rejects bad originals and crop settings', async () => {
    const t = (current = makeApp())
    const riley = await asUser(t.app, t.password, 'Riley Okonkwo', 'riley')
    const sam = await asUser(t.app, t.password, 'Sam Patel', 'sam')
    const jordan = await asUser(t.app, t.password, 'Jordan Lee', 'jordan.lee')
    const id = (await api(t.app, riley, '/api/session')).data.me.id as string
    await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await square(), { original: await wide(), crop: CROP_A }))

    expect((await t.app.request('/api/members/' + id + '/avatar-original', { headers: { cookie: sam } })).status).toBe(403)
    expect((await api(t.app, sam, '/api/members/' + id + '/avatar-edit')).status).toBe(403)
    const me = (await api(t.app, jordan, '/api/session')).data.me
    if (me.role === 'admin') expect((await t.app.request('/api/members/' + id + '/avatar-original', { headers: { cookie: jordan } })).status).toBe(200)

    const before = row(t, id)
    const badOriginal = await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await square(), { original: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), crop: CROP_A }))
    expect(badOriginal.status).toBe(400)
    const badCrop = await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await square(), { crop: '{nope', recrop: true }))
    expect(badCrop.status).toBe(400)
    const bigZoom = await api(t.app, riley, '/api/members/' + id + '/avatar', upload(await square(), { crop: { zoom: 9, panX: 0, panY: 0, view: 300 }, recrop: true }))
    expect(bigZoom.status).toBe(400)
    const huge = await api(
      t.app,
      riley,
      '/api/members/' + id + '/avatar',
      upload(await square(), { original: Buffer.concat([await wide(), Buffer.alloc(25 * 1024 * 1024)]), crop: CROP_A }),
    )
    expect(huge.status).toBe(400)
    expect(row(t, id)).toEqual(before)
    expect(files(t).length).toBe(2)
  })
})
