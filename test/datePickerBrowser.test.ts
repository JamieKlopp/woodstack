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
  return null
}

const chrome = chromePath()
const hasClientBuild = fs.existsSync(path.join(publicDir, 'index.html'))

describe('Chromium card date picker', () => {
  let t: TestApp | null = null
  let server: ReturnType<typeof serve> | null = null
  let browser: Browser | null = null
  let baseUrl = ''
  let cookieHeader = ''
  let boardId = ''
  let cardId = ''

  beforeAll(async () => {
    if (!chrome || !hasClientBuild) return
    t = makeApp({}, { publicDir })
    cookieHeader = await asUser(t.app, t.password, 'Demo Admin', 'demo.admin')
    const board = (await api(t.app, cookieHeader, '/api/boards', json({ title: 'Demo board', visibility: 'workspace' }))).data
    boardId = board.id
    const snap = (await api(t.app, cookieHeader, '/api/boards/' + boardId)).data
    const startAt = new Date(2026, 11, 21, 9, 0, 0).toISOString()
    const dueAt = new Date(2026, 11, 31, 17, 0, 0).toISOString()
    const created = await api(t.app, cookieHeader, '/api/lists/' + snap.lists[0].id + '/cards', json({ title: 'Demo card', startAt, dueAt }))
    expect(created.status).toBe(201)
    cardId = created.data.cards.find((c: { title: string }) => c.title === 'Demo card').id
    server = await new Promise((resolve, reject) => {
      const s = serve({ fetch: t!.app.fetch, hostname: '127.0.0.1', port: 0 }, () => resolve(s))
      s.on('error', reject)
    })
    baseUrl = 'http://127.0.0.1:' + (server!.address() as { port: number }).port
    browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  }, 60000)

  afterAll(async () => {
    await browser?.close()
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
    t?.cleanup()
  })

  async function signedIn(viewport: { width: number; height: number }) {
    const context = await browser!.newContext({ viewport })
    const [name, ...rest] = cookieHeader.split('=')
    await context.addCookies([{ name, value: rest.join('='), url: baseUrl }])
    return { context, page: await context.newPage() }
  }

  it.skipIf(!chrome || !hasClientBuild)('opens, saves a day, keeps time, and closes only the picker on Escape', async () => {
    const { context, page } = await signedIn({ width: 1440, height: 900 })
    try {
      await page.goto(baseUrl + '/b/' + boardId + '/c/' + cardId, { waitUntil: 'networkidle' })
      const due = page.getByRole('button', { name: /Due date,/ })
      await due.click()
      const picker = page.getByRole('dialog', { name: 'Choose due date' })
      await picker.waitFor()
      await page.keyboard.press('Escape')
      await picker.waitFor({ state: 'hidden' })
      await expect.poll(async () => page.locator('.sheet').count()).toBe(1)
      await expect.poll(async () => due.evaluate((el) => el === document.activeElement)).toBe(true)

      await due.click()
      await picker.waitFor()
      await picker.locator('[data-day="2026-12-30"]').click()
      await picker.waitFor({ state: 'hidden' })
      const saved = (await api(t!.app, cookieHeader, '/api/cards/' + cardId)).data
      const dueDate = new Date(saved.dueAt)
      expect(dueDate.getFullYear()).toBe(2026)
      expect(dueDate.getMonth()).toBe(11)
      expect(dueDate.getDate()).toBe(30)
      expect(dueDate.getHours()).toBe(17)
      const startDate = new Date(saved.startAt)
      expect(startDate.getDate()).toBe(21)
      expect(startDate.getHours()).toBe(9)
    } finally {
      await context.close()
    }
  }, 60000)

  it.skipIf(!chrome || !hasClientBuild)('uses a bottom sheet on a phone and rejects an inverted range', async () => {
    const { context, page } = await signedIn({ width: 390, height: 844 })
    try {
      await page.goto(baseUrl + '/b/' + boardId + '/c/' + cardId, { waitUntil: 'networkidle' })
      await page.getByRole('button', { name: /Start date,/ }).click()
      const picker = page.getByRole('dialog', { name: 'Choose start date' })
      await picker.waitFor()
      expect(await picker.evaluate((el) => el.classList.contains('is-sheet'))).toBe(true)
      await picker.getByRole('button', { name: 'Close' }).click()
      await picker.waitFor({ state: 'hidden' })

      await page.getByRole('button', { name: /Due date,/ }).click()
      const duePicker = page.getByRole('dialog', { name: /Choose due date/ })
      await duePicker.waitFor()
      await duePicker.locator('[data-day="2026-12-01"]').click()
      await duePicker.getByText("Due date can't be before the start date.").waitFor()
      const saved = (await api(t!.app, cookieHeader, '/api/cards/' + cardId)).data
      expect(new Date(saved.dueAt).getDate()).toBe(30)
    } finally {
      await context.close()
    }
  }, 60000)
})
