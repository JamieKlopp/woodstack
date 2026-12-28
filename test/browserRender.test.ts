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

  it.skipIf(!chrome || !hasClientBuild)(
    'renders Control Tower, Kanban Board, Card Detail (active & idle), and Live Gantt with zero React/console errors',
    async () => {
      const { context, page, pageErrors, consoleErrors } = await newSignedInPage()
      try {
        // 1. Control Tower Home Screen (/)
        await page.goto(baseUrl + '/', { waitUntil: 'networkidle' })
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
})
