import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DiffPreview } from '../src/client/approvalsDrawer'
import { formatReviewDetail } from '../src/client/homeProposalReview'
import { columnStorageKeys } from '../src/client/columnLayout'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { chromium, type Locator, type Page, type Browser, type BrowserContext, type BrowserContextOptions } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { api, asUser, json, makeApp, type TestApp } from './helpers'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const publicDir = path.join(root, 'dist', 'public')
const chrome = [process.env.WAYPOINT_CHROME, '/usr/local/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find((p): p is string => !!p && fs.existsSync(p)) ?? null
const enabled = !!chrome && fs.existsSync(path.join(publicDir, 'index.html'))

// Fixed UTC instants corresponding to Pacific standard time.
const START = '2026-12-21T17:00:12.000Z'
const DUE = '2026-12-31T01:00:34.000Z' // Dec 30, 5:00:34 PM PST
const LATE_DUE = '2027-01-01T01:00:34.000Z' // Dec 31, 5:00:34 PM PST

describe.skipIf(!enabled)('Chromium Start and Due field order', () => {
  let t: TestApp
  let server: ReturnType<typeof serve>
  let browser: Browser
  let baseUrl = ''
  let cookieHeader = ''
  let boardId = ''
  let listId = ''
  let cardId = ''
  let contexts: BrowserContext[] = []

  const patch = (id: string, body: Record<string, unknown>) =>
    api(t.app, cookieHeader, '/api/cards/' + id, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const getCard = async (id = cardId) => (await api(t.app, cookieHeader, '/api/cards/' + id)).data

  async function createCard(title: string, startAt: string | null, dueAt: string | null): Promise<string> {
    const created = await api(t.app, cookieHeader, '/api/lists/' + listId + '/cards', json({ title, startAt, dueAt }))
    expect(created.status).toBe(201)
    return created.data.cards.find((c: { title: string }) => c.title === title).id
  }

  beforeAll(async () => {
    t = makeApp({}, { publicDir })
    cookieHeader = await asUser(t.app, t.password, 'Demo Admin', 'demo.admin')
    server = await new Promise((resolve, reject) => {
      const s = serve({ fetch: t.app.fetch, hostname: '127.0.0.1', port: 0 }, () => resolve(s))
      s.on('error', reject)
    })
    baseUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  }, 60000)

  beforeEach(async () => {
    const board = (await api(t.app, cookieHeader, '/api/boards', json({ title: 'Demo board', visibility: 'workspace' }))).data
    boardId = board.id
    listId = (await api(t.app, cookieHeader, '/api/boards/' + boardId)).data.lists[0].id
    cardId = await createCard('Demo card', START, LATE_DUE)
  })

  afterEach(async () => {
    await Promise.all(contexts.map((c) => c.close()))
    contexts = []
  })

  afterAll(async () => {
    await browser?.close()
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
    t?.cleanup()
  })

  async function open(options: BrowserContextOptions = {}, card = true) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: 'America/Los_Angeles', ...options })
    contexts.push(context)
    const [name, ...rest] = cookieHeader.split('=')
    await context.addCookies([{ name, value: rest.join('='), url: baseUrl }])
    const page = await context.newPage()
    await page.goto(baseUrl + '/b/' + boardId + (card ? '/c/' + cardId : ''), { waitUntil: 'networkidle' })
    return page
  }


  async function checkPair(start: Locator, due: Locator, mode: 'stacked' | 'horizontal') {
    await start.waitFor({ state: 'attached', timeout: 8000 })
    await due.waitFor({ state: 'attached', timeout: 8000 })
    const a = await start.elementHandle()
    const b = await due.elementHandle()
    expect(a && b).toBeTruthy()
    const result = await a!.evaluate((el, other) => {
      const x = el.getBoundingClientRect()
      const y = (other as HTMLElement).getBoundingClientRect()
      return {
        dom: !!(el.compareDocumentPosition(other as Node) & Node.DOCUMENT_POSITION_FOLLOWING),
        stacked: x.bottom <= y.top + 1,
        horizontal: x.width > 0 && y.width > 0 && x.right <= y.left + 1 && x.top < y.bottom && y.top < x.bottom,
      }
    }, b!)
    expect(result.dom).toBe(true)
    expect(result[mode]).toBe(true)
  }

  async function focusedLabel(page: Page) {
    return page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null
      if (!el) return ''
      if (el instanceof HTMLInputElement && el.type === 'checkbox') return el.closest('label')?.textContent?.trim() ?? ''
      return el.getAttribute('aria-label') || el.textContent?.trim() || ''
    })
  }

  async function checkPicker(page: Page, trigger: Locator) {
    await trigger.click()
    const picker = page.locator('.date-picker')
    await picker.waitFor()
    const start = picker.locator('.date-picker-end').nth(0)
    const due = picker.locator('.date-picker-end').nth(1)
    expect(await picker.locator('.date-picker-end > span').allTextContents()).toEqual(['Start', 'Due'])
    await checkPair(start, due, 'horizontal')
    await start.focus()
    await page.keyboard.press('Tab')
    expect(await focusedLabel(page)).toMatch(/^Due/)
    await page.keyboard.press('Escape')
    await picker.waitFor({ state: 'hidden' })
  }

  async function view(page: Page, name: string) {
    const button = page.getByRole('button', { name: new RegExp('^' + name + '$', 'i') }).first()
    await button.dispatchEvent('click')
  }

  for (const phone of [false, true]) {
    const label = phone ? 'phone' : 'desktop'
    const options: BrowserContextOptions = phone
      ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce' }
      : { reducedMotion: 'reduce' }

    it('puts Start before Due in the card sidebar, including Tab order, on ' + label, async () => {
      const page = await open(options)
      const aside = page.locator('.sheet aside')
      const start = aside.getByRole('button', { name: /^Start date,/ })
      const due = aside.getByRole('button', { name: /^Due date,/ })
      await checkPair(start, due, 'stacked')
      expect(await aside.locator('.side-block > strong').allTextContents()).toEqual(expect.arrayContaining(['Start', 'Due']))
      const names = await aside.locator('.side-block > strong').allTextContents()
      expect(names.slice(0, 2)).toEqual(['Start', 'Due'])

      await start.focus()
      await page.keyboard.press('Tab')
      expect(await focusedLabel(page)).toMatch(/^Due date,/)
      await page.keyboard.press('Tab')
      expect(await focusedLabel(page)).toBe('Complete')
      await page.keyboard.press('Shift+Tab')
      expect(await focusedLabel(page)).toMatch(/^Due date,/)
      await page.keyboard.press('Shift+Tab')
      expect(await focusedLabel(page)).toMatch(/^Start date,/)
      await checkPicker(page, due)

      await api(t.app, cookieHeader, '/api/cards/' + cardId + '/archive', json({}))
      await page.reload({ waitUntil: 'networkidle' })
      const readonly = page.locator('.sheet aside .date-picker-readonly')
      await readonly.nth(1).waitFor()
      await checkPair(readonly.nth(0), readonly.nth(1), 'stacked')
      expect(await readonly.nth(0).evaluate((el) => el.closest('.side-block')?.querySelector('strong')?.textContent)).toBe('Start')
    }, 60000)

    it('puts Start before Due in Gantt, Live Timeline, and Calendar creation on ' + label, async () => {
      const page = await open(options, false)

      await view(page, 'Gantt')
      for (const title of ['Demo card']) {
        const start = page.getByRole('button', { name: new RegExp('^' + title + ', Start date,') })
        const due = page.getByRole('button', { name: new RegExp('^' + title + ', Due date,') })
        await checkPair(start, due, 'horizontal')
      }
      await checkPair(page.locator('.col-head-cell[data-col="start"]'), page.locator('.col-head-cell[data-col="due"]'), 'horizontal')
      const ganttStart = page.getByRole('button', { name: /^Demo card, Start date,/ })
      await ganttStart.focus()
      await page.keyboard.press('Tab')
      expect(await focusedLabel(page)).toMatch(/^Demo card, Due date,/)
      await checkPicker(page, ganttStart)

      await view(page, 'Timeline')
      for (const zoom of ['day', 'hour', 'minute']) {
        await page.locator('[data-pm-zoom="' + zoom + '"]').dispatchEvent('click')
        const start = page.getByRole('button', { name: /^Demo card, Start date,/ })
        const due = page.getByRole('button', { name: /^Demo card, Due date,/ })
        await checkPair(start, due, 'horizontal')
        await checkPair(page.locator('.col-head-cell[data-col="start"]'), page.locator('.col-head-cell[data-col="end"]'), 'horizontal')
        await start.focus()
        await page.keyboard.press('Tab')
        expect(await focusedLabel(page)).toMatch(/^Demo card, Due date,/)
      }
      await checkPicker(page, page.getByRole('button', { name: /^Demo card, Due date,/ }))

      await view(page, 'Calendar')
      await page.getByRole('button', { name: '+ Add card' }).dispatchEvent('click')
      const dialog = page.getByRole('dialog', { name: 'Add scheduled card' })
      const start = dialog.getByRole('button', { name: /^Start date,/ })
      const due = dialog.getByRole('button', { name: /^Due date,/ })
      await checkPair(start, due, 'horizontal')
      await start.focus()
      await page.keyboard.press('Tab')
      expect(await focusedLabel(page)).toMatch(/^Due date,/)
      await checkPicker(page, due)
    }, 60000)
  }

  it.each(['board', 'user'] as const)('keeps Start before Due with a saved %s column layout and preserves widths', async (scope) => {
    const page = await open({}, false)
    const session = (await api(t.app, cookieHeader, '/api/session')).data
    for (const [name, specView, end] of [['Gantt', 'gantt', 'due'], ['Timeline', 'timeline', 'end']] as const) {
      const keys = columnStorageKeys(specView, session.me.id, boardId)
      const key = scope === 'board' ? keys[0] : keys[1]
      const saved = { widths: { [end]: 150, start: 140 }, collapsed: [], order: [end, 'start'] }
      await page.evaluate(({ keys, key, saved }) => {
        for (const k of keys) localStorage.removeItem(k)
        localStorage.setItem(key, JSON.stringify(saved))
      }, { keys, key, saved })
      await page.reload({ waitUntil: 'networkidle' })
      await view(page, name)
      const startHeader = page.locator('.col-head-cell[data-col="start"]')
      const dueHeader = page.locator('.col-head-cell[data-col="' + end + '"]')
      await checkPair(startHeader, dueHeader, 'horizontal')
      expect((await startHeader.boundingBox())!.width).toBeCloseTo(140, 0)
      expect((await dueHeader.boundingBox())!.width).toBeCloseTo(150, 0)

      await page.getByTestId('columns-menu-btn').dispatchEvent('click')
      const toggles = await page.locator('[data-col-toggle]').evaluateAll((els) => els.map((el) => el.getAttribute('data-col-toggle')))
      expect(toggles.indexOf('start')).toBeGreaterThanOrEqual(0)
      expect(toggles.indexOf('start')).toBeLessThan(toggles.indexOf(end))
      await page.locator('[data-col-toggle="start"]').uncheck()
      await expect.poll(() => page.evaluate((k) => JSON.parse(localStorage.getItem(k) || '{}').collapsed, keys[0])).toContain('start')
      await page.locator('[data-col-toggle="start"]').check()
      await checkPair(startHeader, dueHeader, 'horizontal')
      await page.keyboard.press('Escape')
    }
  }, 60000)
})

describe('Start before Due in change reviews', () => {
  it.each([false, true])('orders stored date fields for display (compact: %s)', (compact) => {
    const before = { dueAt: START, dueComplete: false, title: 'Demo', startAt: START }
    const after = { dueAt: DUE, dueComplete: true, title: 'Demo', startAt: DUE }
    const html = renderToStaticMarkup(createElement(DiffPreview, { before, after, compact }))
    const keys = [...html.matchAll(/class="proposal-diff-key" title="([^"]+)"/g)].map((m) => m[1])
    expect(keys).toEqual(['startAt', 'dueAt', 'dueComplete', 'title'])
    expect(Object.keys(before)).toEqual(['dueAt', 'dueComplete', 'title', 'startAt'])
    expect(formatReviewDetail({ due_at: 'second', title: 'Demo', start_at: 'first' })).toBe('Start at: first; Due at: second; Title: Demo')
  })
})
