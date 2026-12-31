import { canAssignMember } from '../services/assignments'
import { assertTokenWorkspaceWideAllowed } from '../services/tokenScope'
import path from 'node:path'
import type { Ctx } from '../context'
import type {
  BoardDefaultView,
  BoardViewPreset,
  ImportJobSummary,
  ImportV2BoardPreview,
  ImportV2Preview,
  ImportV2Result,
  Visibility,
} from '../../shared/types'
import { isBoardDefaultView, isBoardViewPreset } from '../../shared/viewPresets'
import { IMAGE_MIME, imageSize, sniffImageType } from '../util/imageSize'
import { isImageMime } from '../services/dto'
import { badRequest, conflict, forbidden, notFound } from '../util/errors'
import { newId } from '../util/ids'
import { logActivity } from '../services/activity'
import { audit } from '../services/admin'
import { createMember, findMemberByUsername, getMember, listMembers } from '../services/members'
import { accessFor } from '../services/permissions'
import type { Actor, BoardRow, ImportJobRow, MemberRow } from '../services/rows'
import type { CommitBundleOptions, ImportBundleMember, WaypointImportBundle } from './types'

type Raw = Record<string, unknown>

function isObj(v: unknown): v is Raw {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}
function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}
function time(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return null
  const t = Date.parse(v)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}
function clip(v: string, max: number): string {
  return v.replace(/\s+/g, ' ').trim().slice(0, max)
}

function suggestMember(existing: MemberRow[], m: ImportBundleMember): MemberRow | undefined {
  return (
    existing.find((e) => e.source_id && e.source_id === m.sourceId) ??
    (m.email ? existing.find((e) => e.email && e.email.toLowerCase() === m.email!.toLowerCase()) : undefined) ??
    existing.find((e) => e.username === m.username) ??
    existing.find((e) => e.display_name.toLowerCase() === m.fullName.toLowerCase())
  )
}

export function previewBundle(ctx: Ctx, actor: Actor, bundle: WaypointImportBundle): ImportV2Preview {
  const existing = listMembers(ctx, { includeDeactivated: true })
  const boards: ImportV2BoardPreview[] = bundle.boards.map((b) => {
    const previous = b.sourceId
      ? ctx.db.get<{ id: string; title: string }>(
          'SELECT id, title FROM boards WHERE workspace_id = ? AND source_id = ? ORDER BY created_at DESC LIMIT 1',
          [ctx.workspaceId, b.sourceId],
        )
      : undefined
    let previouslyImported: { boardId: string; title: string } | null = null
    if (previous) {
      const row = ctx.db.get<BoardRow>('SELECT * FROM boards WHERE id = ?', [previous.id])
      if (row && accessFor(ctx, actor.member, row).canView) previouslyImported = { boardId: previous.id, title: previous.title }
      else previouslyImported = { boardId: '', title: 'a board you cannot open' }
    }
    return {
      sourceId: b.sourceId,
      boardName: b.name,
      lists: b.lists.length,
      archivedLists: b.lists.filter((l) => l.closed).length,
      cards: b.cards.length,
      subtasks: b.cards.filter((c) => !!c.parentCardSourceId).length,
      archivedCards: b.cards.filter((c) => c.closed).length,
      checklists: b.checklists.length,
      checkItems: b.checklists.reduce((n, cl) => n + cl.items.length, 0),
      comments: b.comments.length,
      attachments: b.cards.reduce((n, c) => n + c.attachments.length, 0),
      labels: b.labels.length,
      dependencies: b.dependencies.length,
      customFields: b.customFields.map((cf) => ({
        sourceId: cf.sourceId,
        name: cf.name,
        fieldType: cf.fieldType,
        options: cf.options ?? [],
      })),
      suggestedVisibility: b.suggestedVisibility,
      defaultView: b.defaultView ?? null,
      viewPreset: b.viewPreset ?? null,
      previouslyImported,
    }
  })

  const totals = {
    boards: boards.length,
    lists: boards.reduce((n, b) => n + b.lists, 0),
    cards: boards.reduce((n, b) => n + b.cards, 0),
    subtasks: boards.reduce((n, b) => n + b.subtasks, 0),
    checklists: boards.reduce((n, b) => n + b.checklists, 0),
    checkItems: boards.reduce((n, b) => n + b.checkItems, 0),
    comments: boards.reduce((n, b) => n + b.comments, 0),
    attachments: boards.reduce((n, b) => n + b.attachments, 0),
    labels: boards.reduce((n, b) => n + b.labels, 0),
    dependencies: boards.reduce((n, b) => n + b.dependencies, 0),
    customFields: boards.reduce((n, b) => n + b.customFields.length, 0),
  }

  return {
    sourceKind: bundle.sourceKind,
    mode: bundle.mode,
    boards,
    totals,
    members: bundle.members.map((m) => ({
      sourceId: m.sourceId,
      username: m.username,
      fullName: m.fullName,
      email: m.email ?? null,
      suggestedMemberId: suggestMember(existing, m)?.id ?? null,
      isBoardAdmin: m.isBoardAdmin,
    })),
    warnings: [...bundle.warnings],
    unmappedFields: [...bundle.unmappedFields],
  }
}

interface CreatedIdsRecord {
  boardIds: string[]
  cardIds: string[]
  memberIds: string[]
  storageKeys: string[]
}

function resolveImportMember(
  ctx: Ctx,
  actor: Actor,
  m: ImportBundleMember,
  choice: string | undefined,
  createdMemberIds: string[],
): string | null {
  if (choice === 'skip') return null
  if (choice && choice !== 'create') {
    const member = getMember(ctx, choice)
    if (!member || member.deactivated_at) throw badRequest('The chosen profile for ' + m.fullName + ' is not available')
    if (!member.source_id) ctx.db.run('UPDATE members SET source_id = ? WHERE id = ? AND source_id IS NULL', [m.sourceId, member.id])
    return member.id
  }
  const bySource = ctx.db.get<MemberRow>('SELECT * FROM members WHERE workspace_id = ? AND source_id = ?', [ctx.workspaceId, m.sourceId])
  if (bySource) return bySource.id
  if (m.email) {
    const byEmail = ctx.db.get<MemberRow>('SELECT * FROM members WHERE workspace_id = ? AND lower(email) = lower(?)', [
      ctx.workspaceId,
      m.email,
    ])
    if (byEmail) {
      if (!byEmail.source_id) ctx.db.run('UPDATE members SET source_id = ? WHERE id = ? AND source_id IS NULL', [m.sourceId, byEmail.id])
      return byEmail.id
    }
  }
  const byName = findMemberByUsername(ctx, m.username)
  if (byName) {
    if (!byName.source_id) ctx.db.run('UPDATE members SET source_id = ? WHERE id = ? AND source_id IS NULL', [m.sourceId, byName.id])
    return byName.id
  }
  // Enterprise RBAC: creating new workspace members requires workspace admin role.
  if (actor.member.role !== 'admin') {
    throw forbidden('Only a workspace admin can create new members during import. Map imported people to existing members or choose Skip.')
  }
  const created = createMember(ctx, {
    displayName: m.fullName,
    username: m.username,
    email: m.email ?? null,
    sourceId: m.sourceId,
    role: 'member',
  })
  createdMemberIds.push(created.id)
  return created.id
}

function importAction(ctx: Ctx, boardId: string, action: Raw, cardMap: Map<string, string>, memberMap: Map<string, string | null>): boolean {
  const type = str(action.type)
  const data = isObj(action.data) ? action.data : {}
  const card = isObj(data.card) ? data.card : {}
  const cardId = cardMap.get(str(card.id))
  if (!cardId && type !== 'createList') return false
  const creator = isObj(action.memberCreator) ? action.memberCreator : {}
  const memberId = str(creator.id) ? memberMap.get(str(creator.id)) ?? null : null
  const actorName = str(creator.fullName) || null
  const at = time(action.date) ?? undefined
  const listAfter = isObj(data.listAfter) ? data.listAfter : null
  const listBefore = isObj(data.listBefore) ? data.listBefore : null
  let mapped: { type: string; data: Raw } | null = null
  if ((type === 'createCard' || type === 'copyCard') && cardId) {
    mapped = { type: 'card_created', data: { card: { id: cardId, title: str(card.name) }, imported: true } }
  } else if (type === 'updateCard' && cardId && listAfter && listBefore) {
    mapped = {
      type: 'card_moved',
      data: { card: { id: cardId, title: str(card.name) }, fromList: { title: str(listBefore.name) }, toList: { title: str(listAfter.name) }, imported: true },
    }
  } else if (type === 'updateCard' && cardId && isObj(data.old) && str(data.old.name)) {
    mapped = { type: 'card_renamed', data: { from: str(data.old.name), to: str(card.name), imported: true } }
  } else if ((type === 'addMemberToCard' || type === 'removeMemberFromCard') && cardId) {
    const who = isObj(data.member) ? data.member : {}
    mapped = {
      type: type === 'addMemberToCard' ? 'card_member_added' : 'card_member_removed',
      data: { member: { name: str(who.fullName) || str(who.username) || 'Someone' }, imported: true },
    }
  } else if (type === 'updateCheckItemStateOnCard' && cardId) {
    const item = isObj(data.checkItem) ? data.checkItem : {}
    mapped = {
      type: str(item.state) === 'complete' ? 'checkitem_checked' : 'checkitem_unchecked',
      data: { text: str(item.name), imported: true },
    }
  } else if (type === 'addChecklistToCard' && cardId) {
    const cl = isObj(data.checklist) ? data.checklist : {}
    mapped = { type: 'checklist_added', data: { checklist: { title: str(cl.name) || 'Checklist' }, imported: true } }
  } else if (type === 'addAttachmentToCard' && cardId) {
    const att = isObj(data.attachment) ? data.attachment : {}
    mapped = { type: 'attachment_added', data: { name: str(att.name) || 'Attachment', imported: true } }
  }
  if (!mapped) return false
  logActivity(ctx, { boardId, cardId: cardId ?? null, memberId, actorName, type: mapped.type, data: mapped.data, at })
  return true
}

export interface SavedImportAttachment {
  storageKey: string
  size: number
  mime: string | null
  width: number | null
  height: number | null
}

export function commitBundleSync(
  ctx: Ctx,
  actor: Actor,
  bundle: WaypointImportBundle,
  options: CommitBundleOptions = {},
  savedAttachments: Map<string, SavedImportAttachment> = new Map(),
): ImportV2Result {
  assertTokenWorkspaceWideAllowed('import boards')
  if (!bundle.boards.length) throw badRequest('Nothing to import')
  const choices = options.members ?? {}
  const warnings = [...bundle.warnings]
  const counts = {
    boards: 0,
    lists: 0,
    cards: 0,
    subtasks: 0,
    checklists: 0,
    checkItems: 0,
    comments: 0,
    attachments: 0,
    labels: 0,
    dependencies: 0,
    customFields: 0,
    customValues: 0,
    membersCreated: 0,
    activity: 0,
  }

  const jobId = newId('ij')
  const createdIds: CreatedIdsRecord = {
    boardIds: [],
    cardIds: [],
    memberIds: [],
    storageKeys: [...savedAttachments.values()].map((s) => s.storageKey),
  }
  const boardResults: ImportV2Result['boards'] = []

  ctx.db.tx(() => {
    const startedAt = ctx.now().toISOString()
    ctx.db.run(
      `INSERT INTO import_jobs (id, workspace_id, source_kind, mode, status, created_ids_json, warnings_json, created_by, created_at, finished_at)
       VALUES (?, ?, ?, ?, 'committing', '{}', '[]', ?, ?, NULL)`,
      [jobId, ctx.workspaceId, bundle.sourceKind, bundle.mode, actor.member.id, startedAt],
    )

    const memberMap = new Map<string, string | null>()
    for (const m of bundle.members) {
      const resolved = resolveImportMember(ctx, actor, m, choices[m.sourceId], createdIds.memberIds)
      memberMap.set(m.sourceId, resolved)
    }
    counts.membersCreated = createdIds.memberIds.length

    bundle.boards.forEach((b, boardIndex) => {
      const customTitle =
        (b.sourceId && options.boardTitles?.[b.sourceId]) ||
        options.boardTitles?.[String(boardIndex)] ||
        (bundle.boards.length === 1 ? options.title : undefined)
      const title = clip(customTitle || b.name, 200) || 'Imported board'
      const visibility: Visibility =
        options.visibility === 'private' || options.visibility === 'workspace' ? options.visibility : b.suggestedVisibility
      const viewPreset: BoardViewPreset | null =
        options.viewPreset !== undefined
          ? isBoardViewPreset(options.viewPreset)
            ? options.viewPreset
            : null
          : isBoardViewPreset(b.viewPreset)
            ? b.viewPreset
            : null
      const defaultView: BoardDefaultView | null =
        options.defaultView !== undefined
          ? isBoardDefaultView(options.defaultView)
            ? options.defaultView
            : null
          : isBoardDefaultView(b.defaultView)
            ? b.defaultView
            : null

      const id = newId('bd')
      createdIds.boardIds.push(id)
      ctx.db.run(
        `INSERT INTO boards (id, workspace_id, title, description, visibility, color, miro_url, is_template, next_card_number,
           source_id, source_short_link, source_url, created_by, created_at, updated_at, activity_at, archived_at,
           default_view, view_preset, import_job_id)
         VALUES (?, ?, ?, ?, ?, 'teal', NULL, 0, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          ctx.workspaceId,
          title,
          b.desc,
          visibility,
          b.sourceId,
          b.shortLink,
          b.url,
          actor.member.id,
          startedAt,
          startedAt,
          startedAt,
          b.closed ? startedAt : null,
          defaultView,
          viewPreset,
          jobId,
        ],
      )
      counts.boards++
      ctx.db.run('INSERT INTO board_members (board_id, member_id, role, added_at) VALUES (?, ?, ?, ?)', [
        id,
        actor.member.id,
        'admin',
        startedAt,
      ])

      // Importing people or their assignments never grants access to the new board.
      let skippedAssignments = 0
      const importAssignee = (sourceId: string): string | null => {
        const mapped = memberMap.get(sourceId)
        if (!mapped) return null
        if (canAssignMember(ctx, id, mapped)) return mapped
        skippedAssignments++
        return null
      }

      const listMap = new Map<string, string>()
      for (const l of b.lists) {
        const listId = newId('ls')
        listMap.set(l.sourceId, listId)
        ctx.db.run(
          'INSERT INTO lists (id, board_id, title, position, source_id, created_at, updated_at, archived_at, color) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [listId, id, l.name, l.pos, l.sourceId, startedAt, startedAt, l.closed ? startedAt : null, l.color ?? null],
        )
        counts.lists++
      }

      const labelMap = new Map<string, string>()
      for (const l of b.labels) {
        const labelId = newId('lb')
        labelMap.set(l.sourceId, labelId)
        ctx.db.run('INSERT INTO labels (id, board_id, name, color, source_id, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
          labelId,
          id,
          l.name,
          l.color,
          l.sourceId,
          startedAt,
        ])
        counts.labels++
      }

      const customFieldMap = new Map<string, string>()
      b.customFields.forEach((cf, idx) => {
        const cfId = newId('cf')
        customFieldMap.set(cf.sourceId, cfId)
        ctx.db.run(
          'INSERT INTO custom_field_defs (id, board_id, name, field_type, options_json, position, source_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [cfId, id, cf.name, cf.fieldType, JSON.stringify(cf.options ?? []), cf.position ?? (idx + 1) * 1024, cf.sourceId, startedAt],
        )
        counts.customFields++
      })

      const cardMap = new Map<string, string>()
      const usedNumbers = new Set<number>()
      let nextNumber = 1
      const takeNumber = (preferred: number | null) => {
        if (preferred && !usedNumbers.has(preferred)) {
          usedNumbers.add(preferred)
          nextNumber = Math.max(nextNumber, preferred + 1)
          return preferred
        }
        while (usedNumbers.has(nextNumber)) nextNumber++
        usedNumbers.add(nextNumber)
        return nextNumber++
      }

      for (const c of b.cards) {
        const listId = listMap.get(c.listSourceId)
        if (!listId) continue
        const cardId = newId('cd')
        cardMap.set(c.sourceId, cardId)
        createdIds.cardIds.push(cardId)
        const created = c.createdAt ?? startedAt
        const updated = c.updatedAt ?? created
        ctx.db.run(
          `INSERT INTO cards (id, board_id, list_id, number, title, description, position, due_at, due_complete, start_at,
             cover_attachment_id, cover_cleared, miro_url, source_id, source_short_link, created_by, created_at, updated_at, archived_at,
             percent_complete, is_milestone)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            cardId,
            id,
            listId,
            takeNumber(c.idShort),
            c.name,
            c.desc,
            c.pos,
            c.due,
            c.dueComplete ? 1 : 0,
            c.start,
            c.sourceId,
            c.shortLink,
            actor.member.id,
            created,
            updated,
            c.closed ? updated : null,
            c.percentComplete ?? 0,
            c.isMilestone ? 1 : 0,
          ],
        )
        counts.cards++

        for (const mid of c.memberSourceIds) {
          const mapped = importAssignee(mid)
          if (mapped) ctx.db.run('INSERT OR IGNORE INTO card_members (card_id, member_id, added_at) VALUES (?, ?, ?)', [cardId, mapped, created])
        }
        for (const lid of c.labelSourceIds) {
          const mapped = labelMap.get(lid)
          if (mapped) ctx.db.run('INSERT OR IGNORE INTO card_labels (card_id, label_id) VALUES (?, ?)', [cardId, mapped])
        }
        let explicitCoverId: string | null = null
        let firstImageCoverId: string | null = null
        for (const a of c.attachments) {
          const attKey = boardIndex + ':' + c.sourceId + ':' + a.sourceId
          const saved = savedAttachments.get(attKey)
          if (saved) {
            const attId = newId('at')
            const resolvedMime = saved.mime ?? a.mime
            ctx.db.run(
              `INSERT INTO attachments (id, card_id, kind, name, url, storage_key, mime_type, size, width, height, external, source_id, created_by, created_at)
               VALUES (?, ?, 'file', ?, NULL, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
              [attId, cardId, a.name, saved.storageKey, resolvedMime, saved.size, saved.width, saved.height, a.sourceId, actor.member.id, a.date ?? created],
            )
            if (isImageMime(resolvedMime)) {
              if (c.coverAttachmentSourceId && a.sourceId === c.coverAttachmentSourceId) explicitCoverId = attId
              if (!firstImageCoverId) firstImageCoverId = attId
            }
          } else {
            const kind = a.isUpload ? 'file' : 'link'
            ctx.db.run(
              `INSERT INTO attachments (id, card_id, kind, name, url, storage_key, mime_type, size, external, source_id, created_by, created_at)
               VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?)`,
              [newId('at'), cardId, kind, a.name, a.url, a.mime, a.bytes, a.isUpload ? 1 : 0, a.sourceId, a.date ?? created],
            )
          }
          counts.attachments++
        }
        const coverId = explicitCoverId ?? (c.coverAttachmentSourceId === undefined ? firstImageCoverId : null)
        if (coverId) {
          ctx.db.run('UPDATE cards SET cover_attachment_id = ?, cover_cleared = 0 WHERE id = ?', [coverId, cardId])
        }
        if (c.customValues) {
          for (const [cfSourceId, val] of Object.entries(c.customValues)) {
            if (val === null || val === undefined) continue
            const fieldId = customFieldMap.get(cfSourceId)
            if (!fieldId) continue
            ctx.db.run(
              'INSERT OR REPLACE INTO card_custom_values (card_id, field_id, value_json) VALUES (?, ?, ?)',
              [cardId, fieldId, JSON.stringify(val)],
            )
            counts.customValues++
          }
        }
      }

      // Second pass: link parent_card_id for subtasks
      for (const c of b.cards) {
        if (!c.parentCardSourceId) continue
        const cardId = cardMap.get(c.sourceId)
        const parentId = cardMap.get(c.parentCardSourceId)
        if (cardId && parentId && cardId !== parentId) {
          ctx.db.run('UPDATE cards SET parent_card_id = ? WHERE id = ?', [parentId, cardId])
          counts.subtasks++
        }
      }

      // Dependencies
      for (const dep of b.dependencies) {
        const predId = cardMap.get(dep.predecessorSourceId)
        const succId = cardMap.get(dep.successorSourceId)
        if (!predId || !succId || predId === succId) continue
        ctx.db.run(
          `INSERT OR IGNORE INTO card_dependencies (id, board_id, predecessor_card_id, successor_card_id, dep_type, lag_days, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [newId('dp'), id, predId, succId, dep.depType, dep.lagDays ?? 0, startedAt],
        )
        counts.dependencies++
      }

      // Related card links (e.g. Jira Relates)
      for (const link of b.links ?? []) {
        const fromId = cardMap.get(link.fromSourceId)
        const toId = cardMap.get(link.toSourceId)
        if (!fromId || !toId || fromId === toId) continue
        ctx.db.run(
          'INSERT OR IGNORE INTO card_links (id, from_card_id, to_card_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
          [newId('lk'), fromId, toId, actor.member.id, startedAt],
        )
      }

      ctx.db.run('UPDATE boards SET next_card_number = ? WHERE id = ?', [nextNumber, id])

      for (const cl of b.checklists) {
        const cardId = cardMap.get(cl.cardSourceId)
        if (!cardId) continue
        const checklistId = newId('cl')
        ctx.db.run('INSERT INTO checklists (id, card_id, title, position, source_id, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
          checklistId,
          cardId,
          cl.name,
          cl.pos,
          cl.sourceId,
          startedAt,
        ])
        counts.checklists++
        for (const item of cl.items) {
          const assigneeId = item.assigneeSourceId ? importAssignee(item.assigneeSourceId) : null
          ctx.db.run(
            'INSERT INTO check_items (id, checklist_id, text, checked, position, source_id, created_at, assignee_id, due_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [newId('ci'), checklistId, item.name, item.checked ? 1 : 0, item.pos, item.sourceId, startedAt, assigneeId, item.due ?? null],
          )
          counts.checkItems++
        }
      }

      for (const comment of b.comments) {
        const cardId = cardMap.get(comment.cardSourceId)
        if (!cardId) continue
        const memberId = comment.memberSourceId ? memberMap.get(comment.memberSourceId) ?? null : null
        ctx.db.run(
          'INSERT INTO comments (id, card_id, member_id, author_name, body, source_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [newId('cm'), cardId, memberId, comment.authorName, comment.text, comment.sourceId, comment.date ?? startedAt],
        )
        counts.comments++
      }

      if (b.actions && b.actions.length > 0) {
        const history = b.actions
          .filter((a) => str(a.type) !== 'commentCard')
          .sort((a, bb) => str(a.date).localeCompare(str(bb.date)))
        const kept = history.slice(-400)
        if (history.length > kept.length) warnings.push('Older history was shortened to the latest ' + kept.length + ' events.')
        for (const action of kept) {
          if (importAction(ctx, id, action, cardMap, memberMap)) counts.activity++
        }
      }

      if (skippedAssignments > 0) {
        warnings.push(
          'Skipped ' + skippedAssignments + ' assignment' + (skippedAssignments === 1 ? '' : 's') + ' on "' + title +
          '" because the assigned people do not have access to this board. Add them to the board first, then assign them to cards.',
        )
      }
      logActivity(ctx, {
        boardId: id,
        memberId: actor.member.id,
        type: 'board_imported',
        data: { title, sourceKind: bundle.sourceKind, cards: b.cards.length, lists: b.lists.length, jobId },
      })
      counts.activity++

      boardResults.push({ boardId: id, title, defaultView, viewPreset })
    })

    const finishedAt = ctx.now().toISOString()
    ctx.db.run(
      "UPDATE import_jobs SET status = 'done', created_ids_json = ?, warnings_json = ?, finished_at = ? WHERE id = ?",
      [JSON.stringify(createdIds), JSON.stringify(warnings), finishedAt, jobId],
    )

    audit(
      ctx,
      actor,
      'import_committed',
      { id: jobId, name: boardResults.map((b) => b.title).join(', ').slice(0, 120) },
      'Imported ' + counts.boards + ' board(s) from ' + bundle.sourceKind + ' (' + counts.cards + ' cards)',
      {
        jobId,
        sourceKind: bundle.sourceKind,
        mode: bundle.mode,
        boardIds: createdIds.boardIds,
        counts,
      },
    )
  })

  for (const b of boardResults) {
    ctx.bus.publish({ type: 'boards', boardId: b.boardId, clientId: actor.clientId })
  }
  if (counts.membersCreated > 0) ctx.bus.publish({ type: 'members' })

  return {
    jobId,
    sourceKind: bundle.sourceKind,
    mode: bundle.mode,
    boards: boardResults,
    counts,
    warnings,
  }
}

export async function commitBundle(
  ctx: Ctx,
  actor: Actor,
  bundle: WaypointImportBundle,
  options: CommitBundleOptions = {},
): Promise<ImportV2Result> {
  assertTokenWorkspaceWideAllowed('import boards')
  const maxBytes = Math.max(1, ctx.config.maxUploadMb) * 1024 * 1024
  const savedAttachments = new Map<string, SavedImportAttachment>()
  const savedKeys: string[] = []

  try {
    for (let boardIndex = 0; boardIndex < bundle.boards.length; boardIndex++) {
      const b = bundle.boards[boardIndex]
      for (const c of b.cards) {
        for (const a of c.attachments) {
          if (!a.data || a.data.byteLength === 0) continue
          if (a.data.byteLength > maxBytes) {
            bundle.warnings.push('Attachment "' + a.name + '" exceeded max upload size and was kept as an external link.')
            continue
          }
          const sniffed = sniffImageType(a.data)
          const ext = sniffed ?? (path.extname(a.name).replace(/^\./, '') || '')
          const mime = sniffed ? IMAGE_MIME[sniffed] : a.mime
          const dims = sniffed ? imageSize(a.data) : null
          const key = await ctx.storage.save(a.data, ext, ctx.now())
          savedKeys.push(key)
          savedAttachments.set(boardIndex + ':' + c.sourceId + ':' + a.sourceId, {
            storageKey: key,
            size: a.data.byteLength,
            mime,
            width: dims?.width ?? null,
            height: dims?.height ?? null,
          })
        }
      }
    }
    return commitBundleSync(ctx, actor, bundle, options, savedAttachments)
  } catch (err) {
    for (const key of savedKeys) await ctx.storage.remove(key)
    throw err
  }
}

function parseCreatedIds(raw: string): CreatedIdsRecord {
  try {
    const v = JSON.parse(raw) as Partial<CreatedIdsRecord>
    return {
      boardIds: Array.isArray(v.boardIds) ? v.boardIds.filter((x): x is string => typeof x === 'string') : [],
      cardIds: Array.isArray(v.cardIds) ? v.cardIds.filter((x): x is string => typeof x === 'string') : [],
      memberIds: Array.isArray(v.memberIds) ? v.memberIds.filter((x): x is string => typeof x === 'string') : [],
      storageKeys: Array.isArray(v.storageKeys) ? v.storageKeys.filter((x): x is string => typeof x === 'string') : [],
    }
  } catch {
    return { boardIds: [], cardIds: [], memberIds: [], storageKeys: [] }
  }
}

function parseWarnings(raw: string): string[] {
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

export function listImportJobs(ctx: Ctx, actor: Actor, limit = 50): ImportJobSummary[] {
  const rows =
    actor.member.role === 'admin'
      ? ctx.db.all<ImportJobRow>('SELECT * FROM import_jobs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?', [
          ctx.workspaceId,
          Math.max(1, Math.min(200, limit)),
        ])
      : ctx.db.all<ImportJobRow>(
          'SELECT * FROM import_jobs WHERE workspace_id = ? AND created_by = ? ORDER BY created_at DESC LIMIT ?',
          [ctx.workspaceId, actor.member.id, Math.max(1, Math.min(200, limit))],
        )

  return rows.map((row) => {
    const ids = parseCreatedIds(row.created_ids_json)
    const titles: string[] = []
    for (const bid of ids.boardIds) {
      const b = ctx.db.get<{ title: string }>('SELECT title FROM boards WHERE id = ?', [bid])
      if (b) titles.push(b.title)
    }
    return {
      id: row.id,
      sourceKind: row.source_kind,
      mode: row.mode,
      status: row.status,
      boardIds: ids.boardIds,
      boardTitles: titles,
      warnings: parseWarnings(row.warnings_json),
      createdBy: row.created_by,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
      canUndo: row.status === 'done' && (ids.boardIds.length > 0 || ids.memberIds.length > 0),
    }
  })
}

export async function undoImportJob(
  ctx: Ctx,
  actor: Actor,
  jobId: string,
): Promise<{ jobId: string; status: 'rolled_back'; deletedBoards: number; deletedMembers: number }> {
  const job = ctx.db.get<ImportJobRow>('SELECT * FROM import_jobs WHERE id = ? AND workspace_id = ?', [jobId, ctx.workspaceId])
  if (!job) throw notFound('Import job not found')
  if (actor.member.role !== 'admin' && job.created_by !== actor.member.id) {
    throw forbidden('Only the importer or a workspace admin can undo this import')
  }
  if (job.status === 'rolled_back') throw badRequest('This import job has already been undone')
  if (job.status !== 'done') throw badRequest('Only completed import jobs can be undone')

  const created = parseCreatedIds(job.created_ids_json)
  const cutoff = job.finished_at ?? job.created_at

  let deletedBoards = 0
  let deletedMembers = 0

  ctx.db.tx(() => {
    // Check that imported boards and cards have not been edited since the import finished
    for (const boardId of created.boardIds) {
      const board = ctx.db.get<BoardRow>('SELECT * FROM boards WHERE id = ?', [boardId])
      if (!board) continue
      if (board.updated_at > cutoff) {
        throw conflict('Cannot undo import: board "' + board.title + '" was modified after import.')
      }
      const editedCard = ctx.db.get<{ title: string }>(
        'SELECT title FROM cards WHERE board_id = ? AND updated_at > ? LIMIT 1',
        [boardId, cutoff],
      )
      if (editedCard) {
        throw conflict('Cannot undo import: card "' + editedCard.title + '" was edited after import.')
      }
      const newCard = ctx.db.get<{ title: string }>(
        'SELECT title FROM cards WHERE board_id = ? AND created_at > ? LIMIT 1',
        [boardId, cutoff],
      )
      if (newCard) {
        throw conflict('Cannot undo import: new card "' + newCard.title + '" was added after import.')
      }
      const newComment = ctx.db.get<{ id: string }>(
        'SELECT cm.id FROM comments cm JOIN cards c ON c.id = cm.card_id WHERE c.board_id = ? AND cm.created_at > ? LIMIT 1',
        [boardId, cutoff],
      )
      if (newComment) {
        throw conflict('Cannot undo import: new comments were added to "' + board.title + '" after import.')
      }
    }

    // Delete imported boards (ON DELETE CASCADE removes lists, cards, dependencies, custom fields, checklists, comments, attachments)
    for (const boardId of created.boardIds) {
      const res = ctx.db.run('DELETE FROM boards WHERE id = ? AND workspace_id = ?', [boardId, ctx.workspaceId])
      if (res.changes > 0) deletedBoards++
    }

    // Delete placeholder members created by this import if they have no remaining references elsewhere
    for (const memberId of created.memberIds) {
      const refs = ctx.db.get<{ n: number }>(
        `SELECT
          (SELECT COUNT(*) FROM board_members WHERE member_id = ?) +
          (SELECT COUNT(*) FROM card_members WHERE member_id = ?) +
          (SELECT COUNT(*) FROM comments WHERE member_id = ?) +
          (SELECT COUNT(*) FROM sessions WHERE member_id = ?) AS n`,
        [memberId, memberId, memberId, memberId],
      )
      if ((refs?.n ?? 0) === 0) {
        const res = ctx.db.run('DELETE FROM members WHERE id = ? AND workspace_id = ?', [memberId, ctx.workspaceId])
        if (res.changes > 0) deletedMembers++
      }
    }

    ctx.db.run("UPDATE import_jobs SET status = 'rolled_back' WHERE id = ?", [jobId])
    audit(
      ctx,
      actor,
      'import_rolled_back',
      { id: jobId, name: job.source_kind + ' import' },
      'Rolled back import job ' + jobId + ' (' + deletedBoards + ' board(s), ' + deletedMembers + ' member(s))',
      { jobId, sourceKind: job.source_kind, deletedBoards, deletedMembers, boardIds: created.boardIds },
    )
  })

  for (const key of created.storageKeys) {
    await ctx.storage.remove(key)
  }

  ctx.bus.publish({ type: 'boards', clientId: actor.clientId })
  if (deletedMembers > 0) ctx.bus.publish({ type: 'members' })

  return { jobId, status: 'rolled_back', deletedBoards, deletedMembers }
}
