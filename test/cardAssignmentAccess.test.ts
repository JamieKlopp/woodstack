import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentProposal, Role } from '../src/shared/types'
import { canApproveProposalInline, proposalSentence } from '../src/client/homeProposalText'
import { getAdapter, commitBundleSync } from '../src/server/importers'
import { applyAiPlan, undoAiPlanBatch } from '../src/server/services/aiPlan'
import { applyAiPmActions } from '../src/server/services/aiPm'
import { approveProposal, undoProposal } from '../src/server/services/approvals'
import { addBoardMember, copyBoard, createBoard, getSnapshot, removeBoardMember, updateBoard } from '../src/server/services/boards'
import { bulkCopyCards, bulkMoveCards } from '../src/server/services/bulkCards'
import {
  addCardMember, copyCard, createCard, deleteCard, moveCard, removeCardMember, setCardArchived,
} from '../src/server/services/cards'
import { createCheckItem, createChecklist, deleteCheckItem, restoreCheckItem, updateCheckItem } from '../src/server/services/checklists'
import { applyDeferredWrite, undoDeferredWrite } from '../src/server/services/deferredWrites'
import { runDueJob } from '../src/server/services/notifications'
import { createMember, getMember, memberDto } from '../src/server/services/members'
import { accessFor, getBoardRow } from '../src/server/services/permissions'
import type { Actor, MemberRow } from '../src/server/services/rows'
import { createBoardRule } from '../src/server/services/rules'
import { createCardFromTemplate, saveCardTemplate } from '../src/server/services/templates'
import { createTimelineTask } from '../src/server/services/timeline'
import { api, asUser, json, makeApp, type TestApp } from './helpers'

let t: TestApp
let cookie: string
let viewerCookie: string
let admin: Actor
let otherAdmin: MemberRow
let viewer: MemberRow
let observer: MemberRow
let teammate: MemberRow
let outsider: MemberRow
let explicitViewer: MemberRow
let boardAdmin: MemberRow
let board: { id: string; list: string }
let priv: { id: string; list: string }
let agent: Actor
let agentToken: string

function send(method: string, body?: unknown): RequestInit {
  return { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }
}

function newBoard(title: string, visibility: 'workspace' | 'private') {
  const b = createBoard(t.ctx, admin, { title, visibility })
  const list = t.ctx.db.get<{ id: string }>('SELECT id FROM lists WHERE board_id = ? ORDER BY position LIMIT 1', [b.id])!
  return { id: b.id, list: list.id }
}

function memberships(boardId: string) {
  return t.ctx.db.all<{ member_id: string; role: string; added_at: string }>(
    'SELECT member_id, role, added_at FROM board_members WHERE board_id = ? ORDER BY member_id', [boardId],
  )
}

function assigned(cardId: string): string[] {
  return t.ctx.db.all<{ member_id: string }>('SELECT member_id FROM card_members WHERE card_id = ? ORDER BY member_id', [cardId]).map((r) => r.member_id)
}

function ids(...people: Array<MemberRow>): string[] {
  return people.map((p) => p.id).sort()
}

function access(person: MemberRow, boardId: string) {
  return accessFor(t.ctx, getMember(t.ctx, person.id)!, getBoardRow(t.ctx, boardId)!)
}

async function newAgent(mode: 'trusted' | 'all_writes') {
  const suffix = mode === 'trusted' ? 'Trusted Bot' : 'Gated Bot'
  const res = await api(t.app, cookie, '/api/admin/agents', json({
    name: suffix,
    role: 'member',
    agentMeta: { provider: 'Anthropic', model: 'claude-sonnet-4', ownerMemberId: admin.member.id, approvalPolicy: { mode } },
    mintToken: true,
    tokenName: suffix,
    tokenScopes: ['read', 'write'],
  }))
  expect(res.status, res.text).toBe(201)
  const id = res.data.agent.member.id as string
  return { actor: { member: getMember(t.ctx, id)!, clientId: null } as Actor, token: res.data.token as string }
}

async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await t.app.request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, 'mcp-protocol-version': '2026-07-28' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const data: any = await res.json()
  return data
}

function mcpFailed(data: any): boolean {
  return !!data.error || !!data.result?.isError
}

beforeEach(async () => {
  t = makeApp()
  cookie = await asUser(t.app, t.password, 'Avery Admin', 'avery')
  const session = await api(t.app, cookie, '/api/session')
  admin = { member: getMember(t.ctx, session.data.me.id)!, clientId: null }
  viewerCookie = await asUser(t.app, t.password, 'Vera Viewer', 'vera')
  const vs = await api(t.app, viewerCookie, '/api/session')
  t.ctx.db.run("UPDATE members SET role = 'viewer' WHERE id = ?", [vs.data.me.id])
  viewer = getMember(t.ctx, vs.data.me.id)!
  const make = (displayName: string, username: string, role: Role = 'member') => createMember(t.ctx, { displayName, username, role })
  otherAdmin = make('Ada Admin', 'ada', 'admin')
  observer = make('Owen Observer', 'owen', 'observer' as Role)
  teammate = make('Tia Teammate', 'tia')
  outsider = make('Oscar Outsider', 'oscar')
  explicitViewer = make('Eli Explicit', 'eli')
  boardAdmin = make('Bea Boardadmin', 'bea')
  board = newBoard('Workspace board', 'workspace')
  addBoardMember(t.ctx, admin, board.id, explicitViewer.id, 'viewer' as Role)
  addBoardMember(t.ctx, admin, board.id, boardAdmin.id, 'admin')
  priv = newBoard('Private board', 'private')
  addBoardMember(t.ctx, admin, priv.id, viewer.id, 'viewer' as Role)
  addBoardMember(t.ctx, admin, priv.id, teammate.id, 'member')
  const trusted = await newAgent('trusted')
  agent = trusted.actor
  agentToken = trusted.token
})

afterEach(() => {
  t?.cleanup()
})

function expectPrivateReadOnly() {
  expect(access(viewer, board.id).canView).toBe(true)
  expect(access(viewer, board.id).canEdit).toBe(false)
  expect(access(observer, board.id).canEdit).toBe(false)
}

describe('assigning cards preserves board access', () => {
  it('REST assignment and creation keep implicit and explicit access unchanged', async () => {
    const before = memberships(board.id)
    const card = createCard(t.ctx, admin, board.list, { title: 'Assignment card' })
    const people = [viewer, observer, teammate, outsider, otherAdmin, explicitViewer, boardAdmin, admin.member]
    for (const person of people) {
      const res = await api(t.app, cookie, '/api/cards/' + card.id + '/members', json({ memberId: person.id }))
      expect(res.status, res.text).toBe(200)
    }
    const created = await api(t.app, cookie, '/api/lists/' + board.list + '/cards', json({ title: 'Created assigned', memberIds: ids(...people) }))
    expect(created.status, created.text).toBe(201)
    expect(assigned(card.id)).toEqual(ids(...people))
    expect(assigned(created.data.cards[0].id)).toEqual(ids(...people))
    expect(memberships(board.id)).toEqual(before)
    expectPrivateReadOnly()
    expect(access(explicitViewer, board.id).canEdit).toBe(false)
    expect(access(teammate, board.id).canEdit).toBe(true)

    const edit = await api(t.app, viewerCookie, '/api/cards/' + card.id, send('PATCH', { title: 'Viewer edit' }))
    expect(edit.status).toBe(403)

    const snap = getSnapshot(t.ctx, admin.member, board.id)
    expect(snap.cards.find((c) => c.id === card.id)!.memberIds.sort()).toEqual(ids(...people))
    const session = await api(t.app, cookie, '/api/session')
    expect(session.data.members.find((m: any) => m.id === viewer.id).displayName).toBe('Vera Viewer')
    removeCardMember(t.ctx, admin, card.id, viewer.id)
    expect(memberships(board.id)).toEqual(before)
  })

  it('REST rejects people without access and rolls back card creation', async () => {
    const before = memberships(priv.id)
    const card = createCard(t.ctx, admin, priv.list, { title: 'Private card', memberIds: [viewer.id, otherAdmin.id] })
    expect(assigned(card.id)).toEqual(ids(viewer, otherAdmin))
    const res = await api(t.app, cookie, '/api/cards/' + card.id + '/members', json({ memberId: outsider.id }))
    expect(res.status).toBe(400)
    expect(res.text).toContain('Oscar Outsider')
    expect(res.text).toContain('Add them to the board first')
    const created = await api(t.app, cookie, '/api/lists/' + priv.list + '/cards', json({ title: 'Should not exist', memberIds: [viewer.id, outsider.id] }))
    expect(created.status).toBe(400)
    expect(t.ctx.db.get("SELECT id FROM cards WHERE title = 'Should not exist'")).toBeFalsy()
    expect(memberships(priv.id)).toEqual(before)
    expect(access(outsider, priv.id).canView).toBe(false)

    addBoardMember(t.ctx, admin, priv.id, outsider.id, 'viewer' as Role)
    addCardMember(t.ctx, admin, card.id, outsider.id)
    expect(access(outsider, priv.id).boardRole).toBe('viewer')
  })

  it('timeline task creation follows the same rules', () => {
    const before = memberships(board.id)
    const task = createTimelineTask(t.ctx, admin, board.id, { title: 'Timeline', memberIds: [viewer.id, teammate.id] })
    expect(assigned(task.id)).toEqual(ids(viewer, teammate))
    expect(memberships(board.id)).toEqual(before)
    const privateBefore = memberships(priv.id)
    expect(() => createTimelineTask(t.ctx, admin, priv.id, { title: 'Rejected timeline', memberIds: [outsider.id] })).toThrow(/Oscar Outsider/)
    expect(() => createTimelineTask(t.ctx, admin, board.id, { title: 'Unknown timeline', memberIds: ['missing'] })).toThrow(/Unknown or deactivated member/)
    expect(t.ctx.db.get("SELECT id FROM cards WHERE title IN ('Rejected timeline', 'Unknown timeline')")).toBeFalsy()
    expect(memberships(priv.id)).toEqual(privateBefore)
  })

  it('MCP assignment, creation, and updates preserve access', async () => {
    const before = memberships(board.id)
    const card = createCard(t.ctx, admin, board.list, { title: 'MCP card' })
    const assign = await mcp(agentToken, 'assign_agent_to_card', { cardId: card.id, memberId: viewer.id })
    expect(mcpFailed(assign), JSON.stringify(assign)).toBe(false)
    const create = await mcp(agentToken, 'create_card', { listId: board.list, title: 'MCP created', assignees: [observer.id, teammate.id] })
    expect(mcpFailed(create), JSON.stringify(create)).toBe(false)
    const update = await mcp(agentToken, 'update_card', { cardId: card.id, title: 'MCP updated', memberId: outsider.id })
    expect(mcpFailed(update), JSON.stringify(update)).toBe(false)
    expect(assigned(card.id)).toEqual([viewer.id])
    const made = t.ctx.db.get<{ id: string }>("SELECT id FROM cards WHERE title = 'MCP created'")!
    expect(assigned(made.id)).toEqual(ids(observer, teammate))
    expect(memberships(board.id)).toEqual(before)
    expectPrivateReadOnly()

    addBoardMember(t.ctx, admin, priv.id, agent.member.id, 'member')
    const privateBefore = memberships(priv.id)
    const privateCard = createCard(t.ctx, admin, priv.list, { title: 'Private MCP' })
    const denied = await mcp(agentToken, 'assign_agent_to_card', { cardId: privateCard.id, memberId: outsider.id })
    expect(mcpFailed(denied), JSON.stringify(denied)).toBe(true)
    expect(JSON.stringify(denied)).toContain('Oscar Outsider')
    const deniedCreate = await mcp(agentToken, 'create_card', { listId: priv.list, title: 'Private MCP denied', assignees: [outsider.id] })
    expect(mcpFailed(deniedCreate), JSON.stringify(deniedCreate)).toBe(true)
    expect(assigned(privateCard.id)).toEqual([])
    expect(memberships(priv.id)).toEqual(privateBefore)
  })

  it('card updates and bulk updates do not turn assignment fields into board access', async () => {
    const before = memberships(board.id)
    const a = createCard(t.ctx, admin, board.list, { title: 'First', memberIds: [viewer.id] })
    const b = createCard(t.ctx, admin, board.list, { title: 'Second' })
    for (const person of [observer, outsider]) {
      const patch = await api(t.app, cookie, '/api/cards/' + a.id, send('PATCH', {
        title: 'Updated ' + person.username, memberIds: [person.id], assigneeId: person.id,
      }))
      expect([200, 400]).toContain(patch.status)
    }
    const bulk = await api(t.app, cookie, '/api/boards/' + board.id + '/cards/bulk', json({
      updates: [
        { cardId: a.id, patch: { title: 'Bulk first', memberIds: [observer.id] }, memberIds: [observer.id] },
        { cardId: b.id, patch: { title: 'Bulk second', memberIds: [outsider.id] }, memberIds: [outsider.id] },
      ],
    }))
    expect(bulk.status, bulk.text).toBe(200)
    expect(t.ctx.db.get<{ title: string }>('SELECT title FROM cards WHERE id = ?', [b.id])!.title).toBe('Bulk second')

    // The web client updates a selection of cards by assigning each card.
    for (const card of [a, b]) {
      const res = await api(t.app, cookie, '/api/cards/' + card.id + '/members', json({ memberId: observer.id }))
      expect(res.status).toBe(200)
    }
    expect(assigned(b.id)).toEqual([observer.id])
    expect(memberships(board.id)).toEqual(before)
    expectPrivateReadOnly()
  })

  it('copying and moving cards keeps assignees with access and skips the others', () => {
    const source = createCard(t.ctx, admin, board.list, { title: 'Source', memberIds: [viewer.id, teammate.id, outsider.id] })
    const privateBefore = memberships(priv.id)
    const publicBefore = memberships(board.id)
    const copied = copyCard(t.ctx, admin, source.id, { listId: priv.list })
    expect(assigned(copied.id)).toEqual(ids(viewer, teammate))
    const back = copyCard(t.ctx, admin, copied.id, { listId: board.list })
    expect(assigned(back.id)).toEqual(ids(viewer, teammate))
    moveCard(t.ctx, admin, source.id, { listId: priv.list, index: 0 })
    expect(assigned(source.id)).toEqual(ids(viewer, teammate, outsider))
    expect(memberships(priv.id)).toEqual(privateBefore)
    expect(memberships(board.id)).toEqual(publicBefore)
    expect(access(viewer, priv.id).boardRole).toBe('viewer')
  })

  it('bulk copying and moving preserve destination board access', () => {
    const a = createCard(t.ctx, admin, board.list, { title: 'Bulk A', memberIds: [viewer.id, outsider.id] })
    const b = createCard(t.ctx, admin, board.list, { title: 'Bulk B', memberIds: [teammate.id] })
    const before = memberships(priv.id)
    const copies = bulkCopyCards(t.ctx, admin, board.id, { cardIds: [a.id, b.id], targetListId: priv.list })
    expect(copies.cards.map((c) => assigned(c.id))).toEqual([[viewer.id], [teammate.id]])
    bulkMoveCards(t.ctx, admin, board.id, { cardIds: [a.id, b.id], targetListId: priv.list })
    expect(assigned(a.id)).toEqual(ids(viewer, outsider))
    expect(assigned(b.id)).toEqual([teammate.id])
    expect(memberships(priv.id)).toEqual(before)
  })

  it('copying a board preserves implicit assignees only where they have access', () => {
    const card = createCard(t.ctx, admin, board.list, { title: 'Board copy', memberIds: [viewer.id, teammate.id] })
    const checklist = createChecklist(t.ctx, admin, card.id, { title: 'Checks' })
    const item = createCheckItem(t.ctx, admin, checklist.id, { text: 'Check' })
    updateCheckItem(t.ctx, admin, item.id, { assigneeId: observer.id })
    const before = memberships(board.id)

    const kept = copyBoard(t.ctx, admin, board.id, { title: 'Kept', includeCards: true, keepMembers: true })
    const snap = getSnapshot(t.ctx, admin.member, kept.id)
    expect(snap.cards[0].memberIds.sort()).toEqual(ids(viewer, teammate))
    expect(memberships(kept.id).map((m) => [m.member_id, m.role])).toEqual(before.map((m) => [m.member_id, m.role]))
    expect(access(viewer, kept.id).canEdit).toBe(false)
    const copiedItem = t.ctx.db.get<{ assignee_id: string | null }>(
      'SELECT ci.assignee_id FROM check_items ci JOIN checklists cl ON cl.id = ci.checklist_id WHERE cl.card_id = ?', [snap.cards[0].id],
    )!
    expect(copiedItem.assignee_id).toBe(observer.id)

    const privateCopy = copyBoard(t.ctx, admin, board.id, { title: 'Private copy', visibility: 'private', includeCards: true, keepMembers: true })
    expect(getSnapshot(t.ctx, admin.member, privateCopy.id).cards[0].memberIds).toEqual([])

    const without = copyBoard(t.ctx, admin, board.id, { title: 'Without members', includeCards: true, keepMembers: false })
    expect(getSnapshot(t.ctx, admin.member, without.id).cards[0].memberIds).toEqual([])
    expect(memberships(board.id)).toEqual(before)
  })

  it('templates preserve implicit assignees and skip people without destination access', () => {
    const card = createCard(t.ctx, admin, board.list, { title: 'Template source', memberIds: [viewer.id, teammate.id, outsider.id] })
    const template = saveCardTemplate(t.ctx, admin, card.id)
    t.ctx.db.run('UPDATE members SET deactivated_at = ? WHERE id = ?', [t.ctx.now().toISOString(), teammate.id])
    const before = memberships(board.id)
    const made = createCardFromTemplate(t.ctx, admin, board.list, template.id, 'From template')
    expect(assigned(made.id)).toEqual(ids(viewer, outsider))
    expect(memberships(board.id)).toEqual(before)

    const privateBefore = memberships(priv.id)
    const other = createCardFromTemplate(t.ctx, admin, priv.list, template.id, 'Private from template')
    expect(assigned(other.id)).toEqual([viewer.id])
    expect(memberships(priv.id)).toEqual(privateBefore)
  })

  it.each(['workspace', 'private'] as const)('imports a %s board without granting access', (visibility) => {
    const existing = memberships(board.id)
    const bundle = getAdapter('trello').normalize({
      id: 'source-board',
      name: 'Imported',
      prefs: { permissionLevel: 'private' },
      lists: [{ id: 'l1', name: 'To Do', closed: false, pos: 1 }],
      cards: [{ id: 'c1', name: 'Imported card', idList: 'l1', pos: 1, idMembers: ['v', 'a', 'owner', 'new'] }],
      checklists: [{ id: 'cl', name: 'Checks', idCard: 'c1', checkItems: [{ id: 'i', name: 'Item', state: 'incomplete' }] }],
      members: [
        { id: 'v', fullName: 'Vera Viewer', username: 'vera' },
        { id: 'a', fullName: 'Ada Admin', username: 'ada' },
        { id: 'owner', fullName: 'Avery Admin', username: 'avery' },
        { id: 'new', fullName: 'New Person', username: 'newperson' },
      ],
      memberships: [
        { idMember: 'v', memberType: 'admin' },
        { idMember: 'a', memberType: 'normal' },
        { idMember: 'owner', memberType: 'admin' },
        { idMember: 'new', memberType: 'normal' },
      ],
      actions: [],
    }, { filename: 'board.json' })
    bundle.boards[0].checklists[0].items[0].assigneeSourceId = 'v'
    const result = commitBundleSync(t.ctx, admin, bundle, { visibility })
    const importedId = result.boards[0].boardId
    expect(memberships(importedId).map((m) => [m.member_id, m.role])).toEqual([[admin.member.id, 'admin']])
    const card = t.ctx.db.get<{ id: string }>('SELECT id FROM cards WHERE board_id = ?', [importedId])!
    const item = t.ctx.db.get<{ assignee_id: string | null }>('SELECT ci.assignee_id FROM check_items ci JOIN checklists cl ON cl.id = ci.checklist_id WHERE cl.card_id = ?', [card.id])!
    const created = t.ctx.db.get<MemberRow>("SELECT * FROM members WHERE username = 'newperson'")!
    if (visibility === 'workspace') {
      expect(assigned(card.id)).toEqual(ids(viewer, otherAdmin, admin.member, created))
      expect(item.assignee_id).toBe(viewer.id)
      expect(access(viewer, importedId).canEdit).toBe(false)
      expect(result.warnings.join(' ')).not.toContain('Skipped')
    } else {
      expect(assigned(card.id)).toEqual(ids(otherAdmin, admin.member))
      expect(item.assignee_id).toBeNull()
      expect(access(viewer, importedId).canView).toBe(false)
      expect(result.warnings.join(' ')).toContain('Skipped 3 assignments')
    }
    expect(memberships(board.id)).toEqual(existing)
  })

  it('automation assigns people with access and skips those without it', () => {
    for (const target of [board, priv]) {
      for (const person of [viewer, outsider]) {
        createBoardRule(t.ctx, admin, target.id, {
          name: 'Assign ' + person.username,
          triggerType: 'card_created',
          actionType: 'assign_member',
          action: { memberName: person.username },
        })
      }
    }
    const before = [memberships(board.id), memberships(priv.id)]
    const open = createCard(t.ctx, admin, board.list, { title: 'Automated' })
    const closed = createCard(t.ctx, admin, priv.list, { title: 'Private automated' })
    expect(assigned(open.id)).toEqual(ids(viewer, outsider))
    expect(assigned(closed.id)).toEqual([viewer.id])
    expect([memberships(board.id), memberships(priv.id)]).toEqual(before)
  })

  it('AI plans do not grant access, even when supplied extra assignment fields', () => {
    const before = [memberships(board.id), memberships(priv.id)]
    for (const target of [board, priv]) {
      const extra = { title: 'AI card', memberIds: [viewer.id, outsider.id], assignees: [outsider.id] }
      const result = applyAiPlan(t.ctx, target.id, admin.member.id, {
        summary: null, dependencies: [], lists: [{ title: 'To Do', cards: [extra] }],
      })
      const pm = applyAiPmActions(t.ctx, {
        boardId: target.id,
        memberId: admin.member.id,
        actions: [{ type: 'create_task', key: 'one', title: 'AI PM card', memberIds: [viewer.id, outsider.id] } as any],
      })
      expect(result.createdCount).toBe(1)
      expect(pm.createdCount).toBe(1)
      undoAiPlanBatch(t.ctx, admin, target.id, result.batchId)
    }
    expect([memberships(board.id), memberships(priv.id)]).toEqual(before)
    expect(t.ctx.db.all('SELECT * FROM card_members')).toEqual([])
  })

  it('changing a board to private keeps assignments, including people who lose access', () => {
    createCard(t.ctx, admin, board.list, { title: 'Visibility', memberIds: [viewer.id, explicitViewer.id] })
    const card = t.ctx.db.get<{ id: string }>("SELECT id FROM cards WHERE title = 'Visibility'")!
    const before = memberships(board.id)
    updateBoard(t.ctx, admin, board.id, { visibility: 'private' })
    expect(assigned(card.id)).toEqual(ids(viewer, explicitViewer))
    expect(memberships(board.id)).toEqual(before)
    expect(access(viewer, board.id).canView).toBe(false)
  })
})

describe('proposals and undo preserve board access', () => {
  let gated: Actor

  beforeEach(async () => {
    gated = (await newAgent('all_writes')).actor
  })

  function pending(): string {
    const rows = t.ctx.db.all<{ id: string }>("SELECT id FROM agent_proposals WHERE status = 'pending' ORDER BY rowid DESC")
    expect(rows.length).toBeGreaterThan(0)
    return rows[0].id
  }

  async function proposals(): Promise<AgentProposal[]> {
    const res = await api(t.app, cookie, '/api/proposals?status=all')
    expect(res.status, res.text).toBe(200)
    return res.data.proposals
  }

  it('approving and undoing assignment and assigned creation never changes access', async () => {
    const before = memberships(board.id)
    const card = createCard(t.ctx, admin, board.list, { title: 'Proposed card' })
    expect(() => addCardMember(t.ctx, gated, card.id, viewer.id)).toThrow()
    const assignId = pending()
    expect(() => createCard(t.ctx, gated, board.list, { title: 'Proposed new card', memberIds: [observer.id, teammate.id] })).toThrow()
    const createId = pending()
    expect(assigned(card.id)).toEqual([])

    const list = await proposals()
    const members = [viewer, observer, teammate].map(memberDto)
    const p1 = list.find((p) => p.id === assignId)!
    const p2 = list.find((p) => p.id === createId)!
    expect(proposalSentence(p1, members)).toBe('Gated Bot wants to assign Vera Viewer to “Proposed card”')
    expect(proposalSentence(p2, members)).toContain('assigned to Owen Observer, Tia Teammate')
    expect(canApproveProposalInline(p1)).toBe(true)
    expect(canApproveProposalInline(p2)).toBe(true)

    await approveProposal(t.ctx, admin, assignId)
    await approveProposal(t.ctx, admin, createId)
    const made = t.ctx.db.get<{ id: string }>("SELECT id FROM cards WHERE title = 'Proposed new card'")!
    expect(assigned(card.id)).toEqual([viewer.id])
    expect(assigned(made.id)).toEqual(ids(observer, teammate))
    expect(memberships(board.id)).toEqual(before)
    expectPrivateReadOnly()

    expect(() => removeCardMember(t.ctx, gated, card.id, viewer.id)).toThrow()
    const removeId = pending()
    const removal = (await proposals()).find((p) => p.id === removeId)!
    expect(proposalSentence(removal, members)).toBe('Gated Bot wants to remove Vera Viewer from “Proposed card”')
    await approveProposal(t.ctx, admin, removeId)
    expect(assigned(card.id)).toEqual([])
    undoProposal(t.ctx, admin, removeId)
    expect(assigned(card.id)).toEqual([viewer.id])
    undoProposal(t.ctx, admin, assignId)
    undoProposal(t.ctx, admin, createId)
    expect(assigned(card.id)).toEqual([])
    expect(memberships(board.id)).toEqual(before)
  })

  it('checks access again when a pending proposal is approved', async () => {
    const card = createCard(t.ctx, admin, board.list, { title: 'Pending access' })
    expect(() => addCardMember(t.ctx, gated, card.id, outsider.id)).toThrow()
    const assignId = pending()
    expect(() => createCard(t.ctx, gated, board.list, { title: 'Pending creation', memberIds: [outsider.id] })).toThrow()
    const createId = pending()
    updateBoard(t.ctx, admin, board.id, { visibility: 'private' })
    const before = memberships(board.id)
    await expect(approveProposal(t.ctx, admin, assignId)).rejects.toThrow(/Oscar Outsider/)
    await expect(approveProposal(t.ctx, admin, createId)).rejects.toThrow(/Oscar Outsider/)
    expect(assigned(card.id)).toEqual([])
    expect(t.ctx.db.get("SELECT id FROM cards WHERE title = 'Pending creation'")).toBeFalsy()
    expect(memberships(board.id)).toEqual(before)
  })

  it('undoing removal or restoring a deleted card does not restore lost access', async () => {
    const card = createCard(t.ctx, admin, priv.list, { title: 'Undo card', memberIds: [teammate.id, viewer.id] })
    addBoardMember(t.ctx, admin, priv.id, boardAdmin.id, 'admin')
    addBoardMember(t.ctx, admin, priv.id, gated.member.id, 'admin')
    expect(() => removeCardMember(t.ctx, gated, card.id, teammate.id)).toThrow()
    const removeId = pending()
    await approveProposal(t.ctx, admin, removeId)
    removeBoardMember(t.ctx, admin, priv.id, teammate.id)
    let before = memberships(priv.id)
    expect(() => undoProposal(t.ctx, admin, removeId)).toThrow(/Tia Teammate/)
    expect(memberships(priv.id)).toEqual(before)

    setCardArchived(t.ctx, admin, card.id, true)
    await expect(deleteCard(t.ctx, gated, card.id)).rejects.toThrow()
    const deleteId = pending()
    await approveProposal(t.ctx, admin, deleteId)
    expect(t.ctx.db.get('SELECT id FROM cards WHERE id = ?', [card.id])).toBeFalsy()
    removeBoardMember(t.ctx, admin, priv.id, viewer.id)
    before = memberships(priv.id)
    undoProposal(t.ctx, admin, deleteId)
    expect(t.ctx.db.get('SELECT id FROM cards WHERE id = ?', [card.id])).toBeTruthy()
    expect(assigned(card.id)).toEqual([viewer.id])
    expect(access(viewer, priv.id).canView).toBe(false)
    expect(memberships(priv.id)).toEqual(before)
  })

  it('restoring checklist items and undoing board removal keep stored assignments', async () => {
    const card = createCard(t.ctx, admin, board.list, { title: 'Checklist', memberIds: [viewer.id] })
    const checklist = createChecklist(t.ctx, admin, card.id, { title: 'Checks' })
    const first = createCheckItem(t.ctx, admin, checklist.id, { text: 'First' })
    updateCheckItem(t.ctx, admin, first.id, { assigneeId: viewer.id })
    const second = createCheckItem(t.ctx, admin, checklist.id, { text: 'Second' })
    updateCheckItem(t.ctx, admin, second.id, { assigneeId: explicitViewer.id })
    const snap1 = deleteCheckItem(t.ctx, admin, first.id)
    const snap2 = deleteCheckItem(t.ctx, admin, second.id)
    updateBoard(t.ctx, admin, board.id, { visibility: 'private' })
    const before = memberships(board.id)
    expect(restoreCheckItem(t.ctx, admin, checklist.id, snap1).assigneeId).toBe(viewer.id)
    expect(restoreCheckItem(t.ctx, admin, checklist.id, snap2).assigneeId).toBe(explicitViewer.id)
    expect(memberships(board.id)).toEqual(before)

    const privateCard = createCard(t.ctx, admin, priv.list, { title: 'Restore member', memberIds: [viewer.id] })
    const payload = { kind: 'remove_board_member', boardId: priv.id, memberId: viewer.id }
    const undo = await applyDeferredWrite(t.ctx, admin, 'agent_change' as any, payload)
    expect(access(viewer, priv.id).canView).toBe(false)
    undoDeferredWrite(t.ctx, admin, 'agent_change', payload, undo, null)
    expect(access(viewer, priv.id).boardRole).toBe('viewer')
    expect(assigned(privateCard.id)).toEqual([viewer.id])

    // A stale saved assignment for a card now on another board is skipped.
    const elsewhere = createCard(t.ctx, admin, board.list, { title: 'Elsewhere' })
    undoDeferredWrite(t.ctx, admin, 'agent_change', payload, { previousBoardRole: 'viewer', removedCardMemberIds: [elsewhere.id] }, null)
    expect(assigned(elsewhere.id)).toEqual([])
  })

  it('names unknown assignees safely and distinguishes duplicate names', () => {
    const base = {
      agentName: 'Atlas Agent', operation: 'agent_change', cardTitle: 'Card', before: null,
      after: { memberName: 'Misleading name' }, summary: '',
      payload: { kind: 'add_card_member', memberId: 'missing' },
    } as unknown as AgentProposal
    expect(proposalSentence(base, [memberDto(viewer)])).toBe('Atlas Agent wants to assign an unknown member to “Card”')
    const twin = { ...memberDto(teammate), displayName: viewer.display_name }
    const p = { ...base, payload: { kind: 'add_card_member', memberId: viewer.id } }
    expect(proposalSentence(p, [memberDto(viewer), twin])).toBe('Atlas Agent wants to assign Vera Viewer (@vera) to “Card”')
  })
})

describe('reviewing memberships created by earlier versions', () => {
  it('finds likely historical grants without changing data', () => {
    const card = createCard(t.ctx, admin, board.list, { title: 'Legacy', memberIds: [viewer.id] })
    const event = t.ctx.db.get<{ created_at: string }>(
      "SELECT created_at FROM activity WHERE card_id = ? AND type = 'card_member_added'", [card.id],
    )!
    // Simulate the membership written by an earlier version.
    t.ctx.db.run("INSERT INTO board_members (board_id, member_id, role, added_at) VALUES (?, ?, 'member', ?)", [board.id, viewer.id, event.created_at])
    const before = [memberships(board.id), memberships(priv.id)]
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const sql = fs.readFileSync(path.join(root, 'docs/card-assignment-audit.sql'), 'utf8')
    const rows = t.ctx.db.all<any>(sql)
    expect(rows[0]).toMatchObject({
      board_id: board.id, member_id: viewer.id, board_role: 'member',
      grants_readonly_user_edit_access: 1, explicit_access_events: 0,
    })
    expect(rows[0].matching_assignment_events).toBeGreaterThan(0)
    expect([memberships(board.id), memberships(priv.id)]).toEqual(before)
    expect(sql.replace(/--.*$/gm, '')).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE)\b/i)
  })

  it('keeps board membership writes limited to explicit board administration, creation, and migration code', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name)
      return entry.isDirectory() ? walk(full) : full.endsWith('.ts') || full.endsWith('.tsx') ? [full] : []
    })
    const writes: Record<string, number> = {}
    for (const file of walk(path.join(root, 'src'))) {
      const source = fs.readFileSync(file, 'utf8')
      const found = source.match(/\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+board_members\b/gi)
      if (found) writes[path.relative(root, file)] = found.length
    }
    expect(writes).toEqual({
      'src/server/db/schema.ts': writes['src/server/db/schema.ts'],
      'src/server/importers/commit.ts': 1,
      'src/server/services/admin.ts': 2,
      'src/server/services/agents.ts': 1,
      'src/server/services/boards.ts': 5,
      'src/server/services/deferredWrites.ts': 4,
    })
  })
})

describe('inactive assignments survive visibility changes', () => {
  function checklistAssignee(cardId: string): string | null {
    return t.ctx.db.get<{ assignee_id: string | null }>(
      'SELECT ci.assignee_id FROM check_items ci JOIN checklists cl ON cl.id = ci.checklist_id WHERE cl.card_id = ?',
      [cardId],
    )?.assignee_id ?? null
  }

  it('keeps card and checklist assignments inactive until visibility returns', async () => {
    const card = createCard(t.ctx, admin, board.list, { title: 'Kept assignment', memberIds: [viewer.id, explicitViewer.id] })
    const checklist = createChecklist(t.ctx, admin, card.id, { title: 'Checks' })
    const item = createCheckItem(t.ctx, admin, checklist.id, { text: 'Own it' })
    updateCheckItem(t.ctx, admin, item.id, { assigneeId: viewer.id })
    const before = memberships(board.id)

    updateBoard(t.ctx, admin, board.id, { visibility: 'private' })
    expect(assigned(card.id)).toEqual(ids(viewer, explicitViewer))
    expect(checklistAssignee(card.id)).toBe(viewer.id)
    expect(access(viewer, board.id).canView).toBe(false)
    expect(memberships(board.id)).toEqual(before)

    const summary = getSnapshot(t.ctx, admin.member, board.id).cards.find((c) => c.id === card.id)!
    expect([...summary.memberIds].sort()).toEqual(ids(viewer, explicitViewer))
    expect(summary.inactiveMemberIds).toEqual([viewer.id])

    const mine = await api(t.app, viewerCookie, '/api/my-work')
    expect(mine.status, mine.text).toBe(200)
    expect(JSON.stringify(mine.data)).not.toContain(card.id)
    const search = await api(t.app, viewerCookie, '/api/search?q=' + encodeURIComponent('Kept assignment'))
    expect(search.status, search.text).toBe(200)
    expect(JSON.stringify(search.data)).not.toContain(card.id)

    addCardMember(t.ctx, admin, card.id, viewer.id)
    expect(assigned(card.id)).toEqual(ids(viewer, explicitViewer))
    expect(() => addCardMember(t.ctx, admin, card.id, outsider.id)).toThrow(/Oscar Outsider/)
    updateCheckItem(t.ctx, admin, item.id, { assigneeId: viewer.id, text: 'Own it still' })
    expect(checklistAssignee(card.id)).toBe(viewer.id)
    expect(() => updateCheckItem(t.ctx, admin, item.id, { assigneeId: outsider.id })).toThrow()

    updateBoard(t.ctx, admin, board.id, { visibility: 'workspace' })
    const back = getSnapshot(t.ctx, admin.member, board.id).cards.find((c) => c.id === card.id)!
    expect([...back.memberIds].sort()).toEqual(ids(viewer, explicitViewer))
    expect(back.inactiveMemberIds ?? []).toEqual([])
    expect(access(viewer, board.id).canView).toBe(true)
    const mineAgain = await api(t.app, viewerCookie, '/api/my-work')
    expect(JSON.stringify(mineAgain.data)).toContain(card.id)
  })

  it('keeps assignments when a private board member is removed and reactivates when they are added back', () => {
    const card = createCard(t.ctx, admin, priv.list, { title: 'Private kept', memberIds: [viewer.id, teammate.id] })
    const checklist = createChecklist(t.ctx, admin, card.id, { title: 'Checks' })
    const item = createCheckItem(t.ctx, admin, checklist.id, { text: 'Private item' })
    updateCheckItem(t.ctx, admin, item.id, { assigneeId: viewer.id })

    removeBoardMember(t.ctx, admin, priv.id, viewer.id)
    expect(assigned(card.id)).toEqual(ids(viewer, teammate))
    expect(checklistAssignee(card.id)).toBe(viewer.id)
    expect(access(viewer, priv.id).canView).toBe(false)
    expect(getSnapshot(t.ctx, admin.member, priv.id).cards.find((c) => c.id === card.id)!.inactiveMemberIds).toEqual([viewer.id])

    removeCardMember(t.ctx, admin, card.id, viewer.id)
    expect(assigned(card.id)).toEqual([teammate.id])
    expect(() => addCardMember(t.ctx, admin, card.id, viewer.id)).toThrow(/Vera Viewer/)

    addBoardMember(t.ctx, admin, priv.id, viewer.id, 'viewer' as Role)
    const kept = createCard(t.ctx, admin, priv.list, { title: 'Will remove again', memberIds: [viewer.id] })
    removeBoardMember(t.ctx, admin, priv.id, viewer.id)
    expect(assigned(kept.id)).toEqual([viewer.id])
    expect(getSnapshot(t.ctx, admin.member, priv.id).cards.find((c) => c.id === kept.id)!.inactiveMemberIds).toEqual([viewer.id])
    addBoardMember(t.ctx, admin, priv.id, viewer.id, 'viewer' as Role)
    expect(access(viewer, priv.id).canView).toBe(true)
    expect(getSnapshot(t.ctx, admin.member, priv.id).cards.find((c) => c.id === kept.id)!.inactiveMemberIds ?? []).toEqual([])
    expect(assigned(kept.id)).toEqual([viewer.id])
  })

  it('does not notify a person whose assignment is inactive', () => {
    const card = createCard(t.ctx, admin, board.list, { title: 'Quiet', memberIds: [viewer.id] })
    updateBoard(t.ctx, admin, board.id, { visibility: 'private' })
    t.ctx.db.run('UPDATE cards SET due_at = ? WHERE id = ?', [new Date(Date.now() - 3600_000).toISOString(), card.id])
    const before = t.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM notifications WHERE member_id = ?', [viewer.id])!.n
    runDueJob(t.ctx)
    const after = t.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM notifications WHERE member_id = ?', [viewer.id])!.n
    expect(after).toBe(before)
  })
})
