import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { api, asUser, json, login, makeApp, type TestApp } from './helpers'
import { loadBranding } from '../src/server/branding'
import { sniffLogo } from '../src/server/instanceBranding'
import { applyBranding, brandTitle, DEFAULT_BRANDING, getBranding } from '../src/shared/branding'
import { generateInstallationName, INSTALLATION_NAME_PREFIXES, INSTALLATION_NAME_SUFFIXES } from '../src/shared/installationNames'

const cleanups: TestApp[] = []
function app(env: NodeJS.ProcessEnv = {}) {
  const t = makeApp(env)
  cleanups.push(t)
  return t
}
afterEach(() => {
  while (cleanups.length) cleanups.pop()!.cleanup()
  loadBranding({})
})

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
const GIF = new TextEncoder().encode('GIF89a\x01\x00\x01\x00')
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)<\/script></svg>')

function upload(bytes: Uint8Array, name = 'logo.png', type = 'image/png') {
  const form = new FormData()
  form.append("file", new File([bytes.slice().buffer as ArrayBuffer], name, { type }))
  return { method: 'POST', body: form }
}

/** A second person joins through the shared site password and is a plain member. */
async function memberCookie(t: TestApp, name: string) {
  const cookie = await login(t.app, t.password)
  const id = await api(t.app, cookie, '/api/session/identity', json({ displayName: name, username: name.toLowerCase() }))
  expect(id.status).toBe(201)
  expect(id.data.me.role).toBe('member')
  return cookie
}

describe('installation label resolution', () => {
  it('defaults to no label and the Woodstack name', () => {
    const b = loadBranding({}).branding
    expect(b.appName).toBe('Woodstack')
    expect(b.instanceLabel).toBeNull()
  })

  it('reads WOODSTACK_INSTANCE_LABEL, falling back to WAYPOINT_INSTANCE_LABEL', () => {
    expect(loadBranding({ WOODSTACK_INSTANCE_LABEL: 'Acme Engineering', WAYPOINT_INSTANCE_LABEL: 'Old' }).branding.instanceLabel).toBe('Acme Engineering')
    expect(loadBranding({ WAYPOINT_INSTANCE_LABEL: 'Operations' }).branding.instanceLabel).toBe('Operations')
    const both = loadBranding({ WOODSTACK_INSTANCE_LABEL: 'Ops', WOODSTACK_APP_NAME: 'Custom Co' }).branding
    expect(both.instanceLabel).toBe('Ops')
    expect(both.appName).toBe('Woodstack')
  })

  it('turns a custom legacy app name into the installation label without renaming Woodstack', () => {
    for (const env of [{ WOODSTACK_APP_NAME: 'Northwind Boards' }, { WAYPOINT_APP_NAME: 'Northwind Boards' }]) {
      const b = loadBranding(env).branding
      expect(b.appName).toBe('Woodstack')
      expect(b.instanceLabel).toBe('Northwind Boards')
    }
    expect(loadBranding({ WOODSTACK_APP_NAME: 'Woodstack' }).branding.instanceLabel).toBeNull()
    expect(loadBranding({ WAYPOINT_APP_NAME: 'Waypoint' }).branding.instanceLabel).toBeNull()
  })

  it('serves the label in the public branding payload and page title', async () => {
    loadBranding({ WOODSTACK_INSTANCE_LABEL: 'Acme Engineering' })
    const t = app()
    const b = await (await t.app.request('/api/branding')).json()
    expect(b.appName).toBe('Woodstack')
    expect(b.instanceLabel).toBe('Acme Engineering')
    expect(b.instanceLogoUrl).toBeNull()
  })
})

describe('admin installation label', () => {
  it('lets a workspace admin set, persist, audit, and clear the label', async () => {
    loadBranding({ WOODSTACK_INSTANCE_LABEL: 'Env Label' })
    const t = app()
    const admin = await asUser(t.app, t.password, 'Admin Person', 'adminperson')
    const set = await api(t.app, admin, '/api/admin/branding', { ...json({ instanceLabel: '  Acme   Engineering ' }), method: 'PATCH' })
    expect(set.status).toBe(200)
    expect(set.data.instanceLabel).toBe('Acme Engineering')
    expect(set.data.labelSource).toBe('admin')
    expect((await (await t.app.request('/api/branding')).json()).instanceLabel).toBe('Acme Engineering')

    const audit = await api(t.app, admin, '/api/admin/audit?limit=10')
    expect(audit.data.entries.some((e: any) => e.action === 'branding.label_set')).toBe(true)

    const bad = await api(t.app, admin, '/api/admin/branding', { ...json({ instanceLabel: 'x'.repeat(61) }), method: 'PATCH' })
    expect(bad.status).toBe(400)
    const notText = await api(t.app, admin, '/api/admin/branding', { ...json({ instanceLabel: 42 }), method: 'PATCH' })
    expect(notText.status).toBe(400)

    const cleared = await api(t.app, admin, '/api/admin/branding', { ...json({ instanceLabel: null }), method: 'PATCH' })
    expect(cleared.status).toBe(200)
    expect(cleared.data.instanceLabel).toBe('Env Label')
    expect(cleared.data.labelSource).toBe('environment')
    expect((await (await t.app.request('/api/branding')).json()).instanceLabel).toBe('Env Label')
    const audit2 = await api(t.app, admin, '/api/admin/audit?limit=10')
    expect(audit2.data.entries.some((e: any) => e.action === 'branding.label_cleared')).toBe(true)
  })

  it('rejects non-admins and signed-out visitors', async () => {
    const t = app()
    const admin = await asUser(t.app, t.password, 'Admin Person', 'adminperson')
    const member = await memberCookie(t, 'Morgan')
    const denied = await api(t.app, member, '/api/admin/branding', { ...json({ instanceLabel: 'Nope' }), method: 'PATCH' })
    expect(denied.status).toBe(403)
    expect((await api(t.app, member, '/api/admin/branding')).status).toBe(403)
    expect((await t.app.request('/api/admin/branding', { ...json({ instanceLabel: 'Nope' }), method: 'PATCH' })).status).toBe(401)
    expect((await (await t.app.request('/api/branding')).json()).instanceLabel).toBeNull()
  })
})

describe('enterprise logo', () => {
  it('uploads, serves publicly, replaces, and removes the logo with audit entries', async () => {
    const t = app()
    const admin = await asUser(t.app, t.password, 'Admin Person', 'adminperson')
    expect((await t.app.request('/api/branding/logo')).status).toBe(404)

    const up = await api(t.app, admin, '/api/admin/branding/logo', upload(PNG))
    expect(up.status).toBe(201)
    expect(up.data.hasUploadedLogo).toBe(true)
    expect(up.data.instanceLogoUrl).toMatch(/^api\/branding\/logo\?v=\d+$/)
    const pub = await (await t.app.request('/api/branding')).json()
    expect(pub.instanceLogoUrl).toBe(up.data.instanceLogoUrl)
    expect(pub.appName).toBe('Woodstack')

    const img = await t.app.request('/' + up.data.instanceLogoUrl)
    expect(img.status).toBe(200)
    expect(img.headers.get('content-type')).toBe('image/png')
    expect(img.headers.get('x-content-type-options')).toBe('nosniff')

    const gif = await api(t.app, admin, '/api/admin/branding/logo', upload(GIF, 'logo.gif', 'image/gif'))
    expect(gif.status).toBe(201)
    expect(gif.data.instanceLogoUrl).not.toBe(up.data.instanceLogoUrl)
    expect((await t.app.request('/api/branding/logo')).headers.get('content-type')).toBe('image/gif')

    const del = await api(t.app, admin, '/api/admin/branding/logo', { method: 'DELETE' })
    expect(del.status).toBe(200)
    expect(del.data.hasUploadedLogo).toBe(false)
    expect((await t.app.request('/api/branding/logo')).status).toBe(404)
    expect((await (await t.app.request('/api/branding')).json()).instanceLogoUrl).toBeNull()

    const actions = (await api(t.app, admin, '/api/admin/audit?limit=20')).data.entries.map((e: any) => e.action)
    expect(actions).toContain('branding.logo_uploaded')
    expect(actions).toContain('branding.logo_replaced')
    expect(actions).toContain('branding.logo_removed')
  })

  it('rejects SVG and other non-image files, oversized files, and non-admins', async () => {
    const t = app()
    const admin = await asUser(t.app, t.password, 'Admin Person', 'adminperson')
    const svg = await api(t.app, admin, '/api/admin/branding/logo', upload(SVG, 'logo.png', 'image/png'))
    expect(svg.status).toBe(400)
    const big = new Uint8Array(2 * 1024 * 1024 + 1)
    big.set(PNG)
    expect((await api(t.app, admin, '/api/admin/branding/logo', upload(big))).status).toBe(400)
    expect(sniffLogo(SVG)).toBeNull()
    expect(sniffLogo(PNG)?.mime).toBe('image/png')

    const member = await memberCookie(t, 'Morgan')
    expect((await api(t.app, member, '/api/admin/branding/logo', upload(PNG))).status).toBe(403)
    expect((await api(t.app, member, '/api/admin/branding/logo', { method: 'DELETE' })).status).toBe(403)
    expect((await t.app.request('/api/branding/logo')).status).toBe(404)
  })
})

describe('Woodstack brand cannot be removed or replaced', () => {
  it('keeps appName Woodstack after a label, a logo upload, and WOODSTACK_APP_NAME', async () => {
    loadBranding({ WOODSTACK_APP_NAME: 'Something Else', WAYPOINT_APP_NAME: 'Another Name' })
    const t = app()
    const admin = await asUser(t.app, t.password, 'Admin Person', 'adminperson')
    await api(t.app, admin, '/api/admin/branding', { ...json({ instanceLabel: 'Woodstack' }), method: 'PATCH' })
    await api(t.app, admin, '/api/admin/branding/logo', upload(PNG))
    const b = await (await t.app.request('/api/branding')).json()
    expect(b.appName).toBe('Woodstack')
    expect(b.instanceLabel).toBe('Woodstack')
    expect(b.instanceLogoUrl).toBeTruthy()

    applyBranding({ ...DEFAULT_BRANDING, appName: 'Hijacked', instanceLabel: 'Label' })
    expect(getBranding().appName).toBe('Woodstack')
    expect(brandTitle()).toBe('Woodstack · Label')
  })

  it('always renders the W-Joinery Monogram and the Woodstack wordmark in the logotype', () => {
    const src = readFileSync(path.join(__dirname, '..', 'src', 'client', 'logotype.tsx'), 'utf8')
    expect(src).toContain('wp-mark')
    expect(src).toContain('{CORE_APP_NAME}')
    expect(src).not.toContain('wp-has-image')
    expect(src).not.toMatch(/brand\.logoUrl|brand\.appName/)
  })
})

describe('installation name generator', () => {
  it('generates tasteful names from the curated pool and never repeats the current label', () => {
    const pool = new Set<string>()
    for (const a of INSTALLATION_NAME_PREFIXES) for (const b of INSTALLATION_NAME_SUFFIXES) if (a.toLowerCase() !== b.toLowerCase()) pool.add(a + ' ' + b)
    expect(pool.size).toBeGreaterThan(500)
    const seen = new Set<string>()
    let current = ''
    for (let i = 0; i < 300; i++) {
      const next = generateInstallationName(current)
      expect(pool.has(next)).toBe(true)
      expect(next.toLowerCase()).not.toBe(current.toLowerCase())
      expect(next.length).toBeLessThanOrEqual(60)
      seen.add(next)
      current = next
    }
    expect(seen.size).toBeGreaterThan(50)
    expect(generateInstallationName('Keystone Works', () => 0)).not.toBe('Keystone Works')
  })
})

describe('site default colorway', () => {
  it('reads WOODSTACK_COLORWAY and allows admin override with audit entries and validation', async () => {
    loadBranding({ WOODSTACK_COLORWAY: 'signal-orange' })
    const t = app()
    const pub0 = await (await t.app.request('/api/branding')).json()
    expect(pub0.defaultAccent).toBe('signal-orange')

    const admin = await asUser(t.app, t.password, 'Admin Person', 'adminperson')
    const set = await api(t.app, admin, '/api/admin/branding', { ...json({ defaultAccent: 'timber-pine' }), method: 'PATCH' })
    expect(set.status).toBe(200)
    expect(set.data.defaultAccent).toBe('timber-pine')
    expect(set.data.adminDefaultAccent).toBe('timber-pine')
    expect(set.data.environmentDefaultAccent).toBe('signal-orange')
    expect(set.data.accentSource).toBe('admin')
    expect((await (await t.app.request('/api/branding')).json()).defaultAccent).toBe('timber-pine')

    const bad = await api(t.app, admin, '/api/admin/branding', { ...json({ defaultAccent: 'neon-pink' }), method: 'PATCH' })
    expect(bad.status).toBe(400)

    const cleared = await api(t.app, admin, '/api/admin/branding', { ...json({ defaultAccent: null }), method: 'PATCH' })
    expect(cleared.status).toBe(200)
    expect(cleared.data.defaultAccent).toBe('signal-orange')
    expect(cleared.data.accentSource).toBe('environment')

    const audit = await api(t.app, admin, '/api/admin/audit?limit=10')
    expect(audit.data.entries.some((e: any) => e.action === 'branding.colorway_set')).toBe(true)
    expect(audit.data.entries.some((e: any) => e.action === 'branding.colorway_cleared')).toBe(true)
  })
})
