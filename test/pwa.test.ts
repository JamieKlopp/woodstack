import path from 'node:path'
import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { makeApp } from './helpers'
import { loadConfig } from '../src/server/config'
import { loadBranding } from '../src/server/branding'

// Serve the checked-in public assets (what Vite copies into dist/public) with zero cookies.
const publicDir = path.resolve(__dirname, '../src/client/public')
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function pngSize(buf: Uint8Array): [number, number] {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  return [v.getUint32(16), v.getUint32(20)]
}

describe('installable web app assets', () => {
  it('serves the manifest without a session', async () => {
    const t = makeApp({}, { publicDir })
    try {
      const res = await t.app.request('/manifest.webmanifest')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/manifest+json')
      const m = await res.json()
      expect(m.name).toBe('Woodstack')
      expect(m.short_name).toBe('Woodstack')
      expect(m.display).toBe('standalone')
      expect(m.theme_color).toBe('#111318')
      expect(m.background_color).toBe('#111318')
      const purposes = m.icons.map((i: { purpose: string }) => i.purpose)
      expect(purposes).toContain('any')
      expect(purposes).toContain('maskable')
      for (const icon of m.icons) {
        const r = await t.app.request('/' + icon.src.replace(/^\.?\//, ''))
        expect(r.status).toBe(200)
        expect(r.headers.get('content-type')).toBe('image/png')
        const buf = new Uint8Array(await r.arrayBuffer())
        expect([...buf.slice(0, 8)]).toEqual(PNG)
        const [w, h] = pngSize(buf)
        expect(w + 'x' + h).toBe(icon.sizes)
      }
    } finally {
      t.cleanup()
    }
  })

  it('serves every icon as a real image without a session', async () => {
    const t = makeApp({}, { publicDir })
    try {
      const pngs: Record<string, number> = {
        '/icons/icon-192.png': 192,
        '/icons/icon-512.png': 512,
        '/icons/icon-maskable-512.png': 512,
        '/apple-touch-icon.png': 180,
        '/favicon-32x32.png': 32,
      }
      for (const [url, size] of Object.entries(pngs)) {
        const res = await t.app.request(url)
        expect(res.status, url).toBe(200)
        expect(res.headers.get('content-type')).toBe('image/png')
        const buf = new Uint8Array(await res.arrayBuffer())
        expect([...buf.slice(0, 8)]).toEqual(PNG)
        expect(pngSize(buf)).toEqual([size, size])
      }
      const ico = await t.app.request('/favicon.ico')
      expect(ico.status).toBe(200)
      expect(ico.headers.get('content-type')).toBe('image/x-icon')
      const buf = new Uint8Array(await ico.arrayBuffer())
      expect([...buf.slice(0, 4)]).toEqual([0, 0, 1, 0])
      expect(buf[4]).toBeGreaterThanOrEqual(3)
    } finally {
      t.cleanup()
    }
  })

  it('uses full-bleed Carbon tiles on the app icons', async () => {
    const t = makeApp({}, { publicDir })
    try {
      for (const url of ['/icons/icon-512.png', '/icons/icon-192.png', '/icons/icon-maskable-512.png', '/apple-touch-icon.png']) {
        const res = await t.app.request(url)
        const { data, info } = await sharp(Buffer.from(await res.arrayBuffer())).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
        const px = (x: number, y: number) => data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)
        // Full-bleed Deep Navy squares: platforms apply their own corner masks.
        expect(px(0, 0)[3], url).toBe(255)
        expect(px(info.width - 1, info.height - 1)[3], url).toBe(255)
        const edge = [...px(Math.round(info.width * 0.25), info.height - 4)]
        // Carbon #111318 background.
        expect(edge[3], url).toBe(255)
        for (const [i, want] of [17, 19, 24].entries()) expect(Math.abs(edge[i] - want), url).toBeLessThanOrEqual(2)
      }
      const svg = await t.app.request('/favicon.svg')
      expect(svg.status).toBe(200)
      expect(svg.headers.get('content-type')).toBe('image/svg+xml')
      expect(await svg.text()).toContain('#F43F5E')
      const ico = new Uint8Array(await (await t.app.request('/favicon.ico')).arrayBuffer())
      expect(ico[4]).toBe(3)
    } finally {
      t.cleanup()
    }
  })
})

describe('Woodstack branding', () => {
  it('serves instance branding without a session', async () => {
    const t = makeApp({}, { publicDir })
    try {
      const res = await t.app.request('/api/branding')
      expect(res.status).toBe(200)
      const b = await res.json()
      expect(b.appName).toBe('Woodstack')
      expect(Array.isArray(b.themes)).toBe(true)
    } finally {
      t.cleanup()
    }
  })

  it('supports WOODSTACK_* env vars with WAYPOINT_* fallback', () => {
    try {
      const b1 = loadBranding({ WOODSTACK_APP_NAME: 'CustomWood', WAYPOINT_APP_NAME: 'OldWay' })
      // The core brand stays Woodstack; a custom legacy app name becomes the additive installation label.
      expect(b1.branding.appName).toBe('Woodstack')
      expect(b1.branding.instanceLabel).toBe('CustomWood')
      expect(loadConfig({ WOODSTACK_ENCRYPTION_KEY: 'enc-key-1', WAYPOINT_ENCRYPTION_KEY: 'old' }).encryptionKey).toBe('enc-key-1')

      const b2 = loadBranding({ WAYPOINT_APP_NAME: 'LegacyWay' })
      expect(b2.branding.appName).toBe('Woodstack')
      expect(b2.branding.instanceLabel).toBe('LegacyWay')
      expect(loadConfig({ WAYPOINT_ENCRYPTION_KEY: 'legacy-key' }).encryptionKey).toBe('legacy-key')
    } finally {
      loadBranding({})
    }
  })
})
