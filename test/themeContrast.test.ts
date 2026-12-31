import { ACCENT_KEYS } from '../src/shared/accents'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { THEME_PRESET_TOKENS } from '../src/shared/customTheme'
import { BOARD_THEME_KEYS } from '../src/shared/palette'
import { api, asUser, json, makeApp, type TestApp } from './helpers'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const publicDir = path.join(root, 'dist', 'public')

function chromePath(): string | null {
  const candidates = [
    process.env.WAYPOINT_CHROME,
    '/usr/local/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => !!p)
  for (const c of candidates) if (fs.existsSync(c)) return c
  return null
}

const chrome = chromePath()
const hasClientBuild = fs.existsSync(path.join(publicDir, 'index.html'))

type Failure = { text: string; ratio: number; min: number; color: string; bg: string }

async function contrastFailures(page: Page, rootSelector: string): Promise<Failure[]> {
  return page.evaluate((rootSelector) => {
    function parse(c: string) {
      const m = String(c).match(/rgba?\(([^)]+)\)/)
      if (!m) return null
      const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number)
      return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }
    }
    function lum(c: { r: number; g: number; b: number }) {
      const f = (v: number) => {
        v /= 255
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
      }
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
    }
    function contrast(a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }) {
      const L1 = lum(a)
      const L2 = lum(b)
      return (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05)
    }
    function bgOf(el: Element) {
      let n: Element | null = el
      const stack: { r: number; g: number; b: number; a: number }[] = []
      while (n && n.nodeType === 1) {
        const bg = parse(getComputedStyle(n).backgroundColor)
        if (bg && bg.a > 0) stack.push(bg)
        if (bg && bg.a >= 0.99) break
        n = n.parentElement
      }
      let base = { r: 255, g: 255, b: 255, a: 1 }
      for (let i = stack.length - 1; i >= 0; i--) {
        const c = stack[i]
        base = {
          r: c.r * c.a + base.r * (1 - c.a),
          g: c.g * c.a + base.g * (1 - c.a),
          b: c.b * c.a + base.b * (1 - c.a),
          a: 1,
        }
      }
      return base
    }
    const root = document.querySelector(rootSelector) ?? document.body
    const out: Failure[] = []
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const seen = new Set<Element>()
    while (walker.nextNode()) {
      const node = walker.currentNode
      const text = (node.textContent || '').trim()
      if (!text) continue
      const el = node.parentElement
      if (!el || seen.has(el) || el.closest('svg')) continue
      seen.add(el)
      const cs = getComputedStyle(el)
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue
      const rect = el.getBoundingClientRect()
      if (rect.width < 2 || rect.height < 2) continue
      const fg = parse(cs.color)
      if (!fg) continue
      const bg = bgOf(el)
      const ratio = contrast(fg, bg)
      const size = parseFloat(cs.fontSize)
      const weight = Number(cs.fontWeight) || 400
      const large = size >= 24 || (size >= 18.66 && weight >= 700)
      const min = large ? 3 : 4.5
      if (ratio + 0.01 < min) {
        out.push({
          text: text.slice(0, 60),
          ratio: Math.round(ratio * 100) / 100,
          min,
          color: cs.color,
          bg: 'rgb(' + Math.round(bg.r) + ',' + Math.round(bg.g) + ',' + Math.round(bg.b) + ')',
        })
      }
    }
    return out
  }, rootSelector)
}

describe('theme contrast guards', () => {
  it('does not paint surfaces with the undefined --surface-subtle token or fixed light --wp surfaces', () => {
    const css = fs.readFileSync(path.join(root, 'src/client/styles.css'), 'utf8')
    expect(css).not.toMatch(/var\(--surface-subtle/)
    const lightSurface = /background(?:-color)?:\s*var\(--wp-surface(?:-subtle|-hover)?\)/g
    expect(css.match(lightSurface) ?? []).toEqual([])
  })

  it('keeps the AI Connectors snippet cards on themed tokens', () => {
    const css = fs.readFileSync(path.join(root, 'src/client/styles.css'), 'utf8')
    const copy = css.match(/\.ai-copy\s*\{[^}]+\}/)?.[0] ?? ''
    const created = css.match(/\.ai-created\s*\{[^}]+\}/)?.[0] ?? ''
    expect(copy).toContain('background: var(--paper-2)')
    expect(copy).toContain('color: var(--ink)')
    expect(created).toContain('background: var(--paper-2)')
  })

  it('shows the woodstack server key and woodstack-mcp path in the connector snippets', () => {
    const src = fs.readFileSync(path.join(root, 'src/client/aiConnectors.tsx'), 'utf8')
    expect(src).toContain('mcpServers: { woodstack:')
    expect(src).toContain("args: ['-y', 'woodstack-mcp']")
    expect(src).toContain('bin/woodstack-mcp.mjs')
    expect(src).not.toContain('mcpServers: { waypoint:')
    expect(src).not.toContain('bin/waypoint-mcp.mjs')
  })
})

describe('stdio MCP bridge names', () => {
  function run(file: string, args: string[]) {
    return new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [file, ...args])
      let out = ''
      child.stdout.on('data', (d) => (out += d))
      child.stderr.on('data', (d) => (out += d))
      child.on('error', reject)
      child.on('exit', (code) => resolve({ code, out }))
    })
  }

  it('runs bin/woodstack-mcp.mjs and keeps bin/waypoint-mcp.mjs as a working shim', async () => {
    const next = await run('bin/woodstack-mcp.mjs', ['--help'])
    const shim = await run('bin/waypoint-mcp.mjs', ['--help'])
    expect(next.code).toBe(0)
    expect(shim.code).toBe(0)
    expect(next.out).toContain('woodstack-mcp')
    expect(shim.out).toBe(next.out)
    const shimSrc = fs.readFileSync(path.join(root, 'bin/waypoint-mcp.mjs'), 'utf8')
    expect(shimSrc).toContain("import './woodstack-mcp.mjs'")
  })
})

describe('Chromium theme contrast', () => {
  let t: TestApp | null = null
  let server: ReturnType<typeof serve> | null = null
  let browser: Browser | null = null
  let baseUrl = ''
  let cookieHeader = ''
  const boards: Record<string, string> = {}

  beforeAll(async () => {
    if (!chrome || !hasClientBuild) return
    t = makeApp({}, { publicDir })
    cookieHeader = await asUser(t.app, t.password, 'Demo Admin', 'demo.admin')
    const custom = await api(t.app, cookieHeader, '/api/themes/custom', json({ name: 'Demo Night', tokens: THEME_PRESET_TOKENS.midnight }))
    expect(custom.status).toBe(201)
    const customKey = 'custom:' + custom.data.id
    for (const theme of ['default', 'midnight', 'forest', 'signal-orange', customKey]) {
      const b = (await api(t.app, cookieHeader, '/api/boards', json({ title: 'Demo board', visibility: 'workspace' }))).data
      const patched = await api(t.app, cookieHeader, '/api/boards/' + b.id, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ theme }),
      })
      expect(patched.status).toBe(200)
      boards[theme] = b.id
      const snap = (await api(t.app, cookieHeader, '/api/boards/' + b.id)).data
      await api(t.app, cookieHeader, '/api/lists/' + snap.lists[0].id + '/cards', json({ title: 'Demo card' }))
    }
    await api(t.app, cookieHeader, '/api/tokens', json({ name: 'Demo token', scopes: ['read'] }))

    server = await new Promise((resolve, reject) => {
      const s = serve({ fetch: t!.app.fetch, hostname: '127.0.0.1', port: 0 }, () => resolve(s))
      s.on('error', reject)
    })
    const port = (server!.address() as { port: number }).port
    baseUrl = 'http://127.0.0.1:' + port
    browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  }, 60000)

  afterAll(async () => {
    await browser?.close()
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
    t?.cleanup()
  })

  async function signedInPage() {
    const context = await browser!.newContext({ viewport: { width: 1440, height: 960 } })
    const [name, ...rest] = cookieHeader.split('=')
    await context.addCookies([{ name, value: rest.join('='), url: baseUrl }])
    return { context, page: await context.newPage() }
  }

  async function expectReadable(page: Page, label: string, selector: string) {
    const failures = await contrastFailures(page, selector)
    expect(failures, label + ' ' + JSON.stringify(failures)).toEqual([])
  }

  it.skipIf(!chrome || !hasClientBuild)(
    'keeps AI Connectors, approvals, audit log, and board panels at WCAG AA in light and dark themes',
    async () => {
      const { context, page } = await signedInPage()
      try {
        for (const theme of Object.keys(boards)) {
          await page.goto(baseUrl + '/b/' + boards[theme], { waitUntil: 'networkidle' })
          await expectReadable(page, theme + ' board', 'body')

          await page.locator('.topbar .avatar').last().click()
          await page.getByRole('menuitem', { name: 'AI Connectors' }).click()
          const dialog = page.getByRole('dialog', { name: 'AI Connectors' })
          await dialog.waitFor()
          await expectReadable(page, theme + ' ai connectors', '[role=dialog]')
          const snippet = await dialog.locator('.ai-copy').first().evaluate((el) => getComputedStyle(el).backgroundColor)
          const dialogBg = await dialog.evaluate((el) => getComputedStyle(el).backgroundColor)
          if (theme === 'midnight' || theme === 'forest' || theme.startsWith('custom:')) {
            expect(snippet, theme + ' snippet surface').not.toBe('rgb(244, 244, 245)')
            expect(dialogBg, theme + ' dialog surface').not.toBe('rgba(0, 0, 0, 0)')
          }
          const configText = await dialog.locator('.ai-snippet').allTextContents()
          expect(configText.join('\n')).toContain('"woodstack"')
          expect(configText.join('\n')).not.toContain('"waypoint"')

          await dialog.getByRole('tab', { name: 'BYOAI Provider' }).click()
          await expectReadable(page, theme + ' byoai', '[role=dialog]')
          await page.keyboard.press('Escape')

          await page.locator('.board-tools-rollover > button').click()
          await page.getByRole('menuitem', { name: 'Approvals' }).click()
          await page.getByRole('dialog').waitFor()
          await page.getByRole('button', { name: 'Gate Settings' }).click()
          await page.locator('.approvals-policy-box').waitFor()
          await expectReadable(page, theme + ' approvals', '[role=dialog]')
          await page.keyboard.press('Escape')

          await page.locator('.board-tools-rollover > button').click()
          await page.getByRole('menuitem', { name: 'Audit Log' }).click()
          await page.getByRole('dialog').waitFor()
          await expectReadable(page, theme + ' audit log', '[role=dialog]')
          await page.keyboard.press('Escape')

          await page.locator('.board-tools-rollover > button').click()
          await page.getByRole('menuitem', { name: 'Webhooks' }).click()
          await page.getByRole('dialog').waitFor()
          await expectReadable(page, theme + ' webhooks', '[role=dialog]')
          await page.keyboard.press('Escape')

          await page.locator('.board-tools button.primary', { hasText: 'Board' }).click()
          await page.getByRole('dialog', { name: 'Board settings' }).waitFor()
          await expectReadable(page, theme + ' board settings', '[role=dialog]')
          await page.keyboard.press('Escape')

          await page.locator('.card').first().click()
          await page.waitForTimeout(300)
          await expectReadable(page, theme + ' card detail', 'body')
          const dueTrigger = page.locator('.date-picker-trigger').first()
          {
            expect(await dueTrigger.count()).toBe(1)
            await dueTrigger.click()
            await page.locator('.date-picker').waitFor()
            await expectReadable(page, theme + ' date picker', '.date-picker')
            await page.keyboard.press('Escape')
            await page.locator('.date-picker').waitFor({ state: 'hidden' })
          }
          await page.keyboard.press('Escape')
        }
      } finally {
        await context.close()
      }
    },
    120000,
  )

  it.skipIf(!chrome || !hasClientBuild)(
    'keeps the card date picker at WCAG AA for every accent in light and dark mode and in custom themes',
    async () => {
      const { context, page } = await signedInPage()
      try {
        const customKey = Object.keys(boards).find((key) => key.startsWith('custom:'))!
        for (const theme of ['default', 'midnight', 'forest', customKey]) {
          const snap = (await api(t!.app, cookieHeader, '/api/boards/' + boards[theme])).data
          const card = snap.cards[0]
          const updated = await api(t!.app, cookieHeader, '/api/cards/' + card.id, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              startAt: new Date(2026, 11, 21, 9).toISOString(),
              dueAt: new Date(2026, 11, 30, 17).toISOString(),
            }),
          })
          expect(updated.status).toBe(200)

          for (const accent of ACCENT_KEYS) {
            await page.goto(baseUrl + '/b/' + boards[theme] + '/c/' + card.id, { waitUntil: 'networkidle' })
            await page.emulateMedia({ reducedMotion: 'reduce' })
            const trigger = page.locator('.sheet .date-picker-trigger').first()
            await trigger.waitFor()
            await page.evaluate((accent) => {
              document.documentElement.setAttribute('data-accent', accent)
              document.documentElement.setAttribute('data-accent-ui', 'on')
            }, accent)
            // Keep the selected accent stable if the app rewrites the root attributes.
            await page.evaluate((accent) => {
              const root = document.documentElement
              new MutationObserver(() => {
                if (root.getAttribute('data-accent') !== accent) root.setAttribute('data-accent', accent)
                if (root.getAttribute('data-accent-ui') !== 'on') root.setAttribute('data-accent-ui', 'on')
              }).observe(root, { attributes: true, attributeFilter: ['data-accent', 'data-accent-ui'] })
            }, accent)
            await trigger.click()
            await page.locator('.date-picker').waitFor()
            await expectReadable(page, theme + ' ' + accent + ' date picker', '.date-picker')
            await page.locator('.date-picker').getByRole('button', { name: 'Change time' }).click()
            await expectReadable(page, theme + ' ' + accent + ' date picker time', '.date-picker')

            const outline = await page.locator('.date-picker-day.is-other').evaluate((el) => {
              const layer = getComputedStyle(el.closest('.date-picker')!)
              return { outline: layer.getPropertyValue('--dp-accent-text').trim(), surface: layer.getPropertyValue('--dp-surface').trim() }
            })
            expect(outline.outline).not.toBe('')
            expect(outline.outline).not.toBe(outline.surface)
          }
        }
      } finally {
        await context.close()
      }
    },
    180000,
  )

})

// Home and Control Tower also contain SVG labels and input placeholders.
async function homeContrastFailures(page: Page, rootSelector: string): Promise<Failure[]> {
  return page.evaluate((rootSelector) => {
    type Color = { r: number; g: number; b: number; a: number }
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    const cache = new Map<string, Color>()
    function parse(c: string): Color {
      const hit = cache.get(c)
      if (hit) return hit
      let out: Color
      const m = c.match(/^rgba?\(([^)]+)\)$/)
      if (m) {
        const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number)
        out = { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }
      } else {
        ctx.clearRect(0, 0, 1, 1)
        ctx.fillStyle = 'rgba(0, 0, 0, 0)'
        ctx.fillStyle = c
        ctx.fillRect(0, 0, 1, 1)
        const d = ctx.getImageData(0, 0, 1, 1).data
        out = { r: d[0], g: d[1], b: d[2], a: d[3] / 255 }
      }
      cache.set(c, out)
      return out
    }
    function mix(fg: Color, bg: Color, opacity = 1): Color {
      const a = fg.a * opacity
      return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 }
    }
    function lum(c: Color): number {
      const f = (v: number) => {
        v /= 255
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
      }
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
    }
    const scope = document.querySelector(rootSelector)
    if (!scope) throw new Error('Missing contrast scope: ' + rootSelector)
    const out: Failure[] = []
    function check(el: Element, text: string, placeholder = false) {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return
      // WCAG contrast requirements do not apply to inactive controls.
      if (el.closest(':disabled, [aria-disabled="true"]')) return
      const rect = el.getBoundingClientRect()
      if (rect.width < 2 || rect.height < 2) return
      const cs = getComputedStyle(el)
      const ps = placeholder ? getComputedStyle(el, '::placeholder') : cs
      const stack: Color[] = []
      let opacity = placeholder ? Number(ps.opacity) : 1
      for (let n: Element | null = el; n; n = n.parentElement) {
        const s = getComputedStyle(n)
        opacity *= Number(s.opacity)
      }
      for (let n: Element | null = el; n; n = n.parentElement) {
        const bg = parse(getComputedStyle(n).backgroundColor)
        if (bg.a > 0) stack.push(bg)
        if (bg.a >= 0.99) break
      }
      let bg: Color = { r: 255, g: 255, b: 255, a: 1 }
      for (let i = stack.length - 1; i >= 0; i--) bg = mix(stack[i], bg)
      const svg = el instanceof SVGElement
      const color = svg ? cs.fill : ps.color
      if (svg) opacity *= Number(cs.fillOpacity)
      const fg = mix(parse(color), bg, opacity)
      const l1 = lum(fg)
      const l2 = lum(bg)
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
      const size = parseFloat(cs.fontSize)
      const weight = Number(cs.fontWeight) || 400
      const min = size >= 24 || (size >= 18.66 && weight >= 700) ? 3 : 4.5
      if (ratio + 0.01 < min) {
        out.push({
          text: (placeholder ? 'placeholder: ' : '') + text.slice(0, 60),
          ratio: Math.round(ratio * 100) / 100,
          min,
          color,
          bg: 'rgb(' + [bg.r, bg.g, bg.b].map(Math.round).join(',') + ')',
        })
      }
    }
    const seen = new Set<Element>()
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement
      const text = (walker.currentNode.textContent || '').trim()
      if (!el || !text || seen.has(el) || el.closest('svg')) continue
      seen.add(el)
      check(el, text)
    }
    for (const el of scope.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')) {
      if (el instanceof HTMLInputElement && !['text', 'search', 'email', 'url', 'tel'].includes(el.type)) continue
      if (el.value) check(el, el.value)
      else if (el.placeholder) check(el, el.placeholder, true)
    }
    return out
  }, rootSelector)
}

describe('Chromium home and Control Tower contrast', () => {
  let t: TestApp | null = null
  let server: ReturnType<typeof serve> | null = null
  let browser: Browser | null = null
  let baseUrl = ''
  let cookieHeader = ''
  let midnightBoard = ''

  beforeAll(async () => {
    if (!chrome || !hasClientBuild) return
    t = makeApp({}, { publicDir })
    cookieHeader = await asUser(t.app, t.password, 'Demo Admin', 'demo.admin')
    const cards: string[] = []
    for (const theme of ['default', 'midnight', 'signal-orange']) {
      const b = await api(t.app, cookieHeader, '/api/boards', json({ title: 'Demo ' + theme, visibility: 'workspace' }))
      expect(b.status).toBe(201)
      const patched = await api(t.app, cookieHeader, '/api/boards/' + b.data.id, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ theme }),
      })
      expect(patched.status).toBe(200)
      if (theme === 'midnight') midnightBoard = b.data.id
      const snap = await api(t.app, cookieHeader, '/api/boards/' + b.data.id)
      for (let i = 1; i <= 2; i++) {
        const title = 'Demo ' + theme + ' card ' + String(i)
        const c = await api(t.app, cookieHeader, '/api/lists/' + snap.data.lists[0].id + '/cards', json({
          title,
          dueAt: i === 1 ? '2020-01-01T00:00:00.000Z' : '2027-03-05T00:00:00.000Z',
        }))
        cards.push(c.data.cards.find((x: { title: string }) => x.title === title).id)
      }
    }
    const agent = await api(t.app, cookieHeader, '/api/admin/agents', json({ name: 'Demo Agent', username: 'demo-agent', role: 'member' }))
    expect(agent.status).toBe(201)
    const token = await api(t.app, cookieHeader, '/api/admin/agents/' + agent.data.agent.member.id + '/tokens', json({ name: 'demo-agent', scopes: ['read', 'write'] }))
    const pending = [cards[1], cards[3], cards[5], cards[0]]
    for (let i = 0; i < pending.length; i++) {
      const res = await t.app.request(
        'http://localhost/api/cards/' + pending[i],
        i === 3
          ? { method: 'DELETE', headers: { authorization: 'Bearer ' + token.data.token } }
          : {
              method: 'PATCH',
              headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token.data.token },
              body: JSON.stringify({ dueAt: '2027-03-20T00:00:00.000Z' }),
            },
      )
      expect(res.status).toBe(202)
    }
    const port = await new Promise<number>((resolve) => {
      server = serve({ fetch: t!.app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => resolve(info.port))
    })
    baseUrl = 'http://127.0.0.1:' + String(port)
    browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  }, 60000)

  afterAll(async () => {
    await browser?.close()
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
    t?.cleanup()
  })

  async function openPage(colorScheme: 'light' | 'dark') {
    const context = await browser!.newContext({ viewport: { width: 1440, height: 960 }, colorScheme })
    const [name, ...rest] = cookieHeader.split('=')
    await context.addCookies([{ name, value: rest.join('='), url: baseUrl }])
    const page = await context.newPage()
    return { context, page }
  }

  async function expectHomeReadable(page: Page, label: string, selector = 'body') {
    await page.evaluate(async () => {
      const animations = document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity)
      await Promise.all(animations.map((a) => a.finished.catch(() => undefined)))
    })
    const failures = await homeContrastFailures(page, selector)
    expect(failures, label + ' ' + JSON.stringify(failures)).toEqual([])
  }

  // Board themes apply only inside a board. Home itself has one light appearance,
  // regardless of the operating system's color preference or Control Tower's saved mode.
  for (const preference of ['light', 'dark'] as const) {
    it.skipIf(!chrome || !hasClientBuild)(
      'keeps home approvals and proposal review readable with an OS ' + preference + ' preference',
      async () => {
        const { context, page } = await openPage(preference)
        try {
          if (preference === 'dark') {
            await page.addInitScript(() => localStorage.setItem('woodstack-ct-mode', 'dark'))
            await page.goto(baseUrl + '/b/' + midnightBoard, { waitUntil: 'networkidle' })
            expect(await page.locator('.app').getAttribute('data-theme')).toBe('midnight')
            await page.locator('.topbar .top-nav a', { hasText: 'Boards' }).click()
            await page.locator('.simple-home').waitFor()
            expect(new URL(page.url()).pathname).toBe('/')
          } else {
            await page.goto(baseUrl + '/', { waitUntil: 'networkidle' })
          }
          const toggle = page.locator('.home-approvals-toggle')
          await toggle.waitFor()
          expect(await page.locator('.app').getAttribute('data-theme')).toBe('default')
          expect(await page.locator('.app').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(250, 250, 250)')
          expect(await toggle.getAttribute('aria-expanded')).toBe('false')
          expect(await page.locator('.home-approval-count').textContent()).toBe('4')
          expect(await page.locator('#home-approvals-panel').isHidden()).toBe(true)
          await expectHomeReadable(page, preference + ' home collapsed')

          await toggle.hover()
          await expectHomeReadable(page, preference + ' home approvals hover', '.home-approvals')
          await toggle.click()
          await page.mouse.move(0, 0)
          expect(await toggle.getAttribute('aria-expanded')).toBe('true')
          expect(await page.locator('#home-approvals-panel').isVisible()).toBe(true)
          await expectHomeReadable(page, preference + ' home expanded')

          await page.locator('.home-approvals-more .home-link').click()
          expect(await page.locator('.home-approval').count()).toBe(4)
          await page.mouse.move(0, 0)
          await expectHomeReadable(page, preference + ' home all approvals', '.home-approvals')

          for (const text of ['wants to delete', 'wants to move the due date']) {
            await page.locator('.home-approval-text', { hasText: text }).first().click()
            const dialog = page.getByRole('dialog', { name: 'Review proposed change' })
            await dialog.waitFor()
            expect(await dialog.locator('.home-proposal-detail .proposal-diff').isVisible()).toBe(true)
            await page.mouse.move(0, 0)
            await expectHomeReadable(page, preference + ' review: ' + text, '[role=dialog]')
            await dialog.locator('.home-detail-close').click()
            await dialog.waitFor({ state: 'hidden' })
          }
        } finally {
          await context.close()
        }
      },
      60000,
    )
  }

  it.skip(
    'keeps Control Tower readable in Daylight and Night-Ops Carbon (Control Tower removed)',
    async () => {
      const { context, page } = await openPage('light')
      try {
        await page.goto(baseUrl + '/?view=control-tower', { waitUntil: 'networkidle' })
        const ct = page.locator('.ct-root')
        await ct.waitFor()
        await page.locator('.ct-gate-card').first().waitFor()
        expect(await ct.getAttribute('data-ct-mode')).toBe('light')
        expect(await page.locator('.ct-gate-card .proposal-diff').count()).toBeGreaterThan(0)
        await expectHomeReadable(page, 'Control Tower Daylight')

        await page.getByRole('button', { name: 'Switch to Night-Ops Carbon mode' }).click()
        await page.mouse.move(0, 0)
        expect(await ct.getAttribute('data-ct-mode')).toBe('dark')
        expect(await page.evaluate(() => localStorage.getItem('woodstack-ct-mode'))).toBe('dark')
        await expectHomeReadable(page, 'Control Tower Night-Ops Carbon')

        await page.reload({ waitUntil: 'networkidle' })
        await page.locator('.ct-gate-card').first().waitFor()
        expect(await ct.getAttribute('data-ct-mode')).toBe('dark')
        await expectHomeReadable(page, 'Control Tower saved Night-Ops Carbon')
      } finally {
        await context.close()
      }
    },
    60000,
  )
})

// The board contrast test above originally checked an empty Approvals dialog,
// so it never rendered or measured the pending badge.
describe('Chromium pending approval badge contrast', () => {
  it.skipIf(!chrome || !hasClientBuild)(
    'measures the visible pending badge in the Approvals dialog in every built-in theme and a custom theme',
    async () => {
      const t = makeApp({}, { publicDir })
      let server: ReturnType<typeof serve> | null = null
      let browser: Browser | null = null
      try {
        const cookie = await asUser(t.app, t.password, 'Demo Admin', 'demo.admin')
        const custom = await api(t.app, cookie, '/api/themes/custom', json({ name: 'Demo Night', tokens: THEME_PRESET_TOKENS.midnight }))
        expect(custom.status).toBe(201)
        const agent = await api(t.app, cookie, '/api/admin/agents', json({ name: 'Demo Agent', username: 'demo-agent', role: 'member' }))
        expect(agent.status).toBe(201)
        const token = await api(t.app, cookie, '/api/admin/agents/' + agent.data.agent.member.id + '/tokens', json({ name: 'demo-agent', scopes: ['read', 'write'] }))
        expect(token.status).toBe(201)
        const themes = [...BOARD_THEME_KEYS, 'custom:' + custom.data.id]
        const boards: Record<string, string> = {}
        for (const theme of themes) {
          const b = await api(t.app, cookie, '/api/boards', json({ title: 'Pending badge board', visibility: 'workspace' }))
          expect(b.status).toBe(201)
          boards[theme] = b.data.id
          const snap = await api(t.app, cookie, '/api/boards/' + b.data.id)
          const c = await api(t.app, cookie, '/api/lists/' + snap.data.lists[0].id + '/cards', json({ title: 'Pending card', dueAt: '2027-03-05T00:00:00.000Z' }))
          expect(c.status).toBe(201)
          const pending = await t.app.request('http://localhost/api/cards/' + c.data.cards[0].id, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token.data.token },
            body: JSON.stringify({ dueAt: '2027-03-20T00:00:00.000Z' }),
          })
          expect(pending.status).toBe(202)
        }

        for (const theme of themes) {
          const patched = await api(t.app, cookie, '/api/boards/' + boards[theme], {
            method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ theme }),
          })
          expect(patched.status, theme + ' ' + patched.text).toBe(200)
        }

        const port = await new Promise<number>((resolve) => {
          server = serve({ fetch: t.app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => resolve(info.port))
        })
        const base = 'http://127.0.0.1:' + String(port)
        browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
        const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, reducedMotion: 'reduce' })
        const [name, ...rest] = cookie.split('=')
        await context.addCookies([{ name, value: rest.join('='), url: base }])
        const page = await context.newPage()
        const failures: string[] = []

        for (const theme of themes) {
          await page.goto(base + '/b/' + boards[theme], { waitUntil: 'networkidle' })
          await page.locator('.board-tools-rollover > button').click()
          await page.getByRole('menuitem', { name: /^Approvals/ }).click()
          const dialog = page.getByRole('dialog', { name: 'Agent Approvals & Exception Queue' })
          await dialog.waitFor()
          const badge = dialog.locator('.approvals-list .proposal-card.status-pending .proposal-status.st-pending')
          await badge.first().waitFor({ state: 'visible' })
          expect(await badge.count(), theme + ' pending badge').toBe(1)
          expect((await badge.textContent())?.trim()).toBe('pending')

          const measured = await badge.evaluate((el) => {
            const canvas = document.createElement('canvas')
            canvas.width = canvas.height = 1
            const ctx = canvas.getContext('2d', { willReadFrequently: true })!
            function parse(c: string) {
              const m = c.match(/^rgba?\(([^)]+)\)$/)
              if (m) {
                const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number)
                return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }
              }
              ctx.clearRect(0, 0, 1, 1)
              ctx.fillStyle = c
              ctx.fillRect(0, 0, 1, 1)
              const d = ctx.getImageData(0, 0, 1, 1).data
              return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 }
            }
            function mix(fg: ReturnType<typeof parse>, bg: ReturnType<typeof parse>, opacity = 1) {
              const a = fg.a * opacity
              return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 }
            }
            function lum(c: { r: number; g: number; b: number }) {
              const f = (v: number) => {
                v /= 255
                return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
              }
              return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
            }
            const stack: ReturnType<typeof parse>[] = []
            let opacity = 1
            for (let n: Element | null = el; n; n = n.parentElement) {
              const s = getComputedStyle(n)
              opacity *= Number(s.opacity)
              const bg = parse(s.backgroundColor)
              if (bg.a > 0) stack.push(bg)
              if (bg.a >= 0.99) break
            }
            let bg = { r: 255, g: 255, b: 255, a: 1 }
            for (let i = stack.length - 1; i >= 0; i--) bg = mix(stack[i], bg)
            const color = parse(getComputedStyle(el).color)
            const fg = mix(color, bg, opacity)
            const l1 = lum(fg), l2 = lum(bg)
            const hex = (c: { r: number; g: number; b: number }) => '#' + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')
            return {
              ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05),
              color: hex(fg),
              bg: hex(bg),
              appliedTheme: document.querySelector('.app')?.getAttribute('data-theme'),
            }
          })
          const label = theme.startsWith('custom:') ? 'custom midnight' : theme
          console.log('PENDING_BADGE ' + JSON.stringify({ theme: label, ...measured, ratio: Math.round(measured.ratio * 100) / 100 }))
          expect(measured.appliedTheme, label).toBe(theme.startsWith('custom:') ? 'custom' : theme)
          if (measured.ratio < 4.5) failures.push(label + ': ' + measured.ratio.toFixed(2) + ' (' + measured.color + ' on ' + measured.bg + ')')
        }
        expect(failures).toEqual([])
      } finally {
        await browser?.close()
        if (server) {
          const closing = server as ReturnType<typeof serve>
          await new Promise<void>((resolve) => closing.close(() => resolve()))
        }
        t.cleanup()
      }
    },
    120000,
  )
})
