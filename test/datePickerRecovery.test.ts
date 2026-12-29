import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions } from 'playwright-core'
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

describe.skipIf(!enabled)('Chromium date picker recovery, undo, and scheduling', () => {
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

  it('closes the phone sheet on a downward swipe of the header, but not on a short swipe', async () => {
    const page = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const trigger = page.getByRole('button', { name: /^Due date,/ })
    await trigger.click()
    const picker = page.getByRole('dialog', { name: 'Choose due date' })
    await picker.waitFor()
    await page.waitForTimeout(300)
    const header = picker.locator('.date-picker-sheet-head strong')
    let box = (await header.boundingBox())!
    await page.mouse.move(box.x + 10, box.y + 5)
    await page.mouse.down()
    await page.mouse.move(box.x + 10, box.y + 25, { steps: 3 })
    await page.mouse.up()
    expect(await picker.isVisible()).toBe(true)

    const handle = picker.locator('.date-picker-handle')
    box = (await handle.boundingBox())!
    const cdp = await page.context().newCDPSession(page)
    const x = box.x + box.width / 2
    const y = box.y + 1
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    for (const dy of [20, 45, 70, 100]) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + dy }] })
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await picker.waitFor({ state: 'hidden' })
    expect(await page.locator('.sheet').count()).toBe(1)
    await expect.poll(() => trigger.evaluate((el) => el === document.activeElement)).toBe(true)
    expect((await getCard()).dueAt).toBe(LATE_DUE)
  }, 60000)

  it('retains a failed typed attempt and saves it with Retry', async () => {
    const page = await open()
    let fail = true
    let writes = 0
    await page.route('**/api/cards/' + cardId, async (route) => {
      if (route.request().method() === 'PATCH') {
        writes++
        if (fail) {
          await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'error', message: 'Failed' }) })
          return
        }
      }
      await route.continue()
    })
    await page.getByRole('button', { name: /^Due date,/ }).click()
    const picker = page.getByRole('dialog', { name: 'Choose due date' })
    await picker.getByRole('button', { name: 'Type a date' }).click()
    await picker.getByLabel('Type a date').fill('Dec 29, 2026')
    await picker.getByRole('button', { name: 'Save date' }).click()
    await picker.getByText("Couldn't save the date.").waitFor()
    expect(await picker.getByLabel('Type a date').inputValue()).toBe('Dec 29, 2026')
    expect(await picker.locator('.date-picker-attempt').innerText()).toContain('Dec 29')
    expect((await getCard()).dueAt).toBe(LATE_DUE)
    expect(await page.getByRole('button', { name: /^Due date,/ }).getAttribute('aria-label')).toContain('December 31, 2026')

    fail = false
    await picker.getByRole('button', { name: 'Retry' }).click()
    await picker.waitFor({ state: 'hidden' })
    await expect.poll(async () => (await getCard()).dueAt).toBe('2026-12-30T01:00:34.000Z')
    expect(writes).toBe(2)
  }, 60000)

  it('marks an offline attempt Not synced and keeps a persistent Retry toast after the card closes', async () => {
    const page = await open()
    let release: (() => void) | null = null
    const held = new Promise<void>((resolve) => { release = resolve })
    let offline = true
    await page.route('**/api/cards/' + cardId, async (route) => {
      if (route.request().method() === 'PATCH' && offline) {
        await held
        await route.abort('internetdisconnected')
        return
      }
      await route.continue()
    })
    await page.getByRole('button', { name: /^Due date,/ }).click()
    await page.locator('.date-picker [data-day="2026-12-29"]').click()
    await page.locator('.date-picker').waitFor({ state: 'hidden' })
    await page.keyboard.press('Escape')
    await page.locator('.sheet').waitFor({ state: 'hidden' })
    release!()
    const toast = page.locator('.toast')
    await toast.getByRole('button', { name: 'Retry' }).waitFor()
    expect(await toast.innerText()).toContain('Not synced')
    offline = false
    await toast.getByRole('button', { name: 'Retry' }).click()
    await expect.poll(async () => (await getCard()).dueAt).toBe('2026-12-30T01:00:34.000Z')
  }, 60000)

  it('does not offer Retry when the server refuses edit permission', async () => {
    const page = await open()
    await page.route('**/api/cards/' + cardId, async (route) => {
      if (route.request().method() === 'PATCH') {
        await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'forbidden', message: 'Forbidden' }) })
        return
      }
      await route.continue()
    })
    await page.getByRole('button', { name: /^Due date,/ }).click()
    await page.locator('.date-picker [data-day="2026-12-29"]').click()
    const picker = page.locator('.date-picker')
    await picker.getByText("You can't change dates on this card.").waitFor()
    expect(await picker.getByRole('button', { name: 'Retry' }).count()).toBe(0)
    expect((await getCard()).dueAt).toBe(LATE_DUE)
  }, 60000)

  it('undoes with Ctrl+Z and Cmd+Z, restoring due completion, without taking undo from text inputs', async () => {
    await patch(cardId, { dueComplete: true })
    const page = await open()
    await page.getByRole('button', { name: /^Due date,/ }).click()
    await page.getByRole('button', { name: 'Clear due date' }).click()
    await expect.poll(async () => (await getCard()).dueAt).toBe(null)
    await page.locator('.toast').getByText('Due date cleared').waitFor()

    const textInput = page.locator('.sheet .card-work-input')
    await textInput.click()
    await page.keyboard.press('Control+Z')
    await page.keyboard.press('Meta+Z')
    await page.waitForTimeout(250)
    expect((await getCard()).dueAt).toBe(null)

    await page.getByRole('button', { name: /^Due date,/ }).focus()
    await page.keyboard.press('Control+Z')
    await expect.poll(async () => (await getCard()).dueAt).toBe(LATE_DUE)
    expect((await getCard()).dueComplete).toBe(true)

    await page.getByRole('button', { name: /^Due date,/ }).click()
    await page.locator('.date-picker [data-day="2026-12-29"]').click()
    await page.locator('.toast').getByText(/Due date set to/).waitFor()
    await page.keyboard.press('Meta+Z')
    await expect.poll(async () => (await getCard()).dueAt).toBe(LATE_DUE)
  }, 60000)

  it('reports moved dependent cards and restores all of them with one Undo', async () => {
    await patch(cardId, { dueAt: DUE })
    const depStart = '2026-12-30T17:00:00.000Z'
    const depDue = '2026-12-31T01:00:00.000Z'
    const dependent = await createCard('Dependent card', depStart, depDue)
    const dep = await api(t.app, cookieHeader, '/api/boards/' + boardId + '/dependencies', json({ predecessorCardId: cardId, successorCardId: dependent }))
    expect(dep.status).toBe(201)
    const beforeDependent = await getCard(dependent)

    await patch(cardId, { dueAt: DUE })
    const page = await open()
    await page.getByRole('button', { name: /^Due date,/ }).click()
    const picker = page.locator('.date-picker')
    await picker.getByRole('button', { name: 'Type a date' }).click()
    await picker.getByLabel('Type a date').fill('2027-01-08')
    await picker.getByRole('button', { name: 'Save date' }).click()
    const toast = page.locator('.toast')
    await toast.getByText('Due date updated. 1 other card moved.').waitFor()
    const moved = await getCard(dependent)
    expect(moved.startAt).not.toBe(beforeDependent.startAt)

    await toast.getByRole('button', { name: 'Undo' }).click()
    await expect.poll(async () => (await getCard()).dueAt).toBe(DUE)
    await expect.poll(async () => (await getCard(dependent)).dueAt).toBe(beforeDependent.dueAt)
    expect((await getCard(dependent)).startAt).toBe(beforeDependent.startAt)
    expect((await getCard()).startAt).toBe(START)
  }, 60000)

  it('refuses to undo over a newer change', async () => {
    const page = await open()
    await page.getByRole('button', { name: /^Due date,/ }).click()
    await page.locator('.date-picker [data-day="2026-12-29"]').click()
    await page.locator('.toast').getByRole('button', { name: 'Undo' }).waitFor()
    await patch(cardId, { dueAt: DUE })
    await page.locator('.toast').getByRole('button', { name: 'Undo' }).click()
    await page.locator('.toast').getByText("Couldn't undo because these dates changed again.").waitFor()
    expect((await getCard()).dueAt).toBe(DUE)
  }, 60000)

  it('shares the undo history with Timeline and honors its auto-schedule setting', async () => {
    const page = await open({}, false)
    await page.getByRole('button', { name: /Timeline/i }).first().click()
    const trigger = page.getByRole('button', { name: /^Demo card, Due date,/ })
    await trigger.waitFor()
    const request = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/api/cards/' + cardId))
    await trigger.click()
    await page.locator('.date-picker [data-day="2026-12-29"]').click()
    expect((await request).postDataJSON()).toMatchObject({ dueAt: '2026-12-30T01:00:34.000Z', autoSchedule: true })
    await page.locator('.toast').getByRole('button', { name: 'Undo' }).click()
    await expect.poll(async () => (await getCard()).dueAt).toBe(LATE_DUE)
    await page.waitForTimeout(200)
    await page.keyboard.press('Control+Z')
    await page.waitForTimeout(250)
    expect((await getCard()).dueAt).toBe(LATE_DUE)
  }, 60000)

  it('saves through Gantt, preserves time, and shows explicit conflict choices', async () => {
    const page = await open({}, false)
    await page.getByRole('button', { name: /^Gantt/i }).first().click()
    const trigger = page.getByRole('button', { name: /^Demo card, Start date,/ })
    await trigger.waitFor()

    const request = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith('/api/cards/' + cardId))
    await trigger.click()
    await page.locator('.date-picker [data-day="2026-12-22"]').click()
    expect((await request).postDataJSON()).toEqual({ startAt: '2026-12-22T17:00:12.000Z' })
    await page.locator('.toast').getByText(/Start date set to/).waitFor()

    await page.getByRole('button', { name: /^Demo card, Due date,/ }).click()
    await page.locator('.date-picker [data-day="2026-12-20"]').click()
    await page.getByText("Due date can't be before the start date.").waitFor()
    await page.getByRole('button', { name: /^Set start to / }).click()
    await expect.poll(async () => (await getCard()).startAt).toBe('2026-12-20T17:00:12.000Z')
    expect((await getCard()).dueAt).toBe('2026-12-21T01:00:34.000Z')
  }, 60000)

  it('keeps Calendar creation dates as a draft until the card is created', async () => {
    const page = await open({}, false)
    await page.getByRole('button', { name: /^Calendar/i }).first().click()
    await page.getByRole('button', { name: '+ Add card' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add scheduled card' })
    await dialog.waitFor()
    await dialog.getByPlaceholder('Card title').fill('Draft card')
    const writes: string[] = []
    page.on('request', (r) => {
      if (r.method() === 'POST' || r.method() === 'PATCH') writes.push(r.url())
    })
    await dialog.getByRole('button', { name: /^Start date,/ }).click()
    const picker = page.getByRole('dialog', { name: 'Choose start date' })
    await picker.getByRole('button', { name: 'Type a date' }).click()
    await picker.getByLabel('Type a date').fill('2026-12-10')
    await picker.getByLabel('Type a date').press('Enter')
    await picker.waitFor({ state: 'hidden' })
    expect(await dialog.isVisible()).toBe(true)
    expect(writes).toEqual([])
    expect(await page.locator('.toast').count()).toBe(0)

    await dialog.getByRole('button', { name: /^Due date,/ }).click()
    await page.getByRole('dialog', { name: 'Choose due date' }).getByRole('button', { name: 'Type a date' }).click()
    await page.getByRole('dialog', { name: 'Choose due date' }).getByLabel('Type a date').fill('2026-12-12')
    await page.getByRole('dialog', { name: 'Choose due date' }).getByRole('button', { name: 'Save date' }).click()
    await page.locator('.date-picker').waitFor({ state: 'hidden' })
    await dialog.getByRole('button', { name: 'Add to calendar' }).click()
    await dialog.waitFor({ state: 'hidden' })
    const snap = (await api(t.app, cookieHeader, '/api/boards/' + boardId)).data
    const created = snap.cards.find((c: { title: string }) => c.title === 'Draft card')
    expect(created.startAt).toBe('2026-12-10T17:00:00.000Z')
    expect(created.dueAt).toBe('2026-12-13T01:00:00.000Z')
  }, 60000)

  it('supports keyboard navigation, consumes outside clicks, and stays inside a short viewport', async () => {
    const page = await open({ viewport: { width: 1280, height: 640 } })
    const trigger = page.getByRole('button', { name: /^Due date,/ })
    await trigger.focus()
    await page.keyboard.press('Alt+ArrowDown')
    const picker = page.getByRole('dialog', { name: 'Choose due date' })
    await picker.waitFor()
    expect(await picker.evaluate((el) => getComputedStyle(el).animationName)).toBe('none')
    expect(await picker.getAttribute('id')).toBe(await trigger.getAttribute('aria-controls'))
    const box = (await picker.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(12)
    expect(box.y).toBeGreaterThanOrEqual(12)
    expect(box.x + box.width).toBeLessThanOrEqual(1280 - 12)
    expect(box.y + box.height).toBeLessThanOrEqual(640 - 12)

    await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.day)).toBe('2026-12-31')
    await page.keyboard.press('PageDown')
    await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.day)).toBe('2027-01-31')
    await page.keyboard.press('Home')
    await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.day)).toBe('2027-01-31')
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.day)).toBe('2027-02-01')

    await page.mouse.click(10, 300)
    await picker.waitFor({ state: 'hidden' })
    expect(await page.locator('.sheet').count()).toBe(1)
  }, 60000)

  it('shows archived card dates as read-only text', async () => {
    const archived = await api(t.app, cookieHeader, '/api/cards/' + cardId + '/archive', json({}))
    expect([200, 201]).toContain(archived.status)
    const page = await open()
    await page.locator('.sheet').waitFor()
    expect(await page.locator('.sheet .date-picker-trigger').count()).toBe(0)
    expect(await page.locator('.sheet .date-picker-readonly').count()).toBe(2)
  }, 60000)
})
