import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { chromium, type Browser } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AgentProposal } from '../src/shared/types'
import { resolveHomeView } from '../src/client/homeView'
import { proposalSentence } from '../src/client/homeProposalText'
import { api, asUser, json, makeApp, type TestApp } from './helpers'

describe('Home view resolution', () => {
  it('defaults to boards and lets an explicit URL override the saved preference', () => {
    expect(resolveHomeView('')).toBe('boards')
    expect(resolveHomeView('?view=unknown')).toBe('boards')
    expect(resolveHomeView('?view=control-tower')).toBe('control-tower')
    expect(resolveHomeView('', 'control-tower')).toBe('control-tower')
    expect(resolveHomeView('?view=boards', 'control-tower')).toBe('boards')
  })

  it('turns proposal dates and internal identifiers into plain text', () => {
    const p = {
      actionType: 'agent_write',
      operation: 'agent_change',
      agentName: 'Atlas Agent',
      summary: 'Update cd_abc123 for 2026-12-30T12:00:00.000Z',
      payload: {},
      before: null,
      after: null,
    } as AgentProposal
    const text = proposalSentence(p)
    expect(text).toContain('Dec 30')
    expect(text).not.toContain('cd_abc123')
    expect(text).not.toContain('2026-12-30')
  })
})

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

describe('Simple Home in Chromium', () => {
  let t: TestApp
  let server: ReturnType<typeof serve> | null = null
  let browser: Browser
  let base = ''
  let cookie = ''
  let agentToken = ''
  const cards: string[] = []

  beforeAll(async () => {
    if (skip) return
    t = makeApp({}, { publicDir })
    cookie = await asUser(t.app, t.password, 'Home Tester', 'home.tester')
    const board = await api(t.app, cookie, '/api/boards', json({ title: 'Simple Home Board', visibility: 'workspace' }))
    expect(board.status).toBe(201)
    const snap = await api(t.app, cookie, '/api/boards/' + board.data.id)
    for (let i = 1; i <= 5; i++) {
      const created = await api(t.app, cookie, '/api/lists/' + snap.data.lists[0].id + '/cards', json({ title: 'Home card ' + String(i) }))
      cards.push(created.data.cards.find((c: { title: string }) => c.title === 'Home card ' + String(i)).id)
    }
    await api(t.app, cookie, '/api/boards', json({ title: 'Simple Template', visibility: 'workspace', isTemplate: true }))
    const agent = await api(t.app, cookie, '/api/admin/agents', json({ name: 'Atlas Agent', username: 'atlas-agent', role: 'member' }))
    expect(agent.status).toBe(201)
    const token = await api(t.app, cookie, '/api/admin/agents/' + agent.data.agent.member.id + '/tokens', json({ name: 'simple-home-test', scopes: ['read', 'write'] }))
    agentToken = token.data.token

    const port = await new Promise<number>((resolve) => {
      server = serve({ fetch: t.app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => resolve(info.port))
    })
    base = 'http://127.0.0.1:' + String(port)
    browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  }, 60000)

  afterAll(async () => {
    await browser?.close()
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
    t?.cleanup()
  })

  async function propose(index: number, remove = false) {
    const res = await t.app.request('http://localhost/api/cards/' + cards[index], remove
      ? { method: 'DELETE', headers: { authorization: 'Bearer ' + agentToken } }
      : {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + agentToken },
          body: JSON.stringify({ dueAt: new Date(Date.now() + (index + 2) * 86400000).toISOString() }),
        })
    expect(res.status).toBe(202)
  }

  async function pending(): Promise<AgentProposal[]> {
    const res = await api(t.app, cookie, '/api/proposals?status=pending&limit=50')
    return res.data.proposals
  }

  async function open(width = 1440) {
    const context = await browser.newContext({ viewport: { width, height: 900 } })
    const [name, ...rest] = cookie.split('=')
    await context.addCookies([{ name, value: rest.join('='), url: base }])
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message))
    return { context, page, errors }
  }

  it.skipIf(skip)('shows boards by default and fits a phone without mounting Control Tower or using its hotkeys', async () => {
    const { context, page, errors } = await open(390)
    try {
      await context.addInitScript(() => {
        const listeners = new Map<string, Set<unknown>>()
        ;(window as any).__homeListeners = listeners
        const add = EventTarget.prototype.addEventListener
        const remove = EventTarget.prototype.removeEventListener
        EventTarget.prototype.addEventListener = function (type: string, listener: any, options?: any) {
          if (this === window) {
            if (!listeners.has(type)) listeners.set(type, new Set())
            listeners.get(type)!.add(listener)
          }
          return add.call(this, type, listener, options)
        }
        EventTarget.prototype.removeEventListener = function (type: string, listener: any, options?: any) {
          if (this === window) listeners.get(type)?.delete(listener)
          return remove.call(this, type, listener, options)
        }
      })
      const requests: string[] = []
      page.on('request', (req) => requests.push(new URL(req.url()).pathname))
      await page.goto(base + '/', { waitUntil: 'networkidle' })
      await page.locator('.simple-home .board-tile').first().waitFor()
      expect(await page.locator('.ct-root').count()).toBe(0)
      expect(await page.locator('.app > header.topbar').count()).toBe(1)
      expect(await page.locator('.home-approvals').count()).toBe(0)
      expect(await page.locator('.pipeline .pipe-col').count()).toBeGreaterThanOrEqual(8)

      const keyListeners = () => page.evaluate(() => (window as any).__homeListeners.get('keydown')?.size ?? 0)
      const simpleListeners = await keyListeners()
      for (const key of ['t', 'j', 'k', 'a', 'h', '3']) await page.keyboard.press(key)
      expect(await page.locator('.ct-root, .ct-comms-input').count()).toBe(0)
      expect(requests.filter((p) => p.includes('/control-tower') || p.includes('/comms'))).toEqual([])

      const layout = await page.evaluate(() => {
        const home = document.querySelector('.simple-home')!
        const selectors = ['.simple-home', '.home-head p', '.home-head-actions > *', '.board-tile', '.pipe-col']
        return {
          width: innerWidth,
          scroll: document.documentElement.scrollWidth,
          homeScroll: home.scrollWidth,
          homeWidth: home.clientWidth,
          outside: selectors.flatMap((s) => [...document.querySelectorAll(s)].filter((el) => {
            const r = el.getBoundingClientRect()
            return r.left < -0.5 || r.right > innerWidth + 0.5
          }).map(() => s)),
        }
      })
      expect(layout.scroll).toBe(layout.width)
      expect(layout.homeScroll).toBeLessThanOrEqual(layout.homeWidth)
      expect(layout.outside).toEqual([])

      await page.goto(base + '/?view=control-tower', { waitUntil: 'networkidle' })
      await page.locator('.ct-root').waitFor()
      const controlListeners = await keyListeners()
      expect(controlListeners).toBeGreaterThan(0)
      await page.locator('.ct-topbar .top-nav').getByRole('link', { name: 'Boards', exact: true }).click()
      await page.locator('.simple-home').waitFor()
      expect(await page.locator('.ct-root').count()).toBe(0)
      expect(await keyListeners()).toBe(simpleListeners)
      expect(controlListeners).toBeGreaterThan(simpleListeners)

      const count = requests.length
      await page.reload({ waitUntil: 'networkidle' })
      expect(requests.slice(count).filter((p) => p.includes('/api/control-tower'))).toEqual([])
      expect(errors).toEqual([])
    } finally {
      await context.close()
    }
  }, 60000)

  it.skipIf(skip)('opens Control Tower from Home and honors the Profile preference', async () => {
    const { context, page, errors } = await open()
    try {
      await page.goto(base + '/', { waitUntil: 'networkidle' })
      await page.locator('.simple-home').getByRole('link', { name: 'Control Tower', exact: true }).click()
      await page.locator('.ct-root').waitFor()
      expect(new URL(page.url()).search).toBe('?view=control-tower')
      await page.goBack()
      await page.locator('.simple-home').waitFor()

      await page.goto(base + '/profile', { waitUntil: 'networkidle' })
      const select = page.getByRole('combobox', { name: 'Home screen' })
      expect(await select.inputValue()).toBe('boards')
      await select.selectOption('control-tower')
      expect(await page.evaluate(() => localStorage.getItem('woodstack-home-view'))).toBe('control-tower')

      await page.goto(base + '/', { waitUntil: 'networkidle' })
      await page.locator('.ct-root').waitFor()
      await page.goto(base + '/?view=boards', { waitUntil: 'networkidle' })
      await page.locator('.simple-home').waitFor()
      expect(await page.locator('.app > header.topbar').count()).toBe(1)

      await page.goto(base + '/', { waitUntil: 'networkidle' })
      await page.locator('.ct-topbar .top-nav').getByRole('link', { name: 'Boards', exact: true }).click()
      await page.locator('.simple-home').waitFor()

      await page.goto(base + '/profile', { waitUntil: 'networkidle' })
      await page.getByRole('combobox', { name: 'Home screen' }).selectOption('boards')
      await page.goto(base + '/', { waitUntil: 'networkidle' })
      await page.locator('.simple-home').waitFor()
      expect(errors).toEqual([])
    } finally {
      await context.close()
    }
  }, 60000)

  it.skipIf(skip)('shows pending approvals, keeps failed decisions, and approves and rejects through the API', async () => {
    const { context, page, errors } = await open()
    try {
      await propose(0)
      await propose(1)
      await propose(2)
      await propose(3)
      await propose(4, true)

      await page.goto(base + '/', { waitUntil: 'networkidle' })
      const strip = page.getByRole('region', { name: 'Needs your approval' })
      await strip.waitFor()
      expect(await strip.locator('.home-approval').count()).toBe(3)
      expect(await strip.locator('.home-approval-count').innerText()).toBe('5')
      expect(await strip.innerText()).not.toMatch(/\d{4}-\d{2}-\d{2}T/)

      await strip.getByRole('button', { name: 'See all 5' }).click()
      expect(await strip.locator('.home-approval').count()).toBe(5)

      const deletion = strip.locator('.home-approval').filter({ hasText: 'Home card 5' })
      expect(await deletion.getByRole('button', { name: 'Approve', exact: true }).count()).toBe(0)
      await deletion.getByRole('button', { name: 'Review' }).click()
      const dialog = page.getByRole('dialog', { name: 'Review proposed change' })
      await dialog.waitFor()
      expect(await dialog.innerText()).toContain('Home card 5')
      await dialog.getByRole('button', { name: 'Reject', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      await deletion.waitFor({ state: 'hidden' })

      const first = strip.locator('.home-approval').filter({ hasText: 'Home card 1' })
      await page.route('**/api/proposals/*/approve', (route) => route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'failed', message: 'Test failure' }),
      }))
      await first.getByRole('button', { name: 'Approve', exact: true }).click()
      await first.getByRole('alert').waitFor()
      expect(await first.getByRole('alert').innerText()).toBe("Couldn't save that decision. Try again.")
      expect((await pending()).length).toBe(4)
      await page.unroute('**/api/proposals/*/approve')

      await first.getByRole('button', { name: 'Approve', exact: true }).click()
      await first.waitFor({ state: 'hidden' })
      await page.getByText("Approved. Atlas Agent's change is applied.").waitFor()
      const approved = await api(t.app, cookie, '/api/proposals?status=approved&limit=50')
      expect(approved.data.proposals.some((p: AgentProposal) => p.cardId === cards[0])).toBe(true)

      await page.getByRole('button', { name: 'Undo', exact: true }).click()
      await page.getByText('Change undone.').waitFor()

      for (const index of [1, 2, 3]) {
        const row = strip.locator('.home-approval').filter({ hasText: 'Home card ' + String(index + 1) })
        await row.getByRole('button', { name: 'Reject', exact: true }).click()
        await row.waitFor({ state: 'hidden' })
        if (index !== 3) {
          expect(await strip.locator('.home-approval-count').innerText()).toBe(String(3 - index))
        }
      }
      await strip.waitFor({ state: 'hidden' })
      expect(await pending()).toEqual([])

      await propose(1)
      await page.route('**/api/proposals?status=pending**', (route) => route.fulfill({
        status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'failed' }),
      }))
      await page.reload({ waitUntil: 'networkidle' })
      await page.locator('.simple-home .board-tile').first().waitFor()
      expect(await page.locator('.home-approvals').count()).toBe(0)
      await page.unroute('**/api/proposals?status=pending**')

      // A person who cannot edit the board must not see the decision strip.
      await page.route('**/api/boards?archived=include', async (route) => {
        const response = await route.fetch()
        const data = await response.json()
        data.boards = data.boards.map((b: Record<string, unknown>) => ({ ...b, canEdit: false, canAdmin: false }))
        await route.fulfill({ response, json: data })
      })
      await page.reload({ waitUntil: 'networkidle' })
      await page.locator('.simple-home .board-tile').first().waitFor()
      expect((await pending()).length).toBe(1)
      expect(await page.locator('.home-approvals').count()).toBe(0)
      expect(errors).toEqual([])
    } finally {
      await context.close()
    }
  }, 60000)
})
