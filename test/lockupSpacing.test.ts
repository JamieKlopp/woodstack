import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { chromium, type Page } from 'playwright-core'
import { describe, expect, it } from 'vitest'
import { api, asUser, json, makeApp } from './helpers'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const publicDir = path.join(root, 'dist', 'public')
const chrome = [
  process.env.WAYPOINT_CHROME,
  '/usr/local/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((candidate) => candidate && fs.existsSync(candidate))
const skip = !chrome || !fs.existsSync(path.join(publicDir, 'index.html'))

describe('Brand kit lockup assets', () => {
  it('uses the standard mark-to-wordmark ratio in all standalone lockups', () => {
    for (const tone of ['light', 'dark', 'adaptive']) {
      const svg = fs.readFileSync(path.join(root, 'src/client/public/brand/wordmark-' + tone + '.svg'), 'utf8')
      const open = svg.match(/<svg\b[^>]*>/)![0]
      const attr = (name: string) => open.match(new RegExp('\\b' + name + '="([^"]+)"'))![1]
      const viewBox = attr('viewBox').split(/\s+/).map(Number)
      expect(viewBox).toEqual([0, 0, 274.714, 64])
      expect(Number(attr('width')) / Number(attr('height'))).toBeCloseTo(viewBox[2] / viewBox[3], 5)
      const transform = svg.match(/<g transform="translate\(([\d.]+),\s*([\d.]+)\) scale\(([\d.]+)\)"/)!
      const markSize = 512 * Number(transform[3])
      const fontSize = Number(svg.match(/font-size:\s*([\d.]+)px/)![1])
      const textX = Number(svg.match(/<text x="([\d.]+)"/)![1])
      expect(markSize).toBeCloseTo(fontSize * 1.25, 4)
      expect(textX - (Number(transform[1]) + markSize)).toBeCloseTo(markSize * 74 / 512, 2)
      expect(svg).not.toContain('@import')
    }
    const png = fs.readFileSync(path.join(root, 'src/client/public/icons/og-image.png'))
    expect(png.readUInt32BE(16)).toBe(1200)
    expect(png.readUInt32BE(20)).toBe(630)
    // The app and website share this approved 1200x630 Open Graph image.
    expect(createHash('sha256').update(png).digest('hex')).toBe('e4f4a4d459f75f182f38d7cd23d137ffa058b52d66d5510180bbe1a51e4b0cae')
    if (fs.existsSync(path.join(publicDir, 'index.html'))) {
      expect(fs.readFileSync(path.join(publicDir, 'icons/og-image.png')).equals(png)).toBe(true)
    }
  })
})

async function measure(page: Page, selector: string) {
  await page.evaluate(() => document.fonts.ready)
  return page.locator(selector).first().evaluate((el) => {
    const oauth = el.classList.contains('brand') && !el.matches('.wp-logotype')
    const mark = el.querySelector(oauth ? '.mark svg' : '.wp-mark')!
    const word = el.querySelector(oauth ? '.brand-name' : '.wp-word')!
    const co = el.querySelector('.wp-cobrand')
    const m = mark.getBoundingClientRect()
    const w = word.getBoundingClientRect()
    const range = document.createRange()
    range.selectNodeContents(word)
    const text = range.getBoundingClientRect()
    const style = getComputedStyle(mark)
    const wrapper = oauth ? mark.parentElement!.getBoundingClientRect() : m
    return {
      font: parseFloat(getComputedStyle(word).fontSize),
      markWidth: m.width,
      markHeight: m.height,
      wrapperWidth: wrapper.width,
      wrapperHeight: wrapper.height,
      gap: text.left - m.right,
      verticalCenterDifference: Math.abs((m.top + m.bottom) / 2 - (w.top + w.bottom) / 2),
      display: style.display,
      color: getComputedStyle(word).color,
      padding: style.padding,
      margin: style.margin,
      coBrandSeparation: co ? co.getBoundingClientRect().left - w.right : null,
    }
  })
}

describe('Horizontal logo lockups in Chromium', () => {
  it.skipIf(skip)('keeps the standard ratio across headers and OAuth while preserving co-branding and the stacked logo', async () => {
    const t = makeApp({}, { publicDir })
    let server: ReturnType<typeof serve> | null = null
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null
    const out = process.env.WOODSTACK_LOCKUP_CAPTURE_DIR
    const results: Record<string, unknown> = {}
    try {
      const cookie = await asUser(t.app, t.password, 'Brand Tester', 'brand.tester')
      const board = await api(t.app, cookie, '/api/boards', json({ title: 'Brand Board', visibility: 'workspace' }))
      expect(board.status).toBe(201)
      const registration = await api(t.app, cookie, '/api/oauth/register', json({
        client_name: 'Example Assistant',
        redirect_uris: ['https://example.com/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_method: 'none',
      }))
      expect(registration.status, registration.text).toBe(201)

      const port = await new Promise<number>((resolve) => {
        server = serve({ fetch: t.app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => resolve(info.port))
      })
      const base = 'http://127.0.0.1:' + String(port)
      const query = new URLSearchParams({
        client_id: registration.data.client_id,
        redirect_uri: 'https://example.com/callback',
        response_type: 'code',
        code_challenge: createHash('sha256').update('lockup-test-verifier-012345678901234567890123456789').digest('base64url'),
        code_challenge_method: 'S256',
        scope: 'read write',
        state: 'lockup-test',
      }).toString()

      browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
      for (const coBranded of [false, true]) {
        if (coBranded) {
          const label = await api(t.app, cookie, '/api/admin/branding', { ...json({ instanceLabel: 'Acme Engineering' }), method: 'PATCH' })
          expect(label.status, label.text).toBe(200)
          const form = new FormData()
          form.set('file', new Blob([fs.readFileSync(path.join(root, 'src/client/public/icons/icon-64.png'))], { type: 'image/png' }), 'customer.png')
          const upload = await api(t.app, cookie, '/api/admin/branding/logo', { method: 'POST', body: form })
          expect(upload.status, upload.text).toBe(201)
        }
        for (const width of [1440, 900, 899, 800, 768, 767, 390]) {
          const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' })
          try {
            const [name, ...rest] = cookie.split('=')
            await context.addCookies([{ name, value: rest.join('='), url: base }])
            const page = await context.newPage()
            const errors: string[] = []
            page.on('pageerror', (e) => errors.push(e.message))
            const surfaces = [
              { name: 'header', url: '/', selector: 'header.topbar .wp-logotype', font: width <= 800 ? 18 : 22 },
              { name: 'control-tower', url: '/?view=control-tower', selector: '.ct-logo', font: width >= 768 && width <= 899 ? 16 : 18 },
              { name: 'oauth', url: '/api/oauth/authorize?' + query, selector: 'main.card > .brand', font: 16 },
            ]
            for (const surface of surfaces) {
              await page.goto(base + surface.url, { waitUntil: 'networkidle' })
              await page.locator(surface.selector).first().waitFor()
              if (surface.name === 'header') {
                await page.locator('.simple-home').waitFor()
                expect(await page.locator('.ct-root').count()).toBe(0)
              } else if (surface.name === 'control-tower') {
                expect(new URL(page.url()).search).toBe('?view=control-tower')
                expect(await page.locator('.simple-home').count()).toBe(0)
              }
              if (surface.name === 'oauth') {
                expect(await page.locator('h1').innerText()).toBe('Authorize Example Assistant')
                expect(await page.locator(surface.selector).evaluate((el) => getComputedStyle(el).marginBottom)).toBe('18px')
              }
              const m = await measure(page, surface.selector)
              expect(m.font).toBeCloseTo(surface.font, 2)
              expect(m.markWidth).toBeCloseTo(m.font * 1.25, 1)
              expect(m.markHeight).toBeCloseTo(m.font * 1.25, 1)
              expect(m.wrapperWidth).toBeCloseTo(m.markWidth, 1)
              expect(m.wrapperHeight).toBeCloseTo(m.markHeight, 1)
              expect(Math.abs(m.gap - m.markWidth * 74 / 512)).toBeLessThan(0.05)
              expect(m.verticalCenterDifference).toBeLessThan(0.6)
              expect(m.display).toBe('block')
              if (surface.name === 'control-tower') expect(m.color).toBe('rgb(17, 19, 24)')
              expect(m.padding).toBe('0px')
              expect(m.margin).toBe('0px')
              if (coBranded && surface.name !== 'oauth') {
                expect(m.coBrandSeparation).toBeCloseTo(8, 1)
                const co = page.locator(surface.selector + ' .wp-cobrand')
                expect(await co.innerText()).toContain('Acme Engineering')
                expect(await co.locator('img').evaluate((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0)).toBe(true)
              }
              const key = surface.name + '-' + String(width) + (coBranded && surface.name !== 'oauth' ? '-cobrand' : '')
              results[key] = m
              if (out && (!coBranded || surface.name !== 'oauth')) {
                fs.mkdirSync(out, { recursive: true })
                if (surface.name === 'oauth') await page.screenshot({ path: path.join(out, key + '.png') })
                else await page.locator(surface.selector).locator('xpath=ancestor::header[1]').screenshot({ path: path.join(out, key + '.png') })
              }
              if (out && !coBranded && surface.name === 'control-tower') {
                await page.evaluate(() => localStorage.setItem('woodstack-ct-mode', 'dark'))
                await page.reload({ waitUntil: 'networkidle' })
                const dark = page.locator('.ct-root[data-ct-mode="dark"] .ct-logo')
                if (await dark.count()) {
                  await page.evaluate(() => document.fonts.ready)
                  await dark.locator('xpath=ancestor::header[1]').screenshot({ path: path.join(out, 'control-tower-' + String(width) + '-dark.png') })
                  const darkMeasure = await measure(page, '.ct-logo')
                  expect(darkMeasure.color).toBe('rgb(255, 255, 255)')
                  expect(darkMeasure.font).toBeCloseTo(surface.font, 2)
                  expect(darkMeasure.markWidth).toBeCloseTo(surface.font * 1.25, 1)
                  expect(Math.abs(darkMeasure.gap - surface.font * 1.25 * 74 / 512)).toBeLessThan(0.05)
                  results['control-tower-' + String(width) + '-dark'] = darkMeasure
                }
                await page.evaluate(() => localStorage.removeItem('woodstack-ct-mode'))
              }
            }

            if (!coBranded && (width === 1440 || width === 800 || width === 390)) {
              // Standalone Control Tower renders the logo without the brand link.
              await page.goto(base + '/?view=control-tower', { waitUntil: 'networkidle' })
              await page.locator('.ct-logo').waitFor()
              await page.locator('.ct-logo').evaluate((el) => {
                const link = el.closest('.ct-brand-link')
                if (link) link.replaceWith(el)
                el.closest('.ct-topbar')?.classList.remove('is-unified')
              })
              const standalone = await measure(page, '.ct-logo')
              expect(standalone.font).toBeCloseTo(18, 2)
              expect(standalone.markWidth).toBeCloseTo(22.5, 1)
              expect(standalone.markHeight).toBeCloseTo(22.5, 1)
              expect(Math.abs(standalone.gap - 22.5 * 74 / 512)).toBeLessThan(0.05)
              results['control-tower-' + String(width) + '-standalone'] = standalone
            }

            const anonymous = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' })
            try {
              const login = await anonymous.newPage()
              await login.goto(base + '/', { waitUntil: 'networkidle' })
              const stacked = login.locator('.wp-logotype.wp-stacked')
              await stacked.waitFor()
              const dimensions = await stacked.evaluate((el) => {
                const mark = el.querySelector('.wp-mark')!.getBoundingClientRect()
                const style = getComputedStyle(el)
                return { width: mark.width, height: mark.height, font: style.fontSize, gap: style.gap, direction: style.flexDirection }
              })
              expect(dimensions).toEqual({ width: 64, height: 64, font: '30px', gap: '10px', direction: coBranded ? 'row' : 'column' })
              results['stacked-' + String(width) + (coBranded ? '-cobrand' : '')] = dimensions

              const kits = await login.evaluate(async () => {
                const output: Record<string, unknown> = {}
                for (const tone of ['light', 'dark', 'adaptive']) {
                  const img = new Image()
                  img.style.height = '64px'
                  img.style.width = 'auto'
                  img.src = '/brand/wordmark-' + tone + '.svg'
                  document.body.appendChild(img)
                  await img.decode()
                  const r = img.getBoundingClientRect()
                  output[tone] = { width: r.width, height: r.height, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight }
                  img.remove()
                }
                return output
              })
              for (const tone of ['light', 'dark', 'adaptive']) {
                const kit = kits[tone] as { width: number; height: number }
                expect(kit.height).toBe(64)
                expect(kit.width).toBeCloseTo(274.714, 1)
              }
              if (!coBranded && width === 1440) results.kitCopies = kits
            } finally {
              await anonymous.close()
            }
            expect(errors).toEqual([])
          } finally {
            await context.close()
          }
        }
      }
      if (out) fs.writeFileSync(path.join(out, 'measurements.json'), JSON.stringify(results, null, 2))
    } finally {
      await browser?.close()
      if (server) {
        const closing = server as ReturnType<typeof serve>
        await new Promise<void>((resolve) => closing.close(() => resolve()))
      }
      t.cleanup()
    }
  }, 120000)
})
