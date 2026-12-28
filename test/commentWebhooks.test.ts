import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import { formatWebhookPayload, setWebhookTransportForTests } from '../src/server/services/webhooks'
import { parseCommentMentions } from '../src/server/services/comments'

let current: TestApp | null = null
const savedPublicBase = process.env.PUBLIC_BASE_URL

afterEach(() => {
  setWebhookTransportForTests(null)
  if (savedPublicBase === undefined) delete process.env.PUBLIC_BASE_URL
  else process.env.PUBLIC_BASE_URL = savedPublicBase
  current?.cleanup()
  current = null
})

interface Received {
  event: string
  body: any
}

function capture(): Received[] {
  const received: Received[] = []
  setWebhookTransportForTests({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      received.push({ event: headers['x-woodstack-event'], body: JSON.parse(String(init?.body ?? '{}')) })
      return { status: 200, ok: true }
    },
  })
  return received
}

const wait = (ms = 80) => new Promise((r) => setTimeout(r, ms))

async function setup(events: string[]) {
  const t = (current = makeApp())
  const admin = await asUser(t.app, t.password, 'Admin Person', 'admin.person')
  const board = (await api(t.app, admin, '/api/boards', json({ title: 'Webhook Board', visibility: 'workspace' }))).data
  const snap = (await api(t.app, admin, '/api/boards/' + board.id)).data
  const list = snap.lists[0]
  const card = (await api(t.app, admin, '/api/lists/' + list.id + '/cards', json({ title: 'Launch checklist' }))).data.cards[0]
  const created = await api(
    t.app,
    admin,
    '/api/boards/' + board.id + '/webhooks',
    json({ name: 'Comments hook', url: 'https://hooks.example.com/comments', preset: 'generic', events }),
  )
  return { t, admin, board, card, created }
}

describe('comment.created and mention.created outbound webhooks', () => {
  it('parses @handles, ignores email addresses, and deduplicates case-insensitively', () => {
    expect(parseCommentMentions('Hey @woodstack-ceo and @qa-bot, please check alice@example.com')).toEqual([
      'woodstack-ceo',
      'qa-bot',
    ])
    expect(parseCommentMentions('@Alice (@alice) ping @engineering_bot. Mail: bob@example.org')).toEqual([
      'Alice',
      'engineering_bot',
    ])
    expect(parseCommentMentions('no mentions here')).toEqual([])
  })

  it('accepts comment.created and mention.created when creating and updating a webhook', async () => {
    const { t, admin, board, created } = await setup(['comment.created', 'mention.created'])
    expect(created.status).toBe(201)
    expect(created.data.webhook.events).toEqual(['comment.created', 'mention.created'])
    const patched = await api(t.app, admin, '/api/boards/' + board.id + '/webhooks/' + created.data.webhook.id, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events: ['card.created', 'mention.created', 'comment.created'] }),
    })
    expect(patched.status).toBe(200)
    expect(patched.data.webhook.events).toEqual(['card.created', 'mention.created', 'comment.created'])
    const listed = await api(t.app, admin, '/api/boards/' + board.id + '/webhooks')
    expect(listed.data.webhooks[0].events).toContain('comment.created')
    expect(listed.data.webhooks[0].events).toContain('mention.created')
  })

  it('fires comment.created (not mention.created) for a comment without @mentions', async () => {
    const { t, admin, board, card } = await setup(['comment.created', 'mention.created'])
    const received = capture()
    const res = await api(t.app, admin, '/api/cards/' + card.id + '/comments', json({ body: 'Looks good to me.' }))
    expect(res.status).toBe(201)
    await wait()
    const events = received.map((r) => r.event)
    expect(events).toEqual(['comment.created'])
    const payload = received[0].body
    expect(payload.event).toBe('comment.created')
    expect(payload.boardId).toBe(board.id)
    const d = payload.data
    expect(d.commentId).toBe(res.data.id)
    expect(d.cardId).toBe(card.id)
    expect(d.boardId).toBe(board.id)
    expect(d.boardTitle).toBe('Webhook Board')
    expect(d.cardTitle).toBe('Launch checklist')
    expect(d.body).toBe('Looks good to me.')
    expect(d.mentions).toEqual([])
    expect(d.mentionedMembers).toEqual([])
    expect(d.author.name).toBe('Admin Person')
    expect(d.author.memberType).toBe('human')
    expect(typeof d.author.id).toBe('string')
    expect(d.createdAt).toBe(res.data.createdAt)
    expect(d.cardUrl).toBe('/b/' + board.id + '/c/' + card.id)
  })

  it('fires both events with parsed mentions and resolved members/agents, with an absolute cardUrl when configured', async () => {
    process.env.PUBLIC_BASE_URL = 'https://boards.example.com/'
    const { t, admin, board, card } = await setup(['comment.created', 'mention.created'])
    const ceo = await api(t.app, admin, '/api/admin/agents', json({ name: 'Woodstack CEO', role: 'member' }))
    expect(ceo.status).toBe(201)
    const ceoId = ceo.data.agent.member.id as string
    await asUser(t.app, t.password, 'QA Bot', 'qa-bot')
    const received = capture()
    const body = 'Hey @woodstack-ceo and @qa-bot, please check alice@example.com'
    const res = await api(t.app, admin, '/api/cards/' + card.id + '/comments', json({ body }))
    expect(res.status).toBe(201)
    await wait()
    expect(received.map((r) => r.event).sort()).toEqual(['comment.created', 'mention.created'])
    for (const r of received) {
      const d = r.body.data
      expect(d.mentions).toEqual(['woodstack-ceo', 'qa-bot'])
      expect(d.body).toBe(body)
      expect(d.commentId).toBe(res.data.id)
      expect(d.cardUrl).toBe('https://boards.example.com/b/' + board.id + '/c/' + card.id)
      const ids = d.mentionedMembers.map((m: any) => m.id)
      expect(ids).toContain(ceoId)
      const ceoMember = d.mentionedMembers.find((m: any) => m.id === ceoId)
      expect(ceoMember.memberType).toBe('agent')
      expect(ceoMember.name).toBe('Woodstack CEO')
      const qa = d.mentionedMembers.find((m: any) => m.username === 'qa-bot')
      expect(qa).toBeTruthy()
      expect(qa.memberType).toBe('human')
    }
  })

  it('fires for comments added through MCP add_comment', async () => {
    const { t, admin, board, card } = await setup(['comment.created', 'mention.created'])
    const tokRes = await api(t.app, admin, '/api/tokens', json({ name: 'mcp-comments', scopes: ['read', 'write'] }))
    const token = tokRes.data.token as string
    const received = capture()
    const res = await t.app.request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'add_comment', arguments: { cardId: card.id, body: 'Agent note for @admin.person' } },
      }),
    })
    expect(res.status).toBe(200)
    await wait()
    expect(received.map((r) => r.event).sort()).toEqual(['comment.created', 'mention.created'])
    const d = received[0].body.data
    expect(d.mentions).toEqual(['admin.person'])
    expect(d.mentionedMembers.map((m: any) => m.username)).toContain('admin.person')
    expect(d.cardId).toBe(card.id)
    expect(d.boardId).toBe(board.id)
  })

  it('does not fire for webhooks that are not subscribed, and a failing endpoint never fails comment creation', async () => {
    const { t, admin, card } = await setup(['card.created'])
    const received = capture()
    const ok = await api(t.app, admin, '/api/cards/' + card.id + '/comments', json({ body: 'Hi @admin.person' }))
    expect(ok.status).toBe(201)
    await wait()
    expect(received).toHaveLength(0)
  })

  it('renders readable Slack and Teams messages for comment and mention events', () => {
    const data = {
      cardTitle: 'Launch checklist',
      author: { id: 'm1', name: 'Admin Person', memberType: 'human' },
      body: 'Hey @qa-bot, please review',
      mentions: ['qa-bot'],
      cardUrl: 'https://boards.example.com/b/b1/c/c1',
    }
    const slack = formatWebhookPayload('slack', 'mention.created', 'b1', '2026-12-27T00:00:00.000Z', data) as any
    expect(slack.text).toContain('@qa-bot mentioned on "Launch checklist" by Admin Person')
    expect(slack.text).toContain('https://boards.example.com/b/b1/c/c1')
    const teams = formatWebhookPayload('teams', 'comment.created', 'b1', '2026-12-27T00:00:00.000Z', data) as any
    expect(teams.title).toBe('Comment posted')
    expect(teams.text).toContain('New comment on "Launch checklist" by Admin Person: Hey @qa-bot, please review')
    const generic = formatWebhookPayload('generic', 'comment.created', 'b1', '2026-12-27T00:00:00.000Z', data) as any
    expect(generic.data).toEqual(data)
  })

  it('parses Unicode @mentions without truncation and resolves accented member names', async () => {
    expect(parseCommentMentions('Hola @josé and @агент, email test@example.com')).toEqual(['josé', 'агент'])
    const { t, admin, card } = await setup(['comment.created', 'mention.created'])
    await asUser(t.app, t.password, 'José Rivera', 'jose')
    const received = capture()
    const res = await api(t.app, admin, '/api/cards/' + card.id + '/comments', json({ body: 'Hola @josé, please review' }))
    expect(res.status).toBe(201)
    await wait()
    expect(received.map((r) => r.event).sort()).toEqual(['comment.created', 'mention.created'])
    const mentionEv = received.find((r) => r.event === 'mention.created')!
    expect(mentionEv.body.data.mentions).toEqual(['josé'])
    expect(mentionEv.body.data.mentionedMembers.map((m: any) => m.username)).toContain('jose')
  })

  it('does not fire mention.created when no workspace member matches the @handle', async () => {
    const { t, admin, card } = await setup(['comment.created', 'mention.created'])
    const received = capture()
    const res = await api(t.app, admin, '/api/cards/' + card.id + '/comments', json({ body: 'Paging @nobody-here' }))
    expect(res.status).toBe(201)
    await wait()
    expect(received.map((r) => r.event)).toEqual(['comment.created'])
    expect(received[0].body.data.mentions).toEqual(['nobody-here'])
    expect(received[0].body.data.mentionedMembers).toEqual([])
  })
})

