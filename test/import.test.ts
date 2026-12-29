import { describe, expect, it } from 'vitest'
import { api, asUser, json, makeApp } from './helpers'

const exportedAt = '2024-03-02T15:04:05.000Z'

function sampleExport() {
  return {
    id: 'board-source-1',
    name: 'Imported Sample Program',
    desc: 'Brought across from an export.',
    shortLink: 'abc123',
    url: 'https://example.com/boards/abc123',
    prefs: { permissionLevel: 'private' },
    labelNames: { yellow: '' },
    lists: [
      { id: 'l1', name: 'Assumptions and Requirements', closed: false, pos: 1 },
      { id: 'l2', name: 'Colleteral', closed: false, pos: 2 },
      { id: 'l3', name: 'To Do', closed: false, pos: 3 },
      { id: 'l4', name: 'Done', closed: true, pos: 4 },
    ],
    cards: [
      {
        id: 'c1',
        name: 'Sketch the cabin latch',
        desc: 'Ask @alex to check the clearance.',
        closed: false,
        idList: 'l1',
        pos: 10,
        due: '2024-04-01T17:00:00.000Z',
        dueComplete: false,
        start: '2024-03-20T17:00:00.000Z',
        idShort: 7,
        shortLink: 'card1',
        idMembers: ['m2'],
        idLabels: ['lb1'],
        dateLastActivity: exportedAt,
        attachments: [
          { id: 'a1', name: 'latch.png', url: 'https://example.com/files/latch.png', bytes: 1200, mimeType: 'image/png', date: exportedAt, isUpload: true },
        ],
        cover: { idAttachment: 'a1' },
        labels: [{ id: 'lb1', name: '', color: 'yellow' }],
      },
      {
        id: 'c2',
        name: 'Parked idea',
        desc: '',
        closed: true,
        idList: 'l3',
        pos: 20,
        due: null,
        dueComplete: true,
        idMembers: [],
        idLabels: [],
        dateLastActivity: exportedAt,
        attachments: [{ id: 'a2', name: 'Spec', url: 'https://example.com/spec', isUpload: false }],
      },
    ],
    checklists: [
      {
        id: 'cl1',
        name: 'Latch checks',
        idCard: 'c1',
        pos: 1,
        checkItems: [
          { id: 'i1', name: 'Closed-door clearance', state: 'complete', pos: 1 },
          { id: 'i2', name: 'Spring size', state: 'incomplete', pos: 2 },
        ],
      },
    ],
    labels: [{ id: 'lb1', name: '', color: 'yellow' }],
    members: [
      { id: 'm1', fullName: 'Avery Chen', username: 'avery' },
      { id: 'm2', fullName: 'Riley Okonkwo', username: 'riley' },
    ],
    memberships: [
      { idMember: 'm1', memberType: 'admin' },
      { idMember: 'm2', memberType: 'normal' },
    ],
    actions: [
      {
        id: 'act1',
        type: 'createCard',
        date: '2024-03-01T12:00:00.000Z',
        data: { card: { id: 'c1', name: 'Sketch the cabin latch' }, list: { id: 'l1', name: 'Assumptions and Requirements' } },
        memberCreator: { id: 'm1', fullName: 'Avery Chen', username: 'avery' },
      },
      {
        id: 'act2',
        type: 'commentCard',
        date: '2024-03-02T12:00:00.000Z',
        data: { text: 'Ship the photo @riley', card: { id: 'c1' } },
        memberCreator: { id: 'm1', fullName: 'Avery Chen', username: 'avery' },
      },
      {
        id: 'act3',
        type: 'updateCard',
        date: '2024-03-02T13:00:00.000Z',
        data: {
          card: { id: 'c1', name: 'Sketch the cabin latch' },
          listBefore: { id: 'l3', name: 'To Do' },
          listAfter: { id: 'l1', name: 'Assumptions and Requirements' },
          old: { idList: 'l3' },
        },
        memberCreator: { id: 'm2', fullName: 'Riley Okonkwo', username: 'riley' },
      },
    ],
    customFields: [{ id: 'cf1', name: 'Cost' }],
  }
}

describe('board export import', () => {
  it('previews and imports lists, cards, checklists, comments, labels, members, and attachment metadata', async () => {
    const t = makeApp()
    try {
      const cookie = await asUser(t.app, t.password, 'Avery Chen', 'avery')
      const preview = await api(t.app, cookie, '/api/import/preview', json(sampleExport()))
      expect(preview.status).toBe(200)
      expect(preview.data.boardName).toBe('Imported Sample Program')
      expect(preview.data.cards).toBe(2)
      expect(preview.data.archivedCards).toBe(1)
      expect(preview.data.checkItems).toBe(2)
      expect(preview.data.comments).toBe(1)
      expect(preview.data.attachments).toBe(2)
      expect(preview.data.suggestedVisibility).toBe('private')
      expect(preview.data.warnings.some((w: string) => w.includes('custom fields'))).toBe(true)
      const riley = preview.data.members.find((m: { username: string }) => m.username === 'riley')
      expect(riley.suggestedMemberId).toBeNull()

      const imported = await api(t.app, cookie, '/api/import', json({
        export: sampleExport(),
        visibility: 'workspace',
        members: { m1: 'create', m2: 'create' },
      }))
      expect(imported.status).toBe(201)
      expect(imported.data.counts.cards).toBe(2)
      expect(imported.data.counts.comments).toBe(1)
      expect(imported.data.counts.attachments).toBe(2)
      expect(imported.data.counts.checkItems).toBe(2)
      expect(imported.data.counts.membersCreated).toBe(1)

      const snap = await api(t.app, cookie, `/api/boards/${imported.data.boardId}`)
      expect(snap.data.board.visibility).toBe('workspace')
      expect(snap.data.lists.map((l: { title: string }) => l.title)).toEqual(['Assumptions and Requirements', 'Colleteral', 'To Do'])
      const card = snap.data.cards.find((c: { title: string }) => c.title === 'Sketch the cabin latch')
      expect(card.number).toBe(7)
      expect(card.dueAt).toBe('2024-04-01T17:00:00.000Z')
      expect(card.startAt).toBe('2024-03-20T17:00:00.000Z')
      expect(card.labelIds).toHaveLength(1)
      expect(card.counts.checkItems).toBe(2)
      expect(card.counts.checkItemsChecked).toBe(1)
      expect(card.counts.comments).toBe(1)
      expect(card.counts.attachments).toBe(1)
      expect(card.createdAt).toBe('2024-03-01T12:00:00.000Z')

      const detail = await api(t.app, cookie, `/api/cards/${card.id}`)
      expect(detail.data.comments[0].body).toContain('@riley')
      expect(detail.data.comments[0].createdAt).toBe('2024-03-02T12:00:00.000Z')
      expect(detail.data.attachments[0].external).toBe(true)
      expect(detail.data.attachments[0].url).toBe('https://example.com/files/latch.png')
      expect(detail.data.checklists[0].items.map((i: { text: string; checked: boolean }) => [i.text, i.checked])).toEqual([
        ['Closed-door clearance', true],
        ['Spring size', false],
      ])
      const rileyMember = t.ctx.db.get<{ id: string }>("SELECT id FROM members WHERE username = 'riley'")!
      expect(card.memberIds).toContain(rileyMember.id)
      expect(snap.data.members.some((m: { memberId: string }) => m.memberId === rileyMember.id)).toBe(false)

      const archived = await api(t.app, cookie, `/api/boards/${imported.data.boardId}/archive-items`)
      expect(archived.data.cards.map((row: { card: { title: string } }) => row.card.title)).toContain('Parked idea')
      expect(archived.data.lists.map((row: { list: { title: string } }) => row.list.title)).toContain('Done')

      const again = await api(t.app, cookie, '/api/import/preview', json(sampleExport()))
      expect(again.data.previouslyImported.boardId).toBe(imported.data.boardId)

      const garbage = await api(t.app, cookie, '/api/import/preview', json({ hello: 'no' }))
      expect(garbage.status).toBe(400)
    } finally {
      t.cleanup()
    }
  })
})
