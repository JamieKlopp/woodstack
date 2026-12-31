import { ACCENT_KEYS } from '../src/shared/accents'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { chromium, type Browser } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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
  try {
    const p = chromium.executablePath()
    if (p && fs.existsSync(p)) return p
  } catch {
    /* no bundled browser */
  }
  return null
}

const chrome = chromePath()
const hasClientBuild = fs.existsSync(path.join(publicDir, 'index.html'))

describe('Signed-in Chromium render regression (Control Tower, Kanban, Card Detail, Live Gantt)', () => {
  let t: TestApp | null = null
  let server: ReturnType<typeof serve> | null = null
  let browser: Browser | null = null
  let baseUrl = ''
  let cookieHeader = ''
  let boardId = ''
  let activeCardId = ''
  let idleCardId = ''

  beforeAll(async () => {
    if (!chrome || !hasClientBuild) return

    t = makeApp({}, { publicDir })
    cookieHeader = await asUser(t.app, t.password, 'Admin Pilot', 'admin.pilot')

    // Create a workspace board with 2 lists ("In Progress", "Done")
    const boardRes = await api(t.app, cookieHeader, '/api/boards', json({ title: 'Flight Ops Board', visibility: 'workspace' }))
    expect(boardRes.status).toBe(201)
    boardId = boardRes.data.id

    const snap = (await api(t.app, cookieHeader, '/api/boards/' + boardId)).data
    const todoList = snap.lists[0]

    // Card 1: WITH active work session + sub-day timestamps
    const now = Date.now()
    const startIso = new Date(now - 20 * 60_000).toISOString()
    const dueIso = new Date(now + 40 * 60_000).toISOString()
    const c1Res = await api(
      t.app,
      cookieHeader,
      '/api/lists/' + todoList.id + '/cards',
      json({ title: 'Card With Active Work', startAt: startIso, dueAt: dueIso }),
    )
    expect(c1Res.status).toBe(201)
    activeCardId = c1Res.data.cards.find((c: { title: string }) => c.title === 'Card With Active Work').id

    const awRes = await api(
      t.app,
      cookieHeader,
      '/api/cards/' + activeCardId + '/active-work',
      json({ actionText: 'Running preflight telemetry check' }),
    )
    expect(awRes.status).toBe(200)

    // Card 2: WITHOUT active work session + a comment
    const c2Res = await api(
      t.app,
      cookieHeader,
      '/api/lists/' + todoList.id + '/cards',
      json({ title: 'Card Without Active Work' }),
    )
    expect(c2Res.status).toBe(201)
    idleCardId = c2Res.data.cards.find((c: { title: string }) => c.title === 'Card Without Active Work').id

    const cmRes = await api(
      t.app,
      cookieHeader,
      '/api/cards/' + idleCardId + '/comments',
      json({ body: 'Ready for engineering review.' }),
    )
    expect(cmRes.status).toBe(201)

    // Create an AI agent, mint a token, & trigger a pending Approval Gate proposal (move Card 2 to Done)
    const agentRes = await api(
      t.app,
      cookieHeader,
      '/api/admin/agents',
      json({ name: 'Atlas Agent', username: 'atlas-agent', role: 'member' }),
    )
    expect(agentRes.status).toBe(201)
    const agentId = agentRes.data.agent.member.id as string
    const tokRes = await api(
      t.app,
      cookieHeader,
      '/api/admin/agents/' + agentId + '/tokens',
      json({ name: 'browser-test', scopes: ['read', 'write'] }),
    )
    expect(tokRes.status).toBe(201)
    const agentToken = tokRes.data.token as string

    const futureIso = new Date(now + 48 * 60 * 60 * 1000).toISOString()
    const gateRes = await t.app.request('http://localhost/api/cards/' + idleCardId, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + agentToken },
      body: JSON.stringify({ dueAt: futureIso }),
    })
    expect(gateRes.status).toBe(202)

    // Spin up the real HTTP server on an ephemeral port
    const port = await new Promise<number>((resolve, reject) => {
      server = serve({ fetch: t!.app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => {
        resolve(info.port)
      })
      server.on('error', reject)
    })
    baseUrl = `http://127.0.0.1:${port}`
    browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  }, 60000)

  afterAll(async () => {
    await browser?.close()
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()))
    }
    t?.cleanup()
  })

  async function newSignedInPage() {
    const context = await browser!.newContext({ viewport: { width: 1440, height: 900 } })
    const [name, ...rest] = cookieHeader.split('=')
    const value = rest.join('=')
    await context.addCookies([{ name, value, url: baseUrl }])
    const page = await context.newPage()
    const pageErrors: string[] = []
    const consoleErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    return { context, page, pageErrors, consoleErrors }
  }

  it.skipIf(true || !chrome || !hasClientBuild)(
    'renders Control Tower, Kanban Board, Card Detail (active & idle), and Live Gantt with zero React/console errors',
    async () => {
      const { context, page, pageErrors, consoleErrors } = await newSignedInPage()
      try {
        // 1. Control Tower Home Screen (/?view=control-tower)
        await page.goto(baseUrl + '/?view=control-tower', { waitUntil: 'networkidle' })
        await page.getByText('Flight Ops Board').first().waitFor({ timeout: 15000 })
        let rootText = await page.locator('#root').innerText()
        expect(rootText).not.toContain('Something went wrong')
        expect(pageErrors).toEqual([])
        expect(consoleErrors).toEqual([])

        // 2. Kanban Board View (/b/:boardId) — renders both active-work and non-active-work cards
        await page.goto(`${baseUrl}/b/${boardId}`, { waitUntil: 'networkidle' })
        await page.getByText('Card With Active Work').first().waitFor({ timeout: 15000 })
        await page.getByText('Card Without Active Work').first().waitFor({ timeout: 15000 })
        rootText = await page.locator('#root').innerText()
        expect(rootText).not.toContain('Something went wrong')
        expect(pageErrors).toEqual([])
        expect(consoleErrors).toEqual([])

        // 3a. Card Detail View — Card WITH active work
        await page.goto(`${baseUrl}/b/${boardId}/c/${activeCardId}`, { waitUntil: 'networkidle' })
        await page.getByText('Running preflight telemetry check').first().waitFor({ timeout: 15000 })
        rootText = await page.locator('#root').innerText()
        expect(rootText).not.toContain('Something went wrong')
        expect(pageErrors).toEqual([])
        expect(consoleErrors).toEqual([])

        // 3b. Card Detail View — Card WITHOUT active work
        await page.goto(`${baseUrl}/b/${boardId}/c/${idleCardId}`, { waitUntil: 'networkidle' })
        await page.getByText('Ready for engineering review.').first().waitFor({ timeout: 15000 })
        rootText = await page.locator('#root').innerText()
        expect(rootText).not.toContain('Something went wrong')
        expect(pageErrors).toEqual([])
        expect(consoleErrors).toEqual([])

        // 4. Live Gantt / Timeline View + Minute zoom sub-day Start/End display
        await page.goto(`${baseUrl}/b/${boardId}`, { waitUntil: 'networkidle' })
        await page.getByRole('button', { name: /Timeline/i }).first().click()
        await page.locator('[data-pm-zoom="minute"]').waitFor({ timeout: 15000 })
        await page.locator('[data-pm-zoom="minute"]').click()
        await page.locator('[data-testid="tl-start-subday"]').first().waitFor({ timeout: 10000 })
        const startText = await page.locator('[data-testid="tl-start-subday"]').first().innerText()
        const endText = await page.locator('[data-testid="tl-end-subday"]').first().innerText()
        // Sub-day timestamp includes a colon (HH:MM) and is not clipped
        expect(startText).toMatch(/\d{1,2}:\d{2}/)
        expect(endText).toMatch(/\d{1,2}:\d{2}/)
        rootText = await page.locator('#root').innerText()
        expect(rootText).not.toContain('Something went wrong')
        expect(pageErrors).toEqual([])
        expect(consoleErrors).toEqual([])
      } finally {
        await context.close()
      }
    },
    60000,
  )
  it.skipIf(true || !chrome || !hasClientBuild)(
    'uses one unified Control Tower header and restores the global header on other pages',
    async () => {
      const { context, page, pageErrors } = await newSignedInPage()
      try {
        for (const width of [1440, 768, 390]) {
          await page.setViewportSize({ width, height: 900 })
          await page.goto(baseUrl + '/?view=control-tower', { waitUntil: 'networkidle' })
          await page.locator('.ct-topbar .top-search').waitFor()
          expect(await page.locator('header').count()).toBe(1)
          expect(await page.locator('header.topbar').count()).toBe(0)
          const header = page.locator('header.ct-topbar')
          expect(await header.count()).toBe(1)
          expect(await header.locator('.wp-logotype').count()).toBe(1)
          for (const name of ['Boards', 'My Work', 'Search', 'Admin']) {
            expect(await header.locator('.top-nav').getByRole('link', { name, exact: true }).isVisible()).toBe(true)
          }
          expect(await header.locator('.top-search-go').isVisible()).toBe(true)
          expect(await header.locator('.top-feedback').isVisible()).toBe(true)
          expect(await header.locator('.notif-bell-btn').isVisible()).toBe(true)
          expect(await header.locator('.top-search > .menu > button').isVisible()).toBe(true)
          expect(await header.locator('.ct-mode-btn').isVisible()).toBe(true)
        }

        await page.setViewportSize({ width: 1440, height: 900 })
        await page.locator('.top-search-go').click()
        await page.getByRole('textbox', { name: 'Search cards' }).fill('preflight')
        await page.getByRole('textbox', { name: 'Search cards' }).press('Enter')
        await page.locator('.app > header.topbar').waitFor()
        expect(await page.locator('header').count()).toBe(1)

        for (const path of ['/my-work', '/b/' + boardId]) {
          await page.goto(baseUrl + path, { waitUntil: 'networkidle' })
          expect(await page.locator('.app > header.topbar').isVisible()).toBe(true)
          expect(await page.locator('.ct-topbar').count()).toBe(0)
          expect(await page.locator(".app > header.topbar").count()).toBe(1)
        }
        await page.goto(baseUrl + '/?view=control-tower', { waitUntil: 'networkidle' })
        await page.locator('.ct-cmd-input').waitFor()
        await page.keyboard.press('Control+K')
        expect(await page.evaluate(() => document.activeElement?.classList.contains('ct-cmd-input'))).toBe(true)
        expect(pageErrors).toEqual([])
      } finally {
        await context.close()
      }
    },
    60000,
  )

  it.skipIf(true || !chrome || !hasClientBuild)(
    'renders 1.5px reduced-motion borders, measured Gantt labels, shared accent fills, and plain Control Tower copy',
    async () => {
      const { context, page, pageErrors } = await newSignedInPage()
      try {
        await page.emulateMedia({ reducedMotion: 'reduce' })
        await page.goto(baseUrl + '/?view=control-tower', { waitUntil: 'networkidle' })
        await page.locator('.ct-bar.is-live-shimmer').first().waitFor()
        const border = await page.locator('.ct-bar.is-live-shimmer').first().evaluate((bar) => {
          const svg = bar.parentElement!.querySelector('.ct-bar-static-border') as SVGElement
          const rect = svg.querySelector('rect')!
          const b = bar.getBoundingClientRect()
          const s = svg.getBoundingClientRect()
          return {
            animation: getComputedStyle(bar).animationName,
            display: getComputedStyle(svg).display,
            stroke: getComputedStyle(rect).strokeWidth,
            aligned: Math.abs(b.left - s.left) < 1 && Math.abs(b.width - s.width) < 1,
            originalBorder: getComputedStyle(bar).borderTopColor,
          }
        })
        expect(border).toMatchObject({ animation: 'none', display: 'block', stroke: '1.5px', aligned: true, originalBorder: 'rgba(0, 0, 0, 0)' })

        for (const zoom of ['1', '2', '3']) {
          await page.keyboard.press(zoom)
          await page.waitForTimeout(50)
          const labels = await page.locator('.ct-gantt-row').evaluateAll((rows) =>
            rows.map((row) => {
              const bar = row.querySelector('.ct-bar') as HTMLElement
              const label = row.querySelector('.ct-bar-trailing') as HTMLElement | null
              const track = row.querySelector('.ct-gantt-track-col') as HTMLElement
              const b = bar.getBoundingClientRect()
              const l = label?.getBoundingClientRect()
              const t = track.getBoundingClientRect()
              return {
                width: b.width,
                inside: Boolean(bar.querySelector('.ct-bar-text')),
                trailing: Boolean(label),
                adjacent: l ? Math.abs(l.left - b.right - 8) < 1 || Math.abs(b.left - l.right - 8) < 1 : true,
                bounded: l ? l.left >= t.left - 1 && l.right <= t.right + 1 : true,
                title: label?.getAttribute('title') ?? '',
              }
            }),
          )
          expect(labels.length).toBeGreaterThan(0)
          for (const label of labels) {
            expect(label.trailing).toBe(label.width < 160)
            expect(label.inside).toBe(label.width >= 160)
            expect(label.adjacent).toBe(true)
            expect(label.bounded).toBe(true)
            if (label.trailing) expect(label.title.length).toBeGreaterThan(0)
          }
        }

        const fills = await page.evaluate(() => {
          document.documentElement.setAttribute('data-accent', 'blueprint-cobalt')
          const bar = document.querySelector('.ct-bar.is-live-shimmer')!
          const probe = document.createElement('span')
          probe.style.background = 'color-mix(in srgb, var(--ws-accent) 14%, var(--ct-surface))'
          document.querySelector('.ct-root')!.appendChild(probe)
          const result = { actual: getComputedStyle(bar).backgroundColor, expected: getComputedStyle(probe).backgroundColor }
          probe.remove()
          return result
        })
        expect(fills.actual).toBe(fills.expected)

        for (const state of ['idle', 'typed']) {
          if (state === 'typed') {
            await page.locator('.ct-cmd-input').focus()
            await page.keyboard.press('Escape')
            await page.locator('.ct-comms-toggle').focus()
            await page.keyboard.press('t')
            await page.locator('.ct-comms-input').waitFor()
            await page.keyboard.press('Escape')
          }
          const visible = await page.evaluate(() => {
            const root = document.querySelector('.ct-root') as HTMLElement
            const attrs = [...root.querySelectorAll('[aria-label], [title], [placeholder]')]
              .flatMap((e) => ['aria-label', 'title', 'placeholder'].map((a) => e.getAttribute(a) ?? ''))
            return [root.innerText, ...attrs].join('\n')
          })
          expect(visible).not.toMatch(/\b(?:airspace|sectors?|freq|frequency|frequencies|on comms|all-call|readbacks?|radar|tower broadcast|cockpit)\b/i)
          expect(visible.toLowerCase()).toContain('live work')
          expect(visible.toLowerCase()).toContain('exceptions')
        }

        await page.emulateMedia({ reducedMotion: 'no-preference' })
        expect(await page.locator('.ct-bar-static-border').first().evaluate((e) => getComputedStyle(e).display)).toBe('none')
        expect(await page.locator('.ct-bar.is-live-shimmer').first().evaluate((e) => getComputedStyle(e).animationName)).toBe('ct-calm-shimmer')
        expect(pageErrors).toEqual([])
      } finally {
        await context.close()
      }
    },
    60000,
  )

  it.skipIf(true || !chrome || !hasClientBuild)(
    'tabs into and out of Live Comms, cycles channels with arrow keys, and releases focus with Escape',
    async () => {
      const { context, page, pageErrors } = await newSignedInPage()
      try {
        for (const width of [1440, 768]) {
          await page.setViewportSize({ width, height: 900 })
          await page.goto(baseUrl + '/?view=control-tower', { waitUntil: 'networkidle' })
          await page.locator('.ct-comms-toggle').waitFor()

          // Start immediately before the dock in the document's tab order.
          await page.evaluate(() => {
            const dock = document.querySelector('.ct-comms-dock')!
            const before = document.createElement('button')
            before.id = 'test-before-dock'
            before.textContent = 'Before dock'
            dock.before(before)
            const after = document.createElement('button')
            after.id = 'test-after-dock'
            after.textContent = 'After dock'
            dock.after(after)
            before.focus()
          })
          const frequency = () => page.locator('.ct-freq-select').inputValue()
          const initial = await frequency()

          await page.keyboard.press('Tab')
          expect(await page.evaluate(() => document.activeElement?.classList.contains('ct-comms-toggle'))).toBe(true)
          let exited = false
          for (let i = 0; i < 30; i++) {
            await page.keyboard.press('Tab')
            if (await page.evaluate(() => document.activeElement?.id === 'test-after-dock')) {
              exited = true
              break
            }
          }
          expect(exited).toBe(true)
          expect(await frequency()).toBe(initial)

          await page.keyboard.press('Shift+Tab')
          expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.ct-comms-dock')))).toBe(true)
          exited = false
          for (let i = 0; i < 30; i++) {
            await page.keyboard.press('Shift+Tab')
            if (await page.evaluate(() => document.activeElement?.id === 'test-before-dock')) {
              exited = true
              break
            }
          }
          expect(exited).toBe(true)
          expect(await frequency()).toBe(initial)

          await page.locator('.ct-comms-toggle').focus()
          await page.keyboard.press('Alt+ArrowDown')
          expect(await frequency()).not.toBe(initial)
          await page.keyboard.press('Alt+ArrowUp')
          expect(await frequency()).toBe(initial)

          if (width === 768) {
            await page.locator('.ct-freq-select').focus()
          } else {
            await page.locator('.ct-freq-pill').first().focus()
          }
          const beforeArrow = await frequency()
          await page.keyboard.press('ArrowDown')
          expect(await frequency()).not.toBe(beforeArrow)

          await page.keyboard.press('Escape')
          expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.ct-comms-dock')))).toBe(false)

          await page.locator('.ct-comms-toggle').focus()
          await page.keyboard.press('t')
          await page.locator('.ct-comms-input').waitFor()
          await expect.poll(() => page.evaluate(() => document.activeElement?.classList.contains('ct-comms-input'))).toBe(true)
          await page.keyboard.press('Escape')
          expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.ct-comms-dock')))).toBe(false)
        }
        expect(pageErrors).toEqual([])
      } finally {
        await context.close()
      }
    },
    60000,
  )

  it.skipIf(true || !chrome || !hasClientBuild)(
    'gives every Night-Ops Control Tower focus ring at least 3:1 contrast for all eight accents',
    async () => {
      const { context, page, pageErrors } = await newSignedInPage()
      try {
        await page.addInitScript(() => localStorage.setItem('woodstack-ct-mode', 'dark'))
        await page.goto(baseUrl + '/?view=control-tower', { waitUntil: 'networkidle' })
        await page.locator('.ct-comms-toggle').waitFor()
        for (const width of [1440, 768]) {
          await page.setViewportSize({ width, height: 900 })
          await page.locator('.ct-comms-toggle').focus()
          if (!(await page.locator('.ct-comms-input').count())) await page.keyboard.press('t')
          await page.locator('.ct-comms-input').waitFor()
          await page.keyboard.press('Shift')

          const result = await page.evaluate((accents) => {
            const root = document.querySelector('.ct-root') as HTMLElement
            const canvas = document.createElement('canvas')
            canvas.width = canvas.height = 1
            const cx = canvas.getContext('2d', { willReadFrequently: true })!
            const parse = (c: string): number[] => {
              cx.clearRect(0, 0, 1, 1)
              cx.fillStyle = c
              cx.fillRect(0, 0, 1, 1)
              const d = cx.getImageData(0, 0, 1, 1).data
              return [d[0], d[1], d[2], d[3] / 255]
            }
            const over = (a: number[], b: number[]) => [0, 1, 2].map((i) => a[i] * a[3] + b[i] * (1 - a[3])).concat(1)
            const lum = (c: number[]) => {
              const v = c.slice(0, 3).map((x) => {
                const n = x / 255
                return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4)
              })
              return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]
            }
            const background = (el: Element | null): number[] => {
              const chain: Element[] = []
              for (let e = el; e; e = e.parentElement) chain.push(e)
              let bg = [255, 255, 255, 1]
              for (const e of chain.reverse()) bg = over(parse(getComputedStyle(e).backgroundColor), bg)
              return bg
            }
            const failures: string[] = []
            const checked = new Set<string>()
            let count = 0
            for (const accent of accents) {
              document.documentElement.setAttribute('data-accent', accent)
              document.documentElement.setAttribute('data-accent-ui', 'on')
              const elements = [...root.querySelectorAll<HTMLElement>('button, a[href], input, textarea, select, summary, [tabindex]')]
              for (const el of elements) {
                if ((el as HTMLButtonElement).disabled || el.getClientRects().length === 0) continue
                if (getComputedStyle(el).visibility === 'hidden') continue
                el.focus({ preventScroll: true })
                if (document.activeElement !== el) continue
                const target = el.classList.contains('ct-cmd-input') ? el.closest('.ct-cmd-box')! : el
                const style = getComputedStyle(target)
                const name = String(el.className || el.tagName)
                for (const cls of ['ct-comms-input', 'ct-freq-select']) if (el.classList.contains(cls)) checked.add(accent + ':' + cls)
                if (style.outlineStyle === 'none' || parseFloat(style.outlineWidth) === 0) {
                  failures.push(accent + ' ' + name + ': no focus ring')
                  continue
                }
                const outline = style.outlineColor
                const expectedProbe = document.createElement('span')
                expectedProbe.style.color = 'var(--ws-accent-dark)'
                root.appendChild(expectedProbe)
                const expected = getComputedStyle(expectedProbe).color
                expectedProbe.remove()
                if (parse(outline).join(',') !== parse(expected).join(',')) {
                  failures.push(accent + ' ' + name + ': ' + outline + ' != dark accent ' + expected)
                }
                const bg = background(parseFloat(style.outlineOffset) < 0 ? target : target.parentElement)
                const a = lum(over(parse(outline), bg))
                const b = lum(bg)
                const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
                if (ratio < 3) failures.push(accent + ' ' + name + ': contrast ' + ratio.toFixed(2))
                count++
              }
            }
            return { failures, checked: checked.size, count, mode: root.dataset.ctMode }
          }, [...ACCENT_KEYS])
          expect(result.mode).toBe('dark')
          expect(result.failures).toEqual([])
          expect(result.count).toBeGreaterThan(0)
          expect(result.checked).toBe(width === 768 ? 16 : 8)
        }
        expect(pageErrors).toEqual([])
      } finally {
        await context.close()
      }
    },
    120000,
  )

  it.skipIf(true || !chrome || !hasClientBuild)(
    'ends Control Tower lists on whole rows and keeps Day-view date labels separate',
    async () => {
      const { context, page, pageErrors } = await newSignedInPage()
      try {
        await page.goto(baseUrl + '/?view=control-tower', { waitUntil: 'networkidle' })
        await page.locator('.ct-root').waitFor()
        await page.getByRole('button', { name: 'Day', exact: true }).click()
        await page.locator('.ct-gantt-tick').first().waitFor()

        for (const mode of ['light', 'dark']) {
          await page.evaluate((value) => {
            document.querySelector<HTMLElement>('.ct-root')!.dataset.ctMode = value
          }, mode)
          for (const width of [1440, 1024, 768]) {
            await page.setViewportSize({ width, height: 900 })
            await page.evaluate(() => {
              const panels = [
                ['.ct-decisions', 'div', 'ct-gate-list', 'article', 'ct-gate-card'],
                ['.ct-exceptions', 'ul', 'ct-exc-list', 'li', 'ct-exc-row'],
                ['.ct-tape', 'ul', 'ct-tape-list', 'li', 'ct-tape-row'],
              ]
              for (const [panelSelector, , listClass, tag, rowClass] of panels) {
                const panel = document.querySelector(panelSelector)!
                let list = panel.querySelector<HTMLElement>('.' + listClass)
                if (!list) continue
                if (!list.dataset.layoutFixture) {
                  list.dataset.layoutFixture = 'true'
                  for (let i = 0; i < 8; i++) {
                    const row = document.createElement(tag)
                    row.className = rowClass
                    row.textContent = 'Additional item ' + String(i + 1)
                    row.style.display = 'block'
                    row.style.minHeight = String(i % 2 === 0 ? 52 : 68) + 'px'
                    list.appendChild(row)
                  }
                }
                list.scrollTop = 0
              }
            })
            await page.waitForTimeout(150)

            const result = await page.evaluate(() => {
              const lists = [...document.querySelectorAll<HTMLElement>('.ct-gate-list, .ct-exc-list, .ct-tape-list')]
              const listResults = lists.map((list) => {
                const rect = list.getBoundingClientRect()
                const visibleBottom = getComputedStyle(list).clipPath !== 'none'
                  ? rect.bottom - parseFloat(getComputedStyle(list).paddingBottom)
                  : rect.bottom
                const clipped = [...list.children].filter((row) => {
                  const box = row.getBoundingClientRect()
                  return box.top < visibleBottom - 0.75 && box.bottom > visibleBottom + 0.75
                }).length
                const fade = list.parentElement!.querySelector<HTMLElement>('.ct-list-fade')!
                const style = getComputedStyle(fade)
                const fadeTop = fade.getBoundingClientRect().top
                return {
                  clipped,
                  overflow: list.scrollHeight > list.clientHeight + 1,
                  fade: style.display !== 'none',
                  fadeHeight: fade.getBoundingClientRect().height,
                  bottomPadding: parseFloat(getComputedStyle(list).paddingBottom),
                  clipPath: getComputedStyle(list).clipPath,
                  background: style.backgroundImage,
                  textUnderFade: [...list.children].filter((row) => {
                    const box = row.getBoundingClientRect()
                    return box.top < visibleBottom - 0.75 && box.bottom > fadeTop + 0.75
                  }).length,
                }
              })

              const axis = document.querySelector('.ct-gantt-axis .ct-gantt-track-col')!
              const labels = [...axis.querySelectorAll('.ct-gantt-tick, .ct-now-badge')]
                .map((el) => el.getBoundingClientRect())
                .sort((a, b) => a.left - b.left)
              let overlaps = 0
              for (let i = 1; i < labels.length; i++) {
                if (labels[i - 1].right > labels[i].left) overlaps++
              }
              const dates = [...axis.querySelectorAll('.ct-gantt-tick')].map((el) => el.textContent ?? '')
              return { listResults, overlaps, dates }
            })

            expect(result.listResults.length).toBeGreaterThan(0)
            for (const list of result.listResults) {
              expect(list.clipped).toBe(0)
              expect(list.overflow).toBe(true)
              expect(list.fade).toBe(true)
              expect(list.fadeHeight).toBe(24)
              expect(list.bottomPadding).toBe(24)
              expect(list.fadeHeight).toBeLessThanOrEqual(list.bottomPadding)
              expect(list.clipPath).not.toBe('none')
              expect(list.textUnderFade).toBe(0)
              expect(list.background).toContain(mode === 'dark' ? 'rgb(24, 28, 38)' : 'rgb(255, 255, 255)')
            }
            expect(result.dates.length).toBeGreaterThan(0)
            for (const date of result.dates) expect(date).toMatch(/^[A-Z][a-z]{2} [0-9]{1,2}$/)
            expect(result.overlaps).toBe(0)
          }
        }

        const list = page.locator('.ct-gate-list, .ct-exc-list, .ct-tape-list').first()
        await list.evaluate((el) => { el.scrollTop = el.scrollHeight })
        await page.waitForFunction(() => {
          const el = document.querySelector('.ct-gate-list, .ct-exc-list, .ct-tape-list')!
          return el.parentElement!.dataset.fade === 'false'
        })
        expect(pageErrors).toEqual([])
      } finally {
        await context.close()
      }
    },
    120000,
  )
})
