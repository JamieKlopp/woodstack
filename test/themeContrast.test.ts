import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { THEME_PRESET_TOKENS } from '../src/shared/customTheme'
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
      if (!el || seen.has(el)) continue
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

          await page.getByRole('button', { name: 'Approvals' }).click()
          await page.getByRole('dialog').waitFor()
          await page.getByRole('button', { name: 'Gate Settings' }).click()
          await page.locator('.approvals-policy-box').waitFor()
          await expectReadable(page, theme + ' approvals', '[role=dialog]')
          await page.keyboard.press('Escape')

          await page.getByRole('button', { name: 'Audit Log' }).click()
          await page.getByRole('dialog').waitFor()
          await expectReadable(page, theme + ' audit log', '[role=dialog]')
          await page.keyboard.press('Escape')

          await page.getByRole('button', { name: 'Webhooks' }).click()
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
          await page.keyboard.press('Escape')
        }
      } finally {
        await context.close()
      }
    },
    120000,
  )
})
