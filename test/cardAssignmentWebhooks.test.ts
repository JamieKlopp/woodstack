import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Role, WebhookEventType } from '../src/shared/types'
import { homeProposalReview } from '../src/client/homeProposalReview'
import { proposalSentence } from '../src/client/homeProposalText'
import { formatFieldLabel } from '../src/client/controlTowerFormat'
import { getAdapter, commitBundleSync } from '../src/server/importers'
import { buildOpenApiSpec } from '../src/server/openapi'
import { approveProposal, getProposal, undoProposal } from '../src/server/services/approvals'
import { addBoardMember, copyBoard, createBoard, removeBoardMember, updateBoard } from '../src/server/services/boards'
import { addCardMember, copyCard, createCard, deleteCard, moveCard, removeCardMember } from '../src/server/services/cards'
import { addComment } from '../src/server/services/comments'
import { createMember, getMember, memberDto } from '../src/server/services/members'
import type { Actor, MemberRow } from '../src/server/services/rows'
import { createBoardRule, evaluateBoardRules } from '../src/server/services/rules'
import { createCardFromTemplate, saveCardTemplate } from '../src/server/services/templates'
import { createTimelineTask } from '../src/server/services/timeline'
import {
  createBoardWebhook, formatWebhookPayload, setWebhookTransportForTests, updateBoardWebhook, type CreateWebhookInput,
} from '../src/server/services/webhooks'
import { api, asUser, json, makeApp, type TestApp } from './helpers'

let t: TestApp
let cookie: string
let admin: Actor
let bot: Actor
let botToken: string
let human: MemberRow
let board: { id: string; list: string }
let received: Array<{ channel: string; event: string; body: any }>
let beforeDelivery: (() => void) | null

const assignmentEvents: WebhookEventType[] = ['card.assigned', 'card.unassigned']

function newBoard(title: string, visibility: 'workspace' | 'private' = 'workspace') {
  const b = createBoard(t.ctx, admin, { title, visibility })
  const list = t.ctx.db.get<{ id: string }>('SELECT id FROM lists WHERE board_id = ? ORDER BY position LIMIT 1', [b.id])!
  return { id: b.id, list: list.id }
}

async function newAgent(name: string, mode: 'trusted' | 'all_writes', role: Role = 'member') {
  const res = await api(t.app, cookie, '/api/admin/agents', json({
    name, role,
    agentMeta: { provider: 'Custom', model: 'test', ownerMemberId: admin.member.id, approvalPolicy: { mode } },
    mintToken: true, tokenName: name, tokenScopes: ['read', 'write'],
  }))
  expect(res.status, res.text).toBe(201)
  return { actor: { member: getMember(t.ctx, res.data.agent.member.id)!, clientId: null } as Actor, token: res.data.token as string }
}

function hook(channel = 'main', extra: Partial<CreateWebhookInput> = {}, boardId = board.id) {
  return createBoardWebhook(t.ctx, admin, boardId, {
    name: channel, url: 'https://hooks.example.com/' + channel, events: assignmentEvents, ...extra,
  }).webhook
}

async function flush() {
  await new Promise((r) => setTimeout(r, 25))
}

async function take() {
  await flush()
  const out = received.filter((r) => r.channel === 'main')
  received = []
  return out.map((r) => [r.event, r.body.data.cardId, r.body.data.assignee?.id])
}

function ev(event: string, cardId: string, assignee: string = human.id) {
  return [event, cardId, assignee]
}

async function mcpRequest(token: string, method: string, params: Record<string, unknown>) {
  const res = await t.app.request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, 'mcp-protocol-version': '2026-07-28' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return (await res.json()) as any
}
const mcp = (token: string, name: string, args: Record<string, unknown>) => mcpRequest(token, 'tools/call', { name, arguments: args })
const failed = (data: any) => !!data.error || !!data.result?.isError

function patch(body: unknown): RequestInit {
  return { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
}
function attempt(fn: () => unknown) {
  try { return fn() } catch { return undefined }
}
function pending(): string {
  const row = t.ctx.db.get<{ id: string }>("SELECT id FROM agent_proposals WHERE status = 'pending' ORDER BY rowid DESC")
  expect(row).toBeTruthy()
  return row!.id
}

beforeEach(async () => {
  t = makeApp()
  received = []
  beforeDelivery = null
  setWebhookTransportForTests({
    lookup: async () => {
      beforeDelivery?.()
      return [{ address: '93.184.216.34', family: 4 }]
    },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'))
      received.push({ channel: new URL(String(url)).pathname.slice(1), event: body.event, body })
      return { status: 200, ok: true }
    },
  })
  cookie = await asUser(t.app, t.password, 'Avery Admin', 'avery')
  const session = await api(t.app, cookie, '/api/session')
  admin = { member: getMember(t.ctx, session.data.me.id)!, clientId: null }
  human = createMember(t.ctx, { displayName: 'Tia Teammate', username: 'tia', role: 'member' })
  t.ctx.db.run('UPDATE members SET email = ? WHERE id = ?', ['tia@example.com', human.id])
  t.ctx.db.run('UPDATE members SET email = ? WHERE id = ?', ['avery@example.com', admin.member.id])
  board = newBoard('Assignment webhooks')
  const agent = await newAgent('Work Bot', 'trusted')
  bot = agent.actor
  botToken = agent.token
  hook()
})

afterEach(async () => {
  await flush()
  setWebhookTransportForTests(null)
  vi.restoreAllMocks()
  t.cleanup()
})

describe('card assignment webhook paths', () => {
  it('REST sends assigned and unassigned events with a limited payload', async () => {
    const card = createCard(t.ctx, admin, board.list, { title: 'Prepare release', description: 'Internal details' })
    const path = '/api/cards/' + card.id + '/members'
    expect((await api(t.app, cookie, path, json({ memberId: bot.member.id }))).status).toBe(200)
    await flush()
    expect(received.map((r) => r.body)).toEqual([{
      event: 'card.assigned',
      boardId: board.id,
      timestamp: expect.any(String),
      data: {
        cardId: card.id, cardNumber: card.number, title: 'Prepare release', listId: board.list,
        card: { id: card.id, number: card.number, title: 'Prepare release', boardId: board.id, listId: board.list },
        assignee: { id: bot.member.id, name: 'Work Bot', isAgent: true },
        actor: { id: admin.member.id, name: 'Avery Admin', isAgent: false },
      },
    }])
    expect(JSON.stringify(received)).not.toContain('@example.com')
    expect(JSON.stringify(received)).not.toContain('Internal details')
    received = []
    await api(t.app, cookie, path, json({ memberId: bot.member.id }))
    expect(await take()).toEqual([])

    expect((await api(t.app, cookie, path + '/' + bot.member.id, { method: 'DELETE' })).status).toBe(200)
    await api(t.app, cookie, path + '/' + bot.member.id, { method: 'DELETE' })
    expect(await take()).toEqual([ev('card.unassigned', card.id, bot.member.id)])
  })

  it('MCP assigns and creates assigned cards', async () => {
    const card = createCard(t.ctx, admin, board.list, { title: 'MCP' })
    for (let i = 0; i < 2; i++) {
      const res = await mcp(botToken, 'assign_agent_to_card', { cardId: card.id, memberId: human.id })
      expect(failed(res), JSON.stringify(res)).toBe(false)
    }
    await flush()
    expect(received).toHaveLength(1)
    expect(received[0].body.data.assignee).toEqual({ id: human.id, name: 'Tia Teammate', isAgent: false })
    expect(received[0].body.data.actor).toEqual({ id: bot.member.id, name: 'Work Bot', isAgent: true })
    received = []
    const created = await mcp(botToken, 'create_card', { listId: board.list, title: 'MCP created', assignees: [bot.member.id] })
    expect(failed(created), JSON.stringify(created)).toBe(false)
    const made = t.ctx.db.get<{ id: string }>("SELECT id FROM cards WHERE title = 'MCP created'")!
    expect(await take()).toEqual([ev('card.assigned', made.id, bot.member.id)])
  })

  it('card creation sends one event per assignee after card.created', async () => {
    hook('created', { events: ['card.created'] })
    const res = await api(t.app, cookie, '/api/lists/' + board.list + '/cards', json({
      title: 'Multiple', memberIds: [human.id, bot.member.id, human.id],
    }))
    expect(res.status, res.text).toBe(201)
    const id = res.data.cards[0].id as string
    await flush()
    expect(received[0].event).toBe('card.created')
    expect(await take()).toEqual([ev('card.assigned', id), ev('card.assigned', id, bot.member.id)])
  })

  it('timeline task creation sends events', async () => {
    const task = createTimelineTask(t.ctx, admin, board.id, { title: 'Timeline', memberIds: [human.id, bot.member.id, human.id] })
    expect(await take()).toEqual([ev('card.assigned', task.id), ev('card.assigned', task.id, bot.member.id)])
  })

  it('cards created from templates send events', async () => {
    const source = createCard(t.ctx, admin, board.list, { title: 'Template source', memberIds: [human.id, bot.member.id] })
    await take()
    const template = saveCardTemplate(t.ctx, admin, source.id)
    expect(await take()).toEqual([])
    const made = createCardFromTemplate(t.ctx, admin, board.list, template.id)
    expect(await take()).toEqual(expect.arrayContaining([ev('card.assigned', made.id), ev('card.assigned', made.id, bot.member.id)]))
  })

  it('card copies notify the destination board', async () => {
    const source = createCard(t.ctx, admin, board.list, { title: 'Source', memberIds: [human.id] })
    await take()
    const copied = copyCard(t.ctx, admin, source.id, { listId: board.list })
    expect(await take()).toEqual([ev('card.assigned', copied.id)])

    const destination = newBoard('Destination')
    hook('destination', {}, destination.id)
    const cross = copyCard(t.ctx, admin, source.id, { listId: destination.list })
    await flush()
    expect(received.map((r) => [r.channel, r.event, r.body.boardId, r.body.data.cardId])).toEqual([
      ['destination', 'card.assigned', destination.id, cross.id],
    ])
    received = []
    copyCard(t.ctx, admin, source.id, { listId: board.list, keepMembers: false })
    expect(await take()).toEqual([])
  })

  it('automation sends events only for new assignments', async () => {
    createBoardRule(t.ctx, admin, board.id, {
      name: 'Assign bot', triggerType: 'card_created', actionType: 'assign_member', action: { memberName: bot.member.username },
    })
    const card = createCard(t.ctx, admin, board.list, { title: 'Automated' })
    expect(await take()).toEqual([ev('card.assigned', card.id, bot.member.id)])
    evaluateBoardRules(t.ctx, admin, board.id, 'card_created', card.id)
    expect(await take()).toEqual([])
    const already = createCard(t.ctx, admin, board.list, { title: 'Already assigned', memberIds: [bot.member.id] })
    expect(await take()).toEqual([ev('card.assigned', already.id, bot.member.id)])
  })

  it('approved proposals and undo send assignment events', async () => {
    const gated = (await newAgent('Gated Bot', 'all_writes')).actor
    const card = createCard(t.ctx, admin, board.list, { title: 'Approval' })
    attempt(() => addCardMember(t.ctx, gated, card.id, human.id))
    const assignId = pending()
    expect(await take()).toEqual([])
    await approveProposal(t.ctx, admin, assignId)
    await flush()
    expect(received[0].body.data.actor).toEqual({ id: admin.member.id, name: 'Avery Admin', isAgent: false })
    expect(await take()).toEqual([ev('card.assigned', card.id)])

    attempt(() => removeCardMember(t.ctx, gated, card.id, human.id))
    const removeId = pending()
    await approveProposal(t.ctx, admin, removeId)
    expect(await take()).toEqual([ev('card.unassigned', card.id)])
    undoProposal(t.ctx, admin, removeId)
    expect(await take()).toEqual([ev('card.assigned', card.id)])
    undoProposal(t.ctx, admin, assignId)
    expect(await take()).toEqual([ev('card.unassigned', card.id)])

    attempt(() => createCard(t.ctx, gated, board.list, { title: 'Approved creation', memberIds: [bot.member.id] }))
    const createId = pending()
    expect(await take()).toEqual([])
    await approveProposal(t.ctx, admin, createId)
    const made = t.ctx.db.get<{ id: string }>("SELECT id FROM cards WHERE title = 'Approved creation'")!
    expect(await take()).toEqual([ev('card.assigned', made.id, bot.member.id)])
  })

  it('restoring a deleted card notifies only active assignees', async () => {
    const gated = (await newAgent('Deleting Bot', 'all_writes')).actor
    addBoardMember(t.ctx, admin, board.id, bot.member.id, 'member')
    const card = createCard(t.ctx, admin, board.list, { title: 'Restore me', memberIds: [human.id, bot.member.id] })
    await take()
    await expect(deleteCard(t.ctx, gated, card.id)).rejects.toThrow()
    const id = pending()
    await approveProposal(t.ctx, admin, id)
    expect(await take()).toEqual([])
    updateBoard(t.ctx, admin, board.id, { visibility: 'private' })
    undoProposal(t.ctx, admin, id)
    expect(await take()).toEqual([ev('card.assigned', card.id, bot.member.id)])
  })

  it('delivers after outer commit and discards rolled-back transactions and savepoints', async () => {
    const card = createCard(t.ctx, admin, board.list, { title: 'Transaction' })
    expect(() => t.ctx.db.tx(() => {
      addCardMember(t.ctx, admin, card.id, human.id)
      throw new Error('rollback')
    })).toThrow('rollback')
    expect(await take()).toEqual([])

    t.ctx.db.tx(() => {
      addCardMember(t.ctx, admin, card.id, bot.member.id)
      expect(() => t.ctx.db.tx(() => {
        addCardMember(t.ctx, admin, card.id, human.id)
        throw new Error('nested rollback')
      })).toThrow('nested rollback')
      expect(received).toEqual([])
    })
    expect(await take()).toEqual([ev('card.assigned', card.id, bot.member.id)])

    expect(() => t.ctx.db.tx(() => {
      removeCardMember(t.ctx, admin, card.id, bot.member.id)
      throw new Error('rollback removal')
    })).toThrow('rollback removal')
    expect(await take()).toEqual([])

    const priv = newBoard('Private', 'private')
    hook('private', {}, priv.id)
    expect(() => createCard(t.ctx, admin, priv.list, { title: 'Invalid', memberIds: [admin.member.id, human.id] })).toThrow()
    await flush()
    expect(received).toEqual([])

    addCardMember(t.ctx, admin, card.id, human.id)
    removeCardMember(t.ctx, admin, card.id, human.id)
    expect(await take()).toEqual([ev('card.assigned', card.id), ev('card.unassigned', card.id)])
  })

  it('visibility changes, moves, and inactive assignments do not send events', async () => {
    const card = createCard(t.ctx, admin, board.list, { title: 'Visibility', memberIds: [human.id, bot.member.id] })
    await take()
    updateBoard(t.ctx, admin, board.id, { visibility: 'private' })
    addCardMember(t.ctx, admin, card.id, human.id)
    removeCardMember(t.ctx, admin, card.id, human.id)
    addBoardMember(t.ctx, admin, board.id, bot.member.id, 'member')
    removeBoardMember(t.ctx, admin, board.id, bot.member.id)
    updateBoard(t.ctx, admin, board.id, { visibility: 'workspace' })
    expect(await take()).toEqual([])

    const other = newBoard('Other private', 'private')
    hook('other', {}, other.id)
    moveCard(t.ctx, admin, card.id, { listId: other.list, index: 0 })
    moveCard(t.ctx, admin, card.id, { listId: board.list, index: 0 })
    t.ctx.db.run("UPDATE members SET status = 'suspended' WHERE id = ?", [bot.member.id])
    removeCardMember(t.ctx, admin, card.id, bot.member.id)
    await flush()
    expect(received).toEqual([])
  })

  it('bulk imports and whole-board copies do not queue assignment events', async () => {
    createCard(t.ctx, admin, board.list, { title: 'Board source', memberIds: [human.id, bot.member.id] })
    await take()
    const spy = vi.spyOn(t.ctx.db, 'afterCommit')
    const copied = copyBoard(t.ctx, admin, board.id, { title: 'Copied board', includeCards: true, keepMembers: true })
    const count = (id: string) => t.ctx.db.all('SELECT cm.member_id FROM card_members cm JOIN cards c ON c.id = cm.card_id WHERE c.board_id = ?', [id]).length
    expect(count(copied.id)).toBe(2)

    const bundle = getAdapter('trello').normalize({
      id: 'source-board', name: 'Imported', prefs: { permissionLevel: 'private' },
      lists: [{ id: 'l1', name: 'To Do', closed: false, pos: 1 }],
      cards: [{ id: 'c1', name: 'Imported card', idList: 'l1', pos: 1, idMembers: ['t'] }],
      checklists: [],
      members: [{ id: 't', fullName: 'Tia Teammate', username: 'tia' }],
      memberships: [{ idMember: 't', memberType: 'normal' }],
      actions: [],
    }, { filename: 'board.json' })
    const imported = commitBundleSync(t.ctx, admin, bundle, { visibility: 'workspace' })
    expect(count(imported.boards[0].boardId)).toBe(1)
    expect(spy).not.toHaveBeenCalled()
    expect(await take()).toEqual([])
  })

  it('existing webhooks subscribed to all previous events need to opt in', async () => {
    t.ctx.db.run('DELETE FROM board_webhooks WHERE board_id = ?', [board.id])
    const previous: WebhookEventType[] = ['card.created', 'card.moved', 'card.updated', 'card.completed', 'intake.submitted', 'comment.created', 'mention.created']
    const legacy = hook('main', { events: previous })
    const card = createCard(t.ctx, admin, board.list, { title: 'Legacy', memberIds: [human.id] })
    removeCardMember(t.ctx, admin, card.id, human.id)
    expect((await take()).map((e) => e[0])).toEqual(['card.created'])
    const res = await api(t.app, cookie, '/api/boards/' + board.id + '/webhooks/' + legacy.id, patch({ events: [...previous, ...assignmentEvents] }))
    expect(res.status, res.text).toBe(200)
    addCardMember(t.ctx, admin, card.id, human.id)
    expect(await take()).toEqual([ev('card.assigned', card.id)])
  })
})

describe('assignment webhook filters', () => {
  it('REST creates, changes, and clears the filter using either field', async () => {
    const base = '/api/boards/' + board.id + '/webhooks'
    const created = await api(t.app, cookie, base, json({
      name: 'Only bot', url: 'https://hooks.example.com/filtered', events: assignmentEvents, assignedUserId: bot.member.id,
    }))
    expect(created.status, created.text).toBe(201)
    expect(created.data.webhook.assignedUserId).toBe(bot.member.id)
    expect(created.data.webhook.mentionedUserId).toBe(bot.member.id)
    const id = created.data.webhook.id as string
    const filtered = async () => {
      await flush()
      const out = received.filter((r) => r.channel === 'filtered').map((r) => [r.event, r.body.data.assignee.id])
      received = []
      return out
    }
    const card = createCard(t.ctx, admin, board.list, { title: 'Filtered', memberIds: [human.id, bot.member.id] })
    removeCardMember(t.ctx, admin, card.id, bot.member.id)
    expect(await filtered()).toEqual([
      ['card.assigned', bot.member.id],
      ['card.unassigned', bot.member.id],
    ])

    const changed = await api(t.app, cookie, base + '/' + id, patch({ mentionedUserId: human.id }))
    expect(changed.status, changed.text).toBe(200)
    expect(changed.data.webhook.assignedUserId).toBe(human.id)
    removeCardMember(t.ctx, admin, card.id, human.id)
    expect(await filtered()).toEqual([['card.unassigned', human.id]])

    const conflict = await api(t.app, cookie, base + '/' + id, patch({ mentionedUserId: human.id, assignedUserId: bot.member.id }))
    expect(conflict.status).toBe(400)
    const cleared = await api(t.app, cookie, base + '/' + id, patch({ assignedUserId: null }))
    expect(cleared.status, cleared.text).toBe(200)
    expect(cleared.data.webhook.assignedUserId).toBeNull()
    addCardMember(t.ctx, admin, card.id, human.id)
    addCardMember(t.ctx, admin, card.id, bot.member.id)
    expect(await filtered()).toHaveLength(2)
  })

  it('rejects unknown, inactive, suspended, and inaccessible people', async () => {
    const priv = newBoard('Private filter', 'private')
    const inactive = createMember(t.ctx, { displayName: 'Inactive Person', username: 'inactive', role: 'member' })
    const suspended = createMember(t.ctx, { displayName: 'Suspended Person', username: 'suspended', role: 'member' })
    t.ctx.db.run('UPDATE members SET deactivated_at = ? WHERE id = ?', [new Date().toISOString(), inactive.id])
    t.ctx.db.run("UPDATE members SET status = 'suspended' WHERE id = ?", [suspended.id])
    for (const value of ['missing', '', 42, inactive.id, suspended.id]) {
      const res = await api(t.app, cookie, '/api/boards/' + board.id + '/webhooks', json({
        name: 'Bad', url: 'https://hooks.example.com/bad', events: assignmentEvents, assignedUserId: value,
      }))
      expect(res.status, res.text).toBe(400)
    }
    const res = await api(t.app, cookie, '/api/boards/' + priv.id + '/webhooks', json({
      name: 'Bad private', url: 'https://hooks.example.com/bad', events: assignmentEvents, assignedUserId: human.id,
    }))
    expect(res.status, res.text).toBe(400)
    expect(() => hook('conflict', { assignedUserId: human.id, mentionedUserId: bot.member.id })).toThrow(/same member/)
  })

  it('MCP supports the filter and OpenAPI describes the events', async () => {
    const manager = await newAgent('Manager Bot', 'trusted', 'admin')
    const args = { boardId: board.id, name: 'MCP filtered', url: 'https://hooks.example.com/mcp', events: assignmentEvents }
    const res = await mcp(manager.token, 'create_webhook', { ...args, assignedUserId: bot.member.id })
    expect(failed(res), JSON.stringify(res)).toBe(false)
    const stored = t.ctx.db.get<{ mentioned_user_id: string }>("SELECT mentioned_user_id FROM board_webhooks WHERE name = 'MCP filtered'")!
    expect(stored.mentioned_user_id).toBe(bot.member.id)
    expect(failed(await mcp(manager.token, 'create_webhook', { ...args, name: 'MCP bad', assignedUserId: 'missing' }))).toBe(true)

    const listed = await mcpRequest(manager.token, 'tools/list', {})
    const create = listed.result.tools.find((x: any) => x.name === 'create_webhook')
    expect(create.inputSchema.properties.assignedUserId).toBeTruthy()
    expect(create.inputSchema.properties.mentionedUserId).toBeTruthy()

    const spec: any = buildOpenApiSpec('https://woodstack.example.com', 'test')
    for (const [method, path] of [['post', '/api/boards/{boardId}/webhooks'], ['patch', '/api/boards/{boardId}/webhooks/{webhookId}']]) {
      const props = spec.paths[path][method].requestBody.content['application/json'].schema.properties
      expect(props.assignedUserId).toBeTruthy()
      expect(props.mentionedUserId).toBeTruthy()
      expect(props.events.items.enum).toEqual(expect.arrayContaining(assignmentEvents))
    }
    expect(spec.webhooks['card.assigned']).toBeTruthy()
    expect(spec.webhooks['card.unassigned']).toBeTruthy()
    expect(Object.keys(spec.components.schemas.CardAssignmentWebhookData.properties.assignee.properties)).toEqual(['id', 'name', 'isAgent'])
  })

  it('keeps mention filtering and leaves unrelated events unfiltered', async () => {
    hook('legacy', { events: ['mention.created', 'card.created', 'card.assigned'], mentionedUserId: human.id })
    const card = createCard(t.ctx, admin, board.list, { title: 'Mentions', memberIds: [bot.member.id] })
    addComment(t.ctx, admin, card.id, 'Hello @' + bot.member.username)
    addComment(t.ctx, admin, card.id, 'Hello @tia')
    await flush()
    expect(received.filter((r) => r.channel === 'legacy').map((r) => r.event)).toEqual(['card.created', 'mention.created'])
  })

  it.each(['deactivated', 'suspended', 'lost access'] as const)('suppresses delivery when the assignee is %s during delivery', async (reason) => {
    hook('filtered', { assignedUserId: human.id })
    const card = createCard(t.ctx, admin, board.list, { title: 'Race' })
    let calls = 0
    beforeDelivery = () => {
      calls++
      if (reason === 'deactivated') t.ctx.db.run('UPDATE members SET deactivated_at = ? WHERE id = ?', [new Date().toISOString(), human.id])
      if (reason === 'suspended') t.ctx.db.run("UPDATE members SET status = 'suspended' WHERE id = ?", [human.id])
      if (reason === 'lost access') t.ctx.db.run("UPDATE boards SET visibility = 'private' WHERE id = ?", [board.id])
    }
    addCardMember(t.ctx, admin, card.id, human.id)
    await flush()
    expect(calls).toBeGreaterThan(0)
    expect(received).toEqual([])
    expect(t.ctx.db.all('SELECT id FROM webhook_deliveries')).toEqual([])
  })

  it('approval proposals validate and show the assignee filter', async () => {
    const gated = await newAgent('Review Bot', 'all_writes', 'admin')
    const args = { boardId: board.id, name: 'Reviewed hook', url: 'https://hooks.example.com/reviewed', events: assignmentEvents }
    expect(failed(await mcp(gated.token, 'create_webhook', { ...args, assignedUserId: 'missing' }))).toBe(true)
    expect(t.ctx.db.all("SELECT id FROM agent_proposals WHERE status = 'pending'")).toEqual([])

    const made = await mcp(gated.token, 'create_webhook', { ...args, assignedUserId: bot.member.id })
    expect(failed(made), JSON.stringify(made)).toBe(false)
    const id = pending()
    const proposal = getProposal(t.ctx, admin, id)
    const members = [bot.member, human, admin.member].map(memberDto)
    expect(proposal.summary).toContain('Work Bot')
    expect(proposal.summary).toContain('card.assigned')
    expect(proposalSentence(proposal, members)).toContain('for card assigned, card unassigned, delivering assignments only for Work Bot')
    const review = homeProposalReview(proposal, members)
    expect(review.after?.assignmentFilter).toBe('Work Bot')
    expect(review.additional.assignmentFilter).toBeUndefined()
    expect(review.additional.mentionedMember).toBeUndefined()
    expect(formatFieldLabel('assignmentFilter')).toBe('Assignment filter')

    await approveProposal(t.ctx, admin, id)
    const stored = t.ctx.db.get<{ id: string; mentioned_user_id: string }>("SELECT id, mentioned_user_id FROM board_webhooks WHERE name = 'Reviewed hook'")!
    expect(stored.mentioned_user_id).toBe(bot.member.id)

    attempt(() => updateBoardWebhook(t.ctx, gated.actor, board.id, stored.id, { assignedUserId: human.id }))
    const updateId = pending()
    const update = getProposal(t.ctx, admin, updateId)
    expect(update.summary).toContain('Tia Teammate')
    expect(proposalSentence(update, members)).toContain('delivering assignments only for Tia Teammate')
    const updateReview = homeProposalReview(update, members)
    expect(updateReview.before?.assignmentFilter).toBe('Work Bot')
    expect(updateReview.after?.assignmentFilter).toBe('Tia Teammate')
    await approveProposal(t.ctx, admin, updateId)
    expect(t.ctx.db.get<{ mentioned_user_id: string }>('SELECT mentioned_user_id FROM board_webhooks WHERE id = ?', [stored.id])!.mentioned_user_id).toBe(human.id)
    undoProposal(t.ctx, admin, updateId)
    expect(t.ctx.db.get<{ mentioned_user_id: string }>('SELECT mentioned_user_id FROM board_webhooks WHERE id = ?', [stored.id])!.mentioned_user_id).toBe(bot.member.id)
  })

  it('approval rechecks that the filtered person still has access', async () => {
    const gated = await newAgent('Review Bot', 'all_writes', 'admin')
    await mcp(gated.token, 'create_webhook', {
      boardId: board.id, name: 'Stale proposal', url: 'https://hooks.example.com/stale',
      events: assignmentEvents, assignedUserId: human.id,
    })
    const id = pending()
    updateBoard(t.ctx, admin, board.id, { visibility: 'private' })
    await expect(approveProposal(t.ctx, admin, id)).rejects.toThrow()
  })

  it('renders assignment events for Slack and Teams', () => {
    const data = {
      card: { title: 'Prepare release', number: 4 },
      assignee: { id: 'a', name: 'Work Bot', isAgent: true },
      actor: { id: 'b', name: 'Avery Admin', isAgent: false },
    }
    expect((formatWebhookPayload('slack', 'card.assigned', 'b1', 'now', data) as any).text).toBe('Work Bot assigned to #4 Prepare release by Avery Admin')
    expect((formatWebhookPayload('teams', 'card.unassigned', 'b1', 'now', data) as any).text).toContain('Work Bot removed from #4 Prepare release by Avery Admin')
  })
})

describe('assignment webhook dialog', () => {
  it('lets board admins select assignment events and filter by assignee', () => {
    const source = readFileSync(new URL('../src/client/webhooksModal.tsx', import.meta.url), 'utf8')
    expect(source).toContain("{ value: 'card.assigned', label: 'Card assigned' }")
    expect(source).toContain("{ value: 'card.unassigned', label: 'Card unassigned' }")
    expect(source).toContain("events.includes('card.assigned') || events.includes('card.unassigned')")
    expect(source).toContain('mentionedUserId && hasPersonFilter(events)')
    expect(source).toContain('Only deliver assignments for')
  })
})
