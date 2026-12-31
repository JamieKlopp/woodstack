import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { migrate, migrationSource } from '../src/server/db/schema'
import { Db } from '../src/server/db/sqlite'
import { commitBundle, trelloAdapter, undoImportJob } from '../src/server/importers'
import { trelloAttachmentDownloadUrl } from '../src/server/importers/trello'
import { viewPresetLabels } from '../src/shared/viewPresets'
import { api, asUser, json, makeApp } from './helpers'

/** Builds a minimal valid OOXML .xlsx buffer using Node's built-in zlib so we test real .xlsx parsing with zero extra deps. */
function makeMinimalXlsx(sheets: Array<{ name: string; rows: string[][] }>): Uint8Array {
  const crcTable = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[i] = c >>> 0
  }
  const crc32 = (buf: Uint8Array): number => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const colLetter = (n: number): string => {
    let out = ''
    let x = n + 1
    while (x > 0) {
      const rem = (x - 1) % 26
      out = String.fromCharCode(65 + rem) + out
      x = Math.floor((x - 1) / 26)
    }
    return out
  }

  const sharedStrings: string[] = []
  const ssIndex = new Map<string, number>()
  const intern = (s: string): number => {
    let idx = ssIndex.get(s)
    if (idx === undefined) {
      idx = sharedStrings.length
      sharedStrings.push(s)
      ssIndex.set(s, idx)
    }
    return idx
  }

  const entries: Array<{ name: string; data: Uint8Array }> = []
  const enc = new TextEncoder()

  const workbookSheetsXml: string[] = []
  const relsXml: string[] = []
  sheets.forEach((sheet, sIdx) => {
    const num = sIdx + 1
    workbookSheetsXml.push('<sheet name="' + esc(sheet.name) + '" sheetId="' + num + '" r:id="rId' + num + '"/>')
    relsXml.push(
      '<Relationship Id="rId' +
        num +
        '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' +
        num +
        '.xml"/>',
    )
    const rowXml = sheet.rows
      .map((row, rIdx) => {
        const cells = row
          .map((val, cIdx) => {
            if (!val) return ''
            const ref = colLetter(cIdx) + (rIdx + 1)
            const idx = intern(val)
            return '<c r="' + ref + '" t="s"><v>' + idx + '</v></c>'
          })
          .filter(Boolean)
          .join('')
        return '<row r="' + (rIdx + 1) + '">' + cells + '</row>'
      })
      .join('')
    entries.push({
      name: 'xl/worksheets/sheet' + num + '.xml',
      data: enc.encode('<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData>' + rowXml + '</sheetData></worksheet>'),
    })
  })

  entries.push({
    name: 'xl/sharedStrings.xml',
    data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8"?><sst>' +
        sharedStrings.map((s) => '<si><t>' + esc(s) + '</t></si>').join('') +
        '</sst>',
    ),
  })
  entries.push({
    name: 'xl/workbook.xml',
    data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
        workbookSheetsXml.join('') +
        '</sheets></workbook>',
    ),
  })
  entries.push({
    name: 'xl/_rels/workbook.xml.rels',
    data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8"?><Relationships>' + relsXml.join('') + '</Relationships>',
    ),
  })

  // Pack ZIP with deflate
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0

  for (const e of entries) {
    const nameBytes = enc.encode(e.name)
    const compressed = new Uint8Array(deflateRawSync(e.data))
    const crc = crc32(e.data)

    const lh = new Uint8Array(30 + nameBytes.length)
    const dv = new DataView(lh.buffer)
    dv.setUint32(0, 0x04034b50, true)
    dv.setUint16(4, 20, true)
    dv.setUint16(8, 8, true) // deflate
    dv.setUint32(14, crc, true)
    dv.setUint32(18, compressed.length, true)
    dv.setUint32(22, e.data.length, true)
    dv.setUint16(26, nameBytes.length, true)
    lh.set(nameBytes, 30)

    const cd = new Uint8Array(46 + nameBytes.length)
    const cdv = new DataView(cd.buffer)
    cdv.setUint32(0, 0x02014b50, true)
    cdv.setUint16(4, 20, true)
    cdv.setUint16(6, 20, true)
    cdv.setUint16(10, 8, true)
    cdv.setUint32(16, crc, true)
    cdv.setUint32(20, compressed.length, true)
    cdv.setUint32(24, e.data.length, true)
    cdv.setUint16(28, nameBytes.length, true)
    cdv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)

    localParts.push(lh, compressed)
    centralParts.push(cd)
    offset += lh.length + compressed.length
  }

  const cdSize = centralParts.reduce((n, p) => n + p.length, 0)
  const eocd = new Uint8Array(22)
  const edv = new DataView(eocd.buffer)
  edv.setUint32(0, 0x06054b50, true)
  edv.setUint16(8, entries.length, true)
  edv.setUint16(10, entries.length, true)
  edv.setUint32(12, cdSize, true)
  edv.setUint32(16, offset, true)

  const total = offset + cdSize + eocd.length
  const out = new Uint8Array(total)
  let pos = 0
  for (const p of [...localParts, ...centralParts, eocd]) {
    out.set(p, pos)
    pos += p.length
  }
  return out
}

describe('Phase 1 Competitor Importers, Custom Fields, View Presets & Migration 18', () => {
  it('applies migration 18 cleanly on top of v17 databases', () => {
    const db = new Db(':memory:')
    try {
      for (let v = 0; v < 17; v++) db.exec(migrationSource(v))
      db.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
      db.exec('INSERT INTO schema_version (version) VALUES (17)')
      expect(migrate(db)).toBe(31)
      expect(db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(31)
      const tables = db
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map((r) => r.name)
      expect(tables).toContain('custom_field_defs')
      expect(tables).toContain('card_custom_values')
      expect(tables).toContain('import_jobs')
      const cols = db.all<{ name: string }>('PRAGMA table_info(boards)').map((r) => r.name)
      expect(cols).toContain('default_view')
      expect(cols).toContain('view_preset')
      expect(cols).toContain('import_job_id')
    } finally {
      db.close()
    }
  })

  it('imports Asana CSV with sections, subtasks, assignees, dates, tags, dependencies, and custom fields', async () => {
    const t = makeApp()
    try {
      const cookie = await asUser(t.app, t.password, 'Avery Admin', 'avery')
      const asanaCsv = [
        'Task ID,Created At,Completed At,Last Modified,Name,Section/Column,Assignee,Assignee Email,Start Date,Due Date,Tags,Notes,Projects,Parent Task,Blocked By (Dependencies),Priority,Budget',
        '101,2026-01-01,2026-01-05,2026-01-05,Kickoff spec,Backlog,Sam Rivera,sam@example.com,2026-01-02,2026-01-05,"design,mvp",Write initial spec,Q1 Launch,,,High,1500',
        '102,2026-01-02,,2026-01-06,Build API,In Progress,Avery Admin,avery@example.com,2026-01-06,2026-01-12,backend,Implement endpoints,Q1 Launch,,Kickoff spec,Medium,4000',
        '103,2026-01-03,,2026-01-06,Write unit tests,In Progress,Sam Rivera,sam@example.com,2026-01-09,2026-01-11,qa,Cover edge cases,Q1 Launch,Build API,,Low,500',
      ].join('\n')

      const prev = await api(t.app, cookie, '/api/import/v2/preview', json({
        source: 'asana',
        filename: 'q1-launch.csv',
        content: asanaCsv,
      }))
      expect(prev.status).toBe(200)
      expect(prev.data.sourceKind).toBe('asana')
      expect(prev.data.totals.lists).toBe(2)
      expect(prev.data.totals.cards).toBe(3)
      expect(prev.data.totals.subtasks).toBe(1)
      expect(prev.data.totals.dependencies).toBe(1)
      expect(prev.data.totals.customFields).toBe(2)

      const commit = await api(t.app, cookie, '/api/import/v2/commit', json({
        source: 'asana',
        filename: 'q1-launch.csv',
        content: asanaCsv,
      }))
      expect(commit.status).toBe(201)
      expect(commit.data.counts.subtasks).toBe(1)
      expect(commit.data.counts.dependencies).toBe(1)
      expect(commit.data.counts.customFields).toBe(2)
      expect(commit.data.counts.membersCreated).toBe(1) // Sam Rivera created; Avery matched

      const boardId = commit.data.boards[0].boardId
      const snap = await api(t.app, cookie, '/api/boards/' + boardId)
      expect(snap.data.board.title).toBe('Q1 Launch')
      expect(snap.data.board.viewPreset).toBe('asana')
      expect(snap.data.lists.map((l: { title: string }) => l.title)).toEqual(['Backlog', 'In Progress'])
      expect(snap.data.dependencies).toHaveLength(1)
      expect(snap.data.customFields).toHaveLength(2)

      const buildApi = snap.data.cards.find((c: { title: string }) => c.title === 'Build API')
      const unitTests = snap.data.cards.find((c: { title: string }) => c.title === 'Write unit tests')
      expect(unitTests.parentCardId).toBe(buildApi.id)

      const budgetField = snap.data.customFields.find((f: { name: string }) => f.name === 'Budget')
      expect(budgetField.fieldType).toBe('number')
      expect(buildApi.customValues[budgetField.id]).toBe(4000)

      // Audit log recorded import_committed
      const audit = await api(t.app, cookie, '/api/admin/audit')
      expect(audit.data.entries.some((e: { action: string }) => e.action === 'import_committed')).toBe(true)
    } finally {
      t.cleanup()
    }
  })

  it('imports Monday.com CSV and XLSX exports with groups, items, subitems, timeline, status, dependencies, updates, and table defaultView', async () => {
    const t = makeApp()
    try {
      const cookie = await asUser(t.app, t.password, 'Avery Admin', 'avery')

      // 1. Monday XLSX (grouped layout)
      const xlsxBytes = makeMinimalXlsx([
        {
          name: 'Product Roadmap',
          rows: [
            ['Product Roadmap'],
            ['Q1 Initiatives'],
            ['Name', 'Person', 'Status', 'Timeline', 'Dependency', 'Updates', 'Subitems', 'Score'],
            ['Launch Docs', 'Jordan Lee', 'Done', '2026-02-01 - 2026-02-10', '', 'Initial draft ready | Reviewed by team', 'Publish API guide, Add examples', '95'],
            ['Ship Importers', 'Avery Admin', 'Working on it', '2026-02-11 - 2026-02-20', 'Launch Docs', 'In progress', '', '88'],
            ['Q2 Initiatives'],
            ['Name', 'Person', 'Status', 'Timeline', 'Dependency', 'Updates', 'Subitems', 'Score'],
            ['Enterprise SSO', 'Jordan Lee', 'Stuck', '2026-04-01 - 2026-04-30', 'Ship Importers', 'Waiting on IdP', '', '70'],
          ],
        },
      ])

      const commitXlsx = await api(t.app, cookie, '/api/import/v2/commit', json({
        source: 'monday',
        filename: 'roadmap.xlsx',
        contentBase64: Buffer.from(xlsxBytes).toString('base64'),
      }))
      expect(commitXlsx.status).toBe(201)
      expect(commitXlsx.data.boards[0].viewPreset).toBe('monday')
      expect(commitXlsx.data.boards[0].defaultView).toBe('table')
      expect(commitXlsx.data.counts.lists).toBe(2)
      expect(commitXlsx.data.counts.cards).toBe(5) // 3 items + 2 subitems
      expect(commitXlsx.data.counts.subtasks).toBe(2)
      expect(commitXlsx.data.counts.dependencies).toBe(2)
      expect(commitXlsx.data.counts.comments).toBe(4) // 2 + 1 + 1

      const snap = await api(t.app, cookie, '/api/boards/' + commitXlsx.data.boards[0].boardId)
      expect(snap.data.board.defaultView).toBe('table')
      expect(snap.data.board.viewPreset).toBe('monday')
      expect(snap.data.lists.map((l: { title: string }) => l.title)).toEqual(['Q1 Initiatives', 'Q2 Initiatives'])
      const docs = snap.data.cards.find((c: { title: string }) => c.title === 'Launch Docs')
      expect(docs.startAt).toContain('2026-02-01')
      expect(docs.dueAt).toContain('2026-02-10')
      expect(docs.dueComplete).toBe(true)
      const sub = snap.data.cards.find((c: { title: string }) => c.title === 'Publish API guide')
      expect(sub.parentCardId).toBe(docs.id)

      // 2. Monday flat CSV
      const mondayCsv = [
        'Group,Name,Person,Status,Date,Budget',
        'Sprint 1,Wire UI,Avery Admin,Working on it,2026-03-10,1200',
        'Sprint 1,QA Pass,Avery Admin,Done,2026-03-12,800',
      ].join('\n')
      const commitCsv = await api(t.app, cookie, '/api/import/v2/commit', json({
        source: 'monday',
        filename: 'sprint.csv',
        content: mondayCsv,
      }))
      expect(commitCsv.status).toBe(201)
      expect(commitCsv.data.counts.cards).toBe(2)
      expect(commitCsv.data.counts.lists).toBe(1)
    } finally {
      t.cleanup()
    }
  })

  it('supports Trello API multi-board listing, attachment download + fallback, and undo cleanup', async () => {
    const t = makeApp()
    try {
      const cookie = await asUser(t.app, t.password, 'Avery Admin', 'avery')
      const actorMember = t.ctx.db.get<any>("SELECT * FROM members WHERE username = 'avery'")
      const actor = { member: actorMember, clientId: null }

      const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const mockFetch = (async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/members/me/boards')) {
          return new Response(
            JSON.stringify([
              { id: 'tb1', name: 'Alpha Board', desc: '', closed: false, url: 'https://trello.com/b/tb1' },
              { id: 'tb2', name: 'Beta Board', desc: '', closed: false, url: 'https://trello.com/b/tb2' },
            ]),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.includes('/boards/tb1')) {
          return new Response(
            JSON.stringify({
              id: 'tb1',
              name: 'Alpha Board',
              lists: [{ id: 'l1', name: 'To Do', pos: 1, closed: false }],
              customFields: [
                {
                  id: 'cf_tier',
                  name: 'Tier',
                  type: 'list',
                  options: [{ id: 'opt1', value: { text: 'Enterprise' } }],
                },
              ],
              cards: [
                {
                  id: 'c1',
                  name: 'Card with upload',
                  idList: 'l1',
                  pos: 1,
                  closed: false,
                  idMembers: [],
                  idLabels: [],
                  customFieldItems: [{ idCustomField: 'cf_tier', idValue: 'opt1' }],
                  attachments: [
                    { id: 'a1', name: 'spec.png', url: 'https://trello.com/files/spec.png', mimeType: 'image/png', bytes: fakePng.length, isUpload: true },
                    { id: 'a2', name: 'broken.pdf', url: 'https://trello.com/files/broken.pdf', mimeType: 'application/pdf', bytes: 100, isUpload: true },
                  ],
                },
              ],
              labels: [],
              members: [],
              checklists: [],
              actions: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.includes('/boards/tb2')) {
          return new Response(
            JSON.stringify({
              id: 'tb2',
              name: 'Beta Board',
              lists: [{ id: 'l2', name: 'Done', pos: 1, closed: false }],
              cards: [{ id: 'c2', name: 'Second board card', idList: 'l2', pos: 1, closed: false, idMembers: [], idLabels: [], attachments: [] }],
              labels: [],
              members: [],
              checklists: [],
              actions: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.includes('spec.png')) {
          return new Response(fakePng, { status: 200, headers: { 'content-type': 'image/png' } })
        }
        return new Response('Not found', { status: 404 })
      }) as typeof fetch

      const listed = await trelloAdapter.listSources!({ apiKey: 'secret-key', apiToken: 'secret-token', fetchImpl: mockFetch })
      expect(listed).toHaveLength(2)

      const bundle = await trelloAdapter.fetch!({
        apiKey: 'secret-key',
        apiToken: 'secret-token',
        boardIds: ['tb1', 'tb2'],
        downloadAttachments: true,
        maxUploadMb: 10,
        fetchImpl: mockFetch,
      })
      expect(bundle.boards).toHaveLength(2)
      expect(bundle.warnings.some((w) => w.includes('broken.pdf'))).toBe(true)
      // Ensure credentials never appear in warnings
      expect(bundle.warnings.join(' ')).not.toContain('secret-key')
      expect(bundle.warnings.join(' ')).not.toContain('secret-token')

      const res = await commitBundle(t.ctx, actor, bundle)
      expect(res.boards).toHaveLength(2)
      expect(res.counts.customFields).toBe(1)
      expect(res.counts.customValues).toBe(1)

      // Downloaded attachment is stored locally (external: false); failed one stayed external link
      const snap1 = await api(t.app, cookie, '/api/boards/' + res.boards[0].boardId)
      const card1 = snap1.data.cards[0]
      const detail = await api(t.app, cookie, '/api/cards/' + card1.id)
      const localAtt = detail.data.attachments.find((a: { name: string }) => a.name === 'spec.png')
      const extAtt = detail.data.attachments.find((a: { name: string }) => a.name === 'broken.pdf')
      expect(localAtt.external).toBe(false)
      expect(extAtt.external).toBe(true)

      // Undo cleans up both boards and storage
      const undone = await undoImportJob(t.ctx, actor, res.jobId)
      expect(undone.status).toBe('rolled_back')
      expect(undone.deletedBoards).toBe(2)
    } finally {
      t.cleanup()
    }
  })

  it('rewrites Trello attachment URLs to api.trello.com, extracts image dimensions, and restores card covers', async () => {
    expect(
      trelloAttachmentDownloadUrl('https://trello.com/1/cards/c1/attachments/a1/download/image.png'),
    ).toBe('https://api.trello.com/1/cards/c1/attachments/a1/download/image.png')
    expect(
      trelloAttachmentDownloadUrl('https://www.trello.com/1/cards/c1/attachments/a1/download/photo.jpg'),
    ).toBe('https://api.trello.com/1/cards/c1/attachments/a1/download/photo.jpg')
    expect(trelloAttachmentDownloadUrl('https://cdn.example.com/file.png')).toBe('https://cdn.example.com/file.png')

    const t = makeApp()
    try {
      const cookie = await asUser(t.app, t.password, 'Jamie Admin', 'jamie')
      const actorMember = t.ctx.db.get<any>("SELECT * FROM members WHERE username = 'jamie'")
      const actor = { member: actorMember, clientId: null }

      // Minimal valid 24-byte PNG header with 320x180 IHDR dimensions
      const pngBytes = new Uint8Array(24)
      pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 0)
      const dv = new DataView(pngBytes.buffer)
      dv.setUint32(16, 320)
      dv.setUint32(20, 180)

      const requestedUrls: string[] = []
      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        requestedUrls.push(url)
        if (url.includes('/boards/tb_img')) {
          return new Response(
            JSON.stringify({
              id: 'tb_img',
              name: 'Mockup Build',
              lists: [{ id: 'l1', name: 'Design', pos: 1, closed: false }],
              cards: [
                {
                  id: 'c1',
                  name: 'Hero Mockup',
                  idList: 'l1',
                  pos: 1,
                  closed: false,
                  idAttachmentCover: 'a_cover',
                  idMembers: [],
                  idLabels: [],
                  attachments: [
                    {
                      id: 'a_cover',
                      name: 'mockup.png',
                      url: 'https://trello.com/1/cards/c1/attachments/a_cover/download/mockup.png',
                      mimeType: 'application/octet-stream',
                      bytes: pngBytes.length,
                      isUpload: true,
                    },
                  ],
                },
              ],
              labels: [],
              members: [],
              checklists: [],
              actions: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        // Reject trello.com/1/ download URLs just like Atlassian's real API does; accept api.trello.com/1/ with OAuth header
        if (url === 'https://api.trello.com/1/cards/c1/attachments/a_cover/download/mockup.png') {
          const auth = new Headers(init?.headers).get('authorization') ?? ''
          if (!auth.includes('oauth_consumer_key="k1"') || !auth.includes('oauth_token="t1"')) {
            return new Response('Unauthorized', { status: 401 })
          }
          return new Response(pngBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
        }
        return new Response('Unauthorized', { status: 401 })
      }) as typeof fetch

      const bundle = await trelloAdapter.fetch!({
        apiKey: 'k1',
        apiToken: 't1',
        boardIds: ['tb_img'],
        downloadAttachments: true,
        fetchImpl: mockFetch,
      })
      expect(requestedUrls).toContain('https://api.trello.com/1/cards/c1/attachments/a_cover/download/mockup.png')
      expect(bundle.warnings).toEqual([])

      const res = await commitBundle(t.ctx, actor, bundle)
      const snap = await api(t.app, cookie, '/api/boards/' + res.boards[0].boardId)
      const card = snap.data.cards[0]
      expect(card.cover).not.toBeNull()
      expect(card.cover.width).toBe(320)
      expect(card.cover.height).toBe(180)
      expect(card.cover.url).toMatch(/^files\/at_.*\/thumb$/)

      const detail = await api(t.app, cookie, '/api/cards/' + card.id)
      const att = detail.data.attachments[0]
      expect(att.external).toBe(false)
      expect(att.mimeType).toBe('image/png')
      expect(att.width).toBe(320)
      expect(att.height).toBe(180)
    } finally {
      t.cleanup()
    }
  })

  it('enforces admin RBAC when creating new members, supports custom fields CRUD, view presets, and import undo conflict protection', async () => {
    const t = makeApp()
    try {
      const adminCookie = await asUser(t.app, t.password, 'Avery Admin', 'avery')
      const memberCookie = await asUser(t.app, t.password, 'Casey Member', 'casey')

      const csvWithNewPerson = [
        'Task ID,Name,Section/Column,Assignee,Assignee Email',
        '1,Task A,To Do,Brand New Person,newperson@example.com',
      ].join('\n')

      // Non-admin cannot create new members during import
      const blocked = await api(t.app, memberCookie, '/api/import/v2/commit', json({
        source: 'asana',
        filename: 'team.csv',
        content: csvWithNewPerson,
      }))
      expect(blocked.status).toBe(403)

      // Non-admin CAN import when choosing 'skip' for new people
      const preview = await api(t.app, memberCookie, '/api/import/v2/preview', json({
        source: 'asana',
        filename: 'team.csv',
        content: csvWithNewPerson,
      }))
      const personId = preview.data.members[0].sourceId
      const allowed = await api(t.app, memberCookie, '/api/import/v2/commit', json({
        source: 'asana',
        filename: 'team.csv',
        content: csvWithNewPerson,
        members: { [personId]: 'skip' },
      }))
      expect(allowed.status).toBe(201)

      // Admin imports with new member creation and then tests undo
      const adminImport = await api(t.app, adminCookie, '/api/import/v2/commit', json({
        source: 'asana',
        filename: 'admin-team.csv',
        content: csvWithNewPerson,
      }))
      expect(adminImport.status).toBe(201)
      expect(adminImport.data.counts.membersCreated).toBe(1)

      const jobs = await api(t.app, adminCookie, '/api/import/jobs')
      expect(jobs.status).toBe(200)
      expect(jobs.data.jobs.some((j: { id: string; canUndo: boolean }) => j.id === adminImport.data.jobId && j.canUndo)).toBe(true)

      // Undo unedited admin import -> deletes board AND placeholder member
      const undoOk = await api(t.app, adminCookie, '/api/import/jobs/' + adminImport.data.jobId + '/undo', { method: 'POST' })
      expect(undoOk.status).toBe(200)
      expect(undoOk.data.deletedBoards).toBe(1)
      expect(undoOk.data.deletedMembers).toBe(1)

      // Custom fields CRUD + card values + view presets on member's imported board
      const boardId = allowed.data.boards[0].boardId
      const cfCreate = await api(t.app, adminCookie, '/api/boards/' + boardId + '/custom-fields', json({
        name: 'Customer Tier',
        fieldType: 'select',
        options: ['Free', 'Pro', 'Enterprise'],
      }))
      expect(cfCreate.status).toBe(201)
      const cfId = cfCreate.data.id

      const cfPatch = await api(t.app, adminCookie, '/api/custom-fields/' + cfId, { ...json({ name: 'Account Tier' }), method: 'PATCH' })
      expect(cfPatch.status).toBe(200)
      expect(cfPatch.data.name).toBe('Account Tier')

      const snap = await api(t.app, adminCookie, '/api/boards/' + boardId)
      const cardId = snap.data.cards[0].id

      const setVal = await api(t.app, adminCookie, '/api/cards/' + cardId + '/custom-fields/' + cfId, { ...json({ value: 'Enterprise' }), method: 'PUT' })
      expect(setVal.status).toBe(200)
      expect(setVal.data.customValues[cfId]).toBe('Enterprise')

      // Updating view preset & defaultView on board
      const patchBoard = await api(t.app, adminCookie, '/api/boards/' + boardId, { ...json({ defaultView: 'table', viewPreset: 'monday' }), method: 'PATCH' })
      expect(patchBoard.status).toBe(200)
      expect(patchBoard.data.defaultView).toBe('table')
      expect(patchBoard.data.viewPreset).toBe('monday')
      expect(viewPresetLabels('monday').listPlural).toBe('Groups')
      expect(viewPresetLabels('asana').cardPlural).toBe('Tasks')
      expect(viewPresetLabels('trello').listPlural).toBe('Lists')

      // Because we edited the board/card after import, undo must now refuse with 409 Conflict
      // (Bump clock slightly or note card/board updated_at was modified — let's verify!)
      const undoBlocked = await api(t.app, adminCookie, '/api/import/jobs/' + allowed.data.jobId + '/undo', { method: 'POST' })
      expect(undoBlocked.status).toBe(409)

      // Delete custom field
      const cfDel = await api(t.app, adminCookie, '/api/custom-fields/' + cfId, { method: 'DELETE' })
      expect(cfDel.status).toBe(200)
    } finally {
      t.cleanup()
    }
  })
})
