import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { chromium } from 'playwright-core'
import { describe, expect, it } from 'vitest'
import type { AgentProposal } from '../src/shared/types'
import { setWebhookTransportForTests } from '../src/server/services/webhooks'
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

describe('Simple Home with redacted webhook proposals', () => {
  it.skipIf(skip)('shows, reviews, approves, and rejects proposals without displaying webhook secrets', async () => {
    const t = makeApp({}, { publicDir })
    let server: ReturnType<typeof serve> | null = null
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null
    try {
      setWebhookTransportForTests({
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async () => new Response(null, { status: 204 }),
      })
      const cookie = await asUser(t.app, t.password, 'Home Admin', 'home.admin')
      const adminId = (await api(t.app, cookie, '/api/session')).data.me.id
      const board = await api(t.app, cookie, '/api/boards', json({ title: 'Redaction Board', visibility: 'workspace' }))
      expect(board.status).toBe(201)
      const agent = await api(t.app, cookie, '/api/admin/agents', json({
        name: 'Integration Agent',
        username: 'integration-agent',
        role: 'admin',
        agentMeta: { ownerMemberId: adminId, approvalPolicy: { mode: 'all_writes' } },
        mintToken: true,
        tokenScopes: ['read', 'write'],
      }))
      expect(agent.status, agent.text).toBe(201)
      const secret = 'test-only-home-webhook-secret-0123456789'
      const hooks = '/api/boards/' + board.data.id + '/webhooks'
      for (const name of ['Approved integration', 'Rejected integration']) {
        const res = await t.app.request('http://localhost' + hooks, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + agent.data.token },
          body: JSON.stringify({
            name,
            url: 'https://hooks.example.com/receive',
            preset: 'generic',
            events: ['card.created'],
            signatureFormat: 'stripe',
            secret,
          }),
        })
        expect(res.status, await res.text()).toBe(202)
      }

      const listing = await api(t.app, cookie, '/api/proposals?status=pending&limit=50')
      expect(listing.text).not.toContain(secret)
      const proposals: AgentProposal[] = listing.data.proposals
      expect(proposals.map((p) => p.operation)).toEqual(['create_webhook', 'create_webhook'])
      const approved = proposals.find((p) => JSON.stringify(p).includes('Approved integration'))!
      const rejected = proposals.find((p) => JSON.stringify(p).includes('Rejected integration'))!
      expect(approved).toBeTruthy()
      expect(rejected).toBeTruthy()
      expect(approved.payload.customSecret).toBe(true)

      const address = await new Promise<number>((resolve) => {
        server = serve({ fetch: t.app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => resolve(info.port))
      })
      const base = 'http://127.0.0.1:' + String(address)
      browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      const [name, ...rest] = cookie.split('=')
      await context.addCookies([{ name, value: rest.join('='), url: base }])
      const page = await context.newPage()
      const errors: string[] = []
      page.on('pageerror', (err) => errors.push(err.message))
      await page.goto(base + '/', { waitUntil: 'networkidle' })

      const strip = page.getByRole('region', { name: 'Needs your approval' })
      await strip.waitFor()
      expect(await page.content()).not.toContain(secret)
      await strip.getByRole('button', { name: 'Needs your approval, 2 items', exact: true }).click()
      expect(await strip.locator('.home-approval').count()).toBe(2)
      for (const id of [approved.id, rejected.id]) {
        const actions = page.locator('[data-proposal-id="' + id + '"] .home-approval-actions')
        expect(await actions.getByRole('button').allTextContents()).toEqual(['Review'])
        expect(await page.locator('[data-proposal-id="' + id + '"] .home-approval-sentence').innerText()).toContain('wants to create a webhook')
      }
      await page.locator('[data-proposal-id="' + approved.id + '"]').getByRole('button', { name: 'Review' }).click()
      const initialReview = page.getByRole('dialog', { name: 'Review proposed change' })
      await initialReview.waitFor()
      expect(await initialReview.innerText()).toContain('https://hooks.example.com/receive')
      expect(await page.content()).not.toContain(secret)
      await initialReview.locator('.home-detail-close').click()
      await initialReview.waitFor({ state: 'hidden' })
      expect(await page.content()).not.toContain(secret)

      const dialog = page.getByRole('dialog', { name: 'Review proposed change' })
      const approveRow = page.locator('[data-proposal-id="' + approved.id + '"]')
      const opener = approveRow.locator('.home-approval-text')
      await opener.click()
      await dialog.waitFor()
      expect(await dialog.innerText()).toContain('Approved integration')
      expect(await dialog.innerText()).toContain('https://hooks.example.com/receive')
      expect(await page.content()).not.toContain(secret)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      expect(await opener.evaluate((el) => el === document.activeElement)).toBe(true)

      await opener.click()
      await dialog.getByRole('button', { name: 'Approve', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      await approveRow.waitFor({ state: 'hidden' })

      const rejectRow = page.locator('[data-proposal-id="' + rejected.id + '"]')
      await rejectRow.locator('.home-approval-text').click()
      await dialog.waitFor()
      expect(await dialog.innerText()).toContain('Rejected integration')
      expect(await page.content()).not.toContain(secret)
      await dialog.getByRole('button', { name: 'Reject', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      await strip.waitFor({ state: 'hidden' })

      const all = await api(t.app, cookie, '/api/proposals?status=all')
      expect(all.text).not.toContain(secret)
      const result: AgentProposal[] = all.data.proposals
      expect(result.find((p) => p.id === approved.id)?.status).toBe('approved')
      expect(result.find((p) => p.id === rejected.id)?.status).toBe('rejected')
      const saved = await api(t.app, cookie, hooks)
      expect(saved.text).toContain('Approved integration')
      expect(saved.text).not.toContain('Rejected integration')
      expect(errors).toEqual([])
    } finally {
      await browser?.close()
      if (server) {
        const closing = server as ReturnType<typeof serve>
        await new Promise<void>((resolve) => closing.close(() => resolve()))
      }
      setWebhookTransportForTests(null)
      t.cleanup()
    }
  }, 60000)
})
