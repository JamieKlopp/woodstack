import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { chromium } from 'playwright-core'
import { describe, expect, it } from 'vitest'
import type { AgentProposal, Member, ProposalActionType, ProposalOperation } from '../src/shared/types'
import { canApproveProposalInline, proposalAction, proposalMetadata, proposalSentence } from '../src/client/homeProposalText'
import { homeProposalReview } from '../src/client/homeProposalReview'
import { api, asUser, json, makeApp } from './helpers'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8')
function files(dir: string): string[] {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const child = path.join(dir, entry.name)
    return entry.isDirectory() ? files(child) : child.endsWith('.ts') ? [child] : []
  })
}
function matches(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map((match) => match[1])
}
function section(text: string, start: string, end: string): string {
  const a = text.indexOf(start)
  const b = text.indexOf(end, a + start.length)
  if (a < 0 || b < 0) throw new Error('Could not find server operation section: ' + start)
  return text.slice(a, b)
}

/** Read the operations the server declares, creates, and applies, so new server operations fail this test until classified. */
function serverOperations() {
  const operations = new Set<string>()
  const changes = new Set<string>()
  const shared = section(read('src/shared/types.ts'), 'export type ProposalOperation =', 'export interface AgentProposal')
  for (const value of matches(shared, /'([a-z0-9_]+)'/g)) operations.add(value)

  const approvals = read('src/server/services/approvals.ts')
  const apply = section(approvals, 'export async function approveProposal', 'export function rejectProposal')
  for (const value of matches(apply, /\bcase\s+'([a-z0-9_]+)'/g)) operations.add(value)

  const deferred = section(read('src/server/services/deferredWrites.ts'), 'export async function applyDeferredWrite', 'export function undoDeferredWrite')
  for (const value of matches(deferred, /\boperation\s*===\s*'([a-z0-9_]+)'/g)) operations.add(value)
  for (const value of matches(deferred, /\bcase\s+'([a-z0-9_]+)'/g)) changes.add(value)

  for (const file of files('src/server')) {
    const text = read(file)
    const calls = /\b(?:createProposal|maybeGateAgentWrite|maybeGateWorkspaceWrite)\(\s*ctx\s*,/g
    for (const call of text.matchAll(calls)) {
      const begin = call.index ?? 0
      let depth = 0
      let end = begin
      for (let i = text.indexOf('(', begin); i >= 0 && i < text.length; i++) {
        if (text[i] === '(') depth++
        if (text[i] === ')') depth--
        if (depth === 0) { end = i + 1; break }
      }
      const body = text.slice(begin, end)
      const operation = body.match(/\boperation:\s*'([a-z0-9_]+)'/)?.[1]
      if (operation) operations.add(operation)
      if (operation === 'agent_change') {
        for (const kind of matches(body, /\bkind:\s*'([a-z0-9_]+)'/g)) changes.add(kind)
      }
    }
  }
  for (const value of matches(approvals, /operation:\s*'bulk_move_cards'\s*\|\s*'([a-z0-9_]+)'/g)) {
    operations.add('bulk_move_cards')
    operations.add(value)
  }
  return { operations: [...operations].sort(), changes: [...changes].sort() }
}

const server = serverOperations()

// Wording and home-row approval expected for each server operation.
const expected: Record<string, [RegExp, boolean]> = {
  update_card: [/^update /, true],
  move_card: [/^move /, true],
  archive_card: [/^archive /, true],
  delete_card: [/^delete /, false],
  archive_list_cards: [/^archive .*cards.* in the list/, false],
  archive_list: [/^archive the list/, false],
  delete_list: [/^delete the list/, false],
  archive_board: [/^archive the board/, false],
  delete_board: [/^delete the board/, false],
  apply_ai_plan: [/^apply an AI plan/, false],
  create_webhook: [/^create a webhook/, false],
  update_webhook: [/^update the webhook/, false],
  delete_webhook: [/^delete the webhook/, false],
  create_rule: [/^create an automation rule/, false],
  update_rule: [/^update the automation rule/, false],
  delete_rule: [/^delete the automation rule/, false],
  create_dependency: [/^add a dependency/, true],
  delete_dependency: [/^remove .*dependency/, true],
  replace_predecessors: [/^replace the predecessors/, true],
  apply_schedule: [/^apply schedule changes/, true],
  bulk_update: [/^update .*cards/, true],
  create_card: [/^create a card/, true],
  copy_card: [/^copy /, true],
  bulk_move_cards: [/^move .*cards/, true],
  bulk_copy_cards: [/^copy .*cards/, true],
}
const expectedChanges: Record<string, [RegExp, boolean]> = {
  add_card_member: [/^assign a member/, true],
  remove_card_member: [/^remove an assignee/, true],
  set_card_label: [/^add a label/, true],
  create_checklist: [/^add a checklist/, true],
  update_checklist: [/^update the checklist/, true],
  delete_checklist: [/^delete the checklist/, false],
  restore_checklist: [/^restore a checklist/, true],
  restore_check_item: [/^restore a checklist item/, true],
  add_checklist_item_new: [/^add a checklist item/, true],
  create_check_item: [/^add a checklist item/, true],
  update_check_item: [/^update the checklist item/, true],
  delete_check_item: [/^delete the checklist item/, false],
  create_list: [/^create a list/, true],
  update_list: [/^update the list/, true],
  move_list: [/^move the list/, true],
  create_label: [/^create a label/, true],
  update_label: [/^update the label/, true],
  delete_label: [/^delete a label/, false],
  create_custom_field: [/^create a custom field/, true],
  update_custom_field: [/^update the custom field/, true],
  delete_custom_field: [/^delete the custom field/, false],
  set_custom_value: [/^update a custom field/, true],
  create_saved_view: [/^create a saved view/, true],
  delete_saved_view: [/^delete a saved view/, false],
  create_baseline: [/^create a baseline/, true],
  delete_baseline: [/^delete a baseline/, false],
  create_board: [/^create a board/, false],
  create_timeline_task: [/^create a timeline task/, true],
  remove_board_member: [/^remove a member from the board/, false],
  save_card_template: [/^save .* as a template/, true],
  update_board: [/^update settings for the board/, false],
  copy_board: [/^copy the board/, false],
  add_board_member: [/^add a member to the board/, false],
  update_board_member: [/^change a member.*access/, false],
  restore_cards: [/^restore /, true],
  add_file: [/^attach a file/, true],
  add_link: [/^attach a link/, false],
  remove_attachment: [/^remove an attachment/, false],
  restore_attachment: [/^restore an attachment/, true],
  add_card_link: [/^add a link/, true],
  remove_card_link: [/^remove a link between cards/, true],
  create_card_from_template: [/^create a card.* from a template/, true],
  upsert_intake_form: [/^configure the intake form/, false],
  edit_comment: [/^edit a comment/, true],
  delete_comment: [/^delete a comment/, false],
}

function proposal(operation: string, overrides: Partial<AgentProposal> = {}): AgentProposal {
  return {
    id: 'pr_test',
    workspaceId: 'ws_test',
    boardId: 'bd_test',
    boardTitle: 'Launch board',
    cardId: null,
    cardTitle: null,
    agentMemberId: 'ag_test',
    agentName: 'Atlas Agent',
    agentUsername: 'atlas',
    actionType: 'bulk_update',
    operation: operation as ProposalOperation,
    status: 'pending',
    summary: 'Requested change',
    payload: {},
    before: null,
    after: null,
    decidedByMemberId: null,
    decidedByName: null,
    decidedAt: null,
    decisionNote: null,
    appliedAt: null,
    undoneByMemberId: null,
    undoneByName: null,
    undoneAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  }
}

const all = [
  ...server.operations.filter((operation) => operation !== 'agent_change').map((operation) => ({
    key: operation,
    make: () => proposal(operation),
    expected: expected[operation],
  })),
  ...server.changes.map((kind) => ({
    key: 'agent_change:' + kind,
    make: () => proposal('agent_change', { payload: { kind } }),
    expected: expectedChanges[kind],
  })),
]

describe('Home proposal operations', () => {
  it('enumerates every operation declared, created, or applied by the server', () => {
    expect(server.operations).toContain('agent_change')
    expect(server.operations.filter((operation) => operation !== 'agent_change')).toEqual(Object.keys(expected).sort())
    expect(server.changes).toEqual(Object.keys(expectedChanges).sort())
  })

  it.each(all)('describes $key and applies the approval allowlist', ({ make, expected: spec }) => {
    expect(spec).toBeDefined()
    const p = make()
    for (const actionType of ['schedule_shift', 'move_done_blocked', 'bulk_update', 'agent_write'] as ProposalActionType[]) {
      const gated = { ...p, actionType }
      const action = proposalAction(gated)
      expect(action, gated.operation + '/' + actionType).not.toBeNull()
      if (p.operation === 'update_card' && actionType === 'schedule_shift') expect(action).toMatch(/^update the schedule/)
      else if (p.operation === 'update_card' && actionType === 'move_done_blocked') expect(action).toMatch(/^update the progress/)
      else expect(action).toMatch(spec[0])
      expect(canApproveProposalInline(gated)).toBe(spec[1])
      expect(proposalMetadata(gated, 'now')).not.toContain('Unrecognized')
    }
  })

  it('uses card counts only for card operations and names the requested targets', () => {
    const webhook = proposal('create_webhook', { after: { name: 'Release notices', url: 'https://hooks.example.com/a', items: [1, 2] } })
    expect(proposalSentence(webhook)).toBe('Atlas Agent wants to create a webhook “Release notices”')
    expect(proposalSentence(proposal('delete_webhook', { actionType: 'delete_card', before: { name: 'Old webhook' } })))
      .toBe('Atlas Agent wants to delete the webhook “Old webhook”')
    expect(proposalSentence(proposal('bulk_update', { payload: { updates: [{}, {}, {}] } })))
      .toBe('Atlas Agent wants to update 3 cards')
    expect(proposalSentence(proposal('archive_board', { payload: { archived: false }, boardTitle: 'Launch board' })))
      .toBe('Atlas Agent wants to restore the board “Launch board”')
  })

  it('requires review for unknown operations and integration changes on cards', () => {
    for (const p of [
      proposal('future_operation'),
      proposal('__proto__'),
      proposal('agent_change', { payload: { kind: 'future_change' } }),
      proposal('agent_change', { payload: { kind: 'constructor' } }),
    ]) {
      expect(canApproveProposalInline(p)).toBe(false)
      expect(proposalSentence(p)).toBe('Atlas Agent wants to perform an unrecognized action')
    }
    expect(canApproveProposalInline(proposal('update_card', { payload: { patch: { miroUrl: 'https://miro.com/app/board/example' } } }))).toBe(false)
    expect(canApproveProposalInline(proposal('bulk_update', { payload: { updates: [{ patch: { miroUrl: 'https://miro.com/app/board/example' } }] } }))).toBe(false)
  })

  it('shows review details, replaces member IDs with names, and removes internal IDs and secrets', () => {
    const member = { id: 'mb_person', displayName: 'Morgan' } as Member
    const deletion = homeProposalReview(proposal('delete_card', {
      before: { cardTitle: 'Card', listId: 'ls_internal', listTitle: 'Requirements', items: [{ cardId: 'cd_internal', title: 'Nested' }] },
      after: { deleted: true },
    }))
    expect(JSON.stringify(deletion)).not.toMatch(/ls_internal|cd_internal/)
    expect(deletion.before?.listTitle).toBe('Requirements')

    const secret = 'synthetic-review-secret'
    const webhook = homeProposalReview(proposal('create_webhook', {
      payload: { customSecret: true, input: { url: 'https://hooks.example.com/receive', secret, events: ['card.created'] } },
      after: { name: 'Notices', nested: { token: secret }, authorization: secret },
    }), [member])
    const text = JSON.stringify(webhook)
    expect(text).toContain('https://hooks.example.com/receive')
    expect(text).not.toContain(secret)

    const rule = homeProposalReview(proposal('create_rule', {
      payload: { input: { name: 'Notify', action: { webhookUrl: 'https://hooks.example.com/rule' }, promptText: 'Send a notice' } },
      after: { name: 'Notify' },
    }))
    expect(JSON.stringify(rule)).toContain('https://hooks.example.com/rule')

    const access = homeProposalReview(proposal('agent_change', {
      payload: { kind: 'add_board_member', memberId: 'mb_person', role: 'editor' },
      after: { memberId: 'mb_person', role: 'editor' },
    }), [member])
    expect(access.after).toEqual({ member: 'Morgan', role: 'editor' })

    const board = homeProposalReview(proposal('agent_change', {
      payload: { kind: 'update_board', patch: { visibility: 'workspace', miroUrl: 'https://miro.com/app/board/example' } },
      before: { title: 'Launch board' },
      after: { title: 'Launch board' },
    }))
    expect(board.additional).toEqual({ visibility: 'workspace', miroUrl: 'https://miro.com/app/board/example' })

    const file = homeProposalReview(proposal('agent_change', {
      payload: { kind: 'add_file', bytesBase64: 'private-file-bytes' },
      after: { file: 'a.txt' },
    }))
    expect(JSON.stringify(file)).not.toContain('private-file-bytes')
  })
})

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

describe('Home proposal operations in Chromium', () => {
  it.skipIf(skip)('renders the correct actions and review details for every gated operation', async () => {
    const t = makeApp({}, { publicDir })
    let serverHttp: ReturnType<typeof serve> | null = null
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null
    try {
      const cookie = await asUser(t.app, t.password, 'Review Admin', 'review.admin')
      const board = await api(t.app, cookie, '/api/boards', json({ title: 'Review Board', visibility: 'workspace' }))
      const address = await new Promise<number>((resolve) => {
        serverHttp = serve({ fetch: t.app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => resolve(info.port))
      })
      const base = 'http://127.0.0.1:' + String(address)
      browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
      const [name, ...rest] = cookie.split('=')
      await context.addCookies([{ name, value: rest.join('='), url: base }])
      const page = await context.newPage()
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))

      const secret = 'synthetic-browser-review-secret'
      const fixtures = [
        ...all.map((item, i) => ({ ...item.make(), id: 'operation-' + String(i) })),
        proposal('future_operation', { id: 'unknown-operation' }),
        proposal('agent_change', { id: 'unknown-change', payload: { kind: 'future_change' } }),
      ].map((p) => ({ ...p, boardId: board.data.id as string }))
      const webhook = fixtures.find((p) => p.operation === 'create_webhook')!
      webhook.summary = 'Create outbound webhook "Notices" -> https://hooks.example.com/receive'
      webhook.after = { name: 'Notices', url: 'https://hooks.example.com/receive?token=' + secret, events: ['card.created'], secret }
      webhook.payload = { input: { url: 'https://hooks.example.com/receive', secret }, customSecret: true }
      const deletion = fixtures.find((p) => p.operation === 'delete_card')!
      deletion.actionType = 'delete_card'
      deletion.before = { cardTitle: 'Delete candidate', listId: 'ls_internal123', listTitle: 'Requirements' }
      deletion.after = { cardTitle: 'Delete candidate', deleted: true }

      const session = (await api(t.app, cookie, '/api/session')).data
      const namedAssignment = fixtures.find((p) => p.operation === 'agent_change' && p.payload.kind === 'add_card_member')!
      namedAssignment.cardTitle = 'Assignment card'
      namedAssignment.payload = { kind: 'add_card_member', memberId: session.me.id }
      const namedCreation = fixtures.find((p) => p.operation === 'create_card')!
      namedCreation.payload = { input: { title: 'New assigned card', memberIds: [session.me.id] } }

      await page.route('**/api/proposals?status=pending**', (route) => route.fulfill({ json: { proposals: fixtures, pendingCount: fixtures.length } }))
      await page.goto(base + '/?view=boards', { waitUntil: 'networkidle' })
      await page.locator('.home-approvals-toggle').click()
      await page.getByRole('button', { name: 'See all ' + String(fixtures.length) }).click()

      const rows = await page.locator('.home-approval').evaluateAll((elements) => elements.map((el) => ({
        id: (el as HTMLElement).dataset.proposalId,
        buttons: [...el.querySelectorAll('.home-approval-actions button')].map((button) => button.textContent),
        sentence: el.querySelector('.home-approval-sentence')?.textContent,
      })))
      expect(rows.length).toBe(fixtures.length)
      for (const fixture of fixtures) {
        const row = rows.find((r) => r.id === fixture.id)!
        const index = fixtures.indexOf(fixture)
        const inline = index < all.length ? all[index].expected[1] : false
        expect(row.buttons, fixture.operation + ':' + String(fixture.payload.kind ?? '')).toEqual(inline ? ['Approve', 'Reject'] : ['Review'])
        expect(row.sentence).toBe(proposalSentence(fixture, session.members))
      }
      expect(rows.find((r) => r.id === namedAssignment.id)!.sentence).toBe('Atlas Agent wants to assign Review Admin to “Assignment card”')
      expect(rows.find((r) => r.id === namedCreation.id)!.sentence).toContain('assigned to Review Admin')

      const dialog = page.getByRole('dialog', { name: 'Review proposed change' })
      await page.locator('[data-proposal-id="' + webhook.id + '"]').getByRole('button', { name: 'Review' }).click()
      await dialog.waitFor()
      expect(await dialog.locator('.proposal-diff').innerText()).toContain('https://hooks.example.com/receive')
      expect(await page.content()).not.toContain(secret)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })

      await page.locator('[data-proposal-id="' + deletion.id + '"]').getByRole('button', { name: 'Review' }).click()
      await dialog.waitFor()
      const content = await dialog.innerText()
      expect(content).toContain('Requirements')
      expect(content).not.toContain('ls_internal123')
      expect(await dialog.locator('.proposal-diff-key').allTextContents()).not.toContain('List')
      const layout = await dialog.evaluate((el) => {
        const detail = el.querySelector<HTMLElement>('.home-proposal-detail')!
        return {
          width: detail.clientWidth,
          scroll: detail.scrollWidth,
          styles: [...detail.querySelectorAll('.proposal-diff-key, .proposal-diff-before, .proposal-diff-after')].map((node) => {
            const style = getComputedStyle(node)
            return { wordBreak: style.wordBreak, overflowWrap: style.overflowWrap }
          }),
        }
      })
      expect(layout.scroll).toBeLessThanOrEqual(layout.width)
      for (const style of layout.styles) {
        expect(style.wordBreak).toBe('normal')
        expect(style.overflowWrap).toBe('break-word')
      }
      expect(errors).toEqual([])
    } finally {
      await browser?.close()
      if (serverHttp) {
        const closing = serverHttp as ReturnType<typeof serve>
        await new Promise<void>((resolve) => closing.close(() => resolve()))
      }
      t.cleanup()
    }
  }, 60000)
})
