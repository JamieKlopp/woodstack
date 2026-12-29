import { isLinkedThumbnailKey, linkedThumbnailUrl } from './boardThumbnails'
import type { Ctx } from '../context'
import type { Attachment, BoardDefaultView, BoardSummary, BoardViewPreset, CardSummary, CustomFieldValue, List, ListStat } from '../../shared/types'
import { isBoardDefaultView, isBoardViewPreset } from '../../shared/viewPresets'
import { stageForListTitle } from '../../shared/stages'
import { boardTheme } from '../../shared/palette'
import { backgroundThemeTokensFor, thumbnailThemeTokensFor } from './thumbnailTheme'
import { accessFor } from './permissions'
import { assignmentIsInactive } from './assignments'
import type { AttachmentRow, BoardRow, CardRow, ListRow, MemberRow } from './rows'

const INLINE_IMAGE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/svg+xml'])

export function isImageMime(mime: string | null | undefined): boolean {
  return !!mime && INLINE_IMAGE.has(mime)
}

export function fileUrl(a: Pick<AttachmentRow, 'id' | 'name'>): string {
  return `files/${a.id}/${encodeURIComponent(a.name.replace(/[\\/]/g, '_'))}`
}

export function attachmentDto(a: AttachmentRow): Attachment {
  const local = a.kind === 'file' && !!a.storage_key
  const isImage = local && isImageMime(a.mime_type)
  return {
    id: a.id,
    cardId: a.card_id,
    kind: a.kind,
    name: a.name,
    url: local ? fileUrl(a) : a.url ?? '',
    thumbUrl: isImage ? `files/${a.id}/thumb` : null,
    mimeType: a.mime_type,
    size: a.size,
    width: a.width,
    height: a.height,
    isImage,
    createdBy: a.created_by,
    createdAt: a.created_at,
    external: !!a.external,
  }
}

export function listDto(l: ListRow): List {
  return {
    id: l.id,
    boardId: l.board_id,
    title: l.title,
    archivedAt: l.archived_at,
    stage: stageForListTitle(l.title),
    color: l.color ?? null,
    collapsed: !!l.collapsed,
  }
}

export function backgroundDto(b: BoardRow): BoardSummary['background'] {
  const fit = b.background_fit === 'contain' ? 'contain' : 'cover'
  return {
    color: b.background_color ?? null,
    imageUrl: b.background_key ? `api/boards/${b.id}/background?v=${encodeURIComponent(b.updated_at)}` : null,
    fit,
  }
}

const IN_IDS = 'SELECT value FROM json_each(?)'

export function buildCardSummaries(ctx: Ctx, cards: CardRow[]): CardSummary[] {
  if (cards.length === 0) return []
  const ids = JSON.stringify(cards.map((c) => c.id))
  const db = ctx.db
  const memberMap = new Map<string, string[]>()
  for (const r of db.all<{ card_id: string; member_id: string }>(
    `SELECT card_id, member_id FROM card_members WHERE card_id IN (${IN_IDS}) ORDER BY added_at`,
    [ids],
  )) {
    const arr = memberMap.get(r.card_id) ?? []
    arr.push(r.member_id)
    memberMap.set(r.card_id, arr)
  }
  const labelMap = new Map<string, string[]>()
  for (const r of db.all<{ card_id: string; label_id: string }>(
    `SELECT card_id, label_id FROM card_labels WHERE card_id IN (${IN_IDS})`,
    [ids],
  )) {
    const arr = labelMap.get(r.card_id) ?? []
    arr.push(r.label_id)
    labelMap.set(r.card_id, arr)
  }
  const commentCounts = new Map<string, number>()
  for (const r of db.all<{ card_id: string; n: number }>(
    `SELECT card_id, COUNT(*) AS n FROM comments WHERE card_id IN (${IN_IDS}) GROUP BY card_id`,
    [ids],
  ))
    commentCounts.set(r.card_id, r.n)
  const attachmentCounts = new Map<string, number>()
  for (const r of db.all<{ card_id: string; n: number }>(
    `SELECT card_id, COUNT(*) AS n FROM attachments WHERE deleted_at IS NULL AND card_id IN (${IN_IDS}) GROUP BY card_id`,
    [ids],
  ))
    attachmentCounts.set(r.card_id, r.n)
  const checkCounts = new Map<string, { total: number; done: number }>()
  for (const r of db.all<{ card_id: string; total: number; done: number }>(
    `SELECT cl.card_id, COUNT(ci.id) AS total, COALESCE(SUM(ci.checked), 0) AS done
     FROM checklists cl JOIN check_items ci ON ci.checklist_id = cl.id
     WHERE cl.card_id IN (${IN_IDS}) GROUP BY cl.card_id`,
    [ids],
  ))
    checkCounts.set(r.card_id, { total: r.total, done: r.done })
  const coverIds = cards.map((c) => c.cover_attachment_id).filter((x): x is string => !!x)
  const covers = new Map<string, AttachmentRow>()
  if (coverIds.length) {
    for (const a of db.all<AttachmentRow>(
      `SELECT * FROM attachments WHERE deleted_at IS NULL AND id IN (${IN_IDS})`,
      [JSON.stringify(coverIds)],
    ))
      covers.set(a.id, a)
  }
  const customValuesByCard = new Map<string, Record<string, CustomFieldValue>>()
  for (const r of db.all<{ card_id: string; field_id: string; value_json: string }>(
    'SELECT card_id, field_id, value_json FROM card_custom_values WHERE card_id IN (' + IN_IDS + ')',
    [ids],
  )) {
    const rec = customValuesByCard.get(r.card_id) ?? {}
    try {
      rec[r.field_id] = JSON.parse(r.value_json) as CustomFieldValue
    } catch {
      rec[r.field_id] = r.value_json
    }
    customValuesByCard.set(r.card_id, rec)
  }

  const inactiveCache = new Map<string, boolean>()
  return cards.map((c) => {
    const cover = c.cover_attachment_id ? covers.get(c.cover_attachment_id) : undefined
    const coverOk = cover && cover.kind === 'file' && cover.storage_key && isImageMime(cover.mime_type)
    const checks = checkCounts.get(c.id)
    return {
      id: c.id,
      boardId: c.board_id,
      listId: c.list_id,
      number: c.number,
      title: c.title,
      dueAt: c.due_at,
      dueComplete: !!c.due_complete,
      startAt: c.start_at,
      hasDescription: c.description.trim().length > 0,
      miroUrl: c.miro_url,
      memberIds: memberMap.get(c.id) ?? [],
      ...inactiveMembers(ctx, c.board_id, memberMap.get(c.id) ?? [], inactiveCache),
      labelIds: labelMap.get(c.id) ?? [],
      cover: coverOk
        ? { attachmentId: cover.id, url: `files/${cover.id}/thumb`, width: cover.width, height: cover.height }
        : null,
      coverSize: c.cover_size === 'compact' ? 'compact' : 'banner',
      coverColor: c.cover_color ?? null,
      counts: {
        comments: commentCounts.get(c.id) ?? 0,
        attachments: attachmentCounts.get(c.id) ?? 0,
        checkItems: checks?.total ?? 0,
        checkItemsChecked: checks?.done ?? 0,
      },
      parentCardId: c.parent_card_id ?? null,
      percentComplete: Math.max(0, Math.min(100, Math.round(c.percent_complete ?? 0))),
      isMilestone: !!c.is_milestone,
      timelineOrder: c.timeline_order ?? null,
      customValues: customValuesByCard.get(c.id) ?? {},
      archivedAt: c.archived_at,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    }
  })
}

export function buildBoardSummaries(ctx: Ctx, member: MemberRow, boards: BoardRow[]): BoardSummary[] {
  if (boards.length === 0) return []
  const ids = JSON.stringify(boards.map((b) => b.id))
  const db = ctx.db
  const now = ctx.now()
  const nowIso = now.toISOString()
  const soonIso = new Date(now.getTime() + ctx.config.dueSoonHours * 3600_000).toISOString()

  const listsByBoard = new Map<string, ListStat[]>()
  for (const r of db.all<{ id: string; board_id: string; title: string; n: number }>(
    `SELECT l.id, l.board_id, l.title,
       (SELECT COUNT(*) FROM cards c WHERE c.list_id = l.id AND c.archived_at IS NULL) AS n
     FROM lists l WHERE l.archived_at IS NULL AND l.board_id IN (${IN_IDS}) ORDER BY l.position`,
    [ids],
  )) {
    const arr = listsByBoard.get(r.board_id) ?? []
    arr.push({ id: r.id, title: r.title, stage: stageForListTitle(r.title), count: r.n })
    listsByBoard.set(r.board_id, arr)
  }
  const stats = new Map<string, { open: number; dueSoon: number; overdue: number; complete: number }>()
  for (const r of db.all<{ board_id: string; open: number; due_soon: number; overdue: number; complete: number }>(
    `SELECT c.board_id,
       COUNT(*) AS open,
       SUM(CASE WHEN c.due_at IS NOT NULL AND c.due_complete = 0 AND c.due_at >= $now AND c.due_at <= $soon THEN 1 ELSE 0 END) AS due_soon,
       SUM(CASE WHEN c.due_at IS NOT NULL AND c.due_complete = 0 AND c.due_at < $now THEN 1 ELSE 0 END) AS overdue,
       SUM(CASE WHEN c.due_complete = 1 THEN 1 ELSE 0 END) AS complete
     FROM cards c JOIN lists l ON l.id = c.list_id
     WHERE c.archived_at IS NULL AND l.archived_at IS NULL AND c.board_id IN (SELECT value FROM json_each($ids))
     GROUP BY c.board_id`,
    { now: nowIso, soon: soonIso, ids },
  ))
    stats.set(r.board_id, { open: r.open, dueSoon: r.due_soon, overdue: r.overdue, complete: r.complete })

  const membersByBoard = new Map<string, string[]>()
  for (const r of db.all<{ board_id: string; member_id: string }>(
    `SELECT bm.board_id, bm.member_id FROM board_members bm JOIN members m ON m.id = bm.member_id
     WHERE m.deactivated_at IS NULL AND bm.board_id IN (${IN_IDS}) ORDER BY bm.added_at`,
    [ids],
  )) {
    const arr = membersByBoard.get(r.board_id) ?? []
    arr.push(r.member_id)
    membersByBoard.set(r.board_id, arr)
  }
  const starred = new Set(
    db
      .all<{ board_id: string }>(`SELECT board_id FROM board_stars WHERE member_id = ? AND board_id IN (${IN_IDS})`, [
        member.id,
        ids,
      ])
      .map((r) => r.board_id),
  )
  const coverByBoard = new Map<string, string>()
  for (const r of db.all<{ board_id: string; att_id: string }>(
    `SELECT board_id, att_id FROM (
       SELECT c.board_id, a.id AS att_id,
         ROW_NUMBER() OVER (PARTITION BY c.board_id ORDER BY c.updated_at DESC) AS rn
       FROM cards c
       JOIN lists l ON l.id = c.list_id
       JOIN attachments a ON a.id = c.cover_attachment_id AND a.deleted_at IS NULL AND a.storage_key IS NOT NULL
       WHERE c.archived_at IS NULL AND l.archived_at IS NULL AND c.board_id IN (SELECT value FROM json_each(?))
     ) WHERE rn = 1`,
    [ids],
  ))
    coverByBoard.set(r.board_id, `files/${r.att_id}/thumb`)

  return boards.map((b) => {
    const access = accessFor(ctx, member, b)
    const s = stats.get(b.id) ?? { open: 0, dueSoon: 0, overdue: 0, complete: 0 }
    return {
      id: b.id,
      title: b.title,
      description: b.description,
      visibility: b.visibility,
      color: b.color,
      isTemplate: !!b.is_template,
      starred: starred.has(b.id),
      archivedAt: b.archived_at,
      miroUrl: b.miro_url,
      memberIds: membersByBoard.get(b.id) ?? [],
      myRole: access.boardRole,
      canEdit: access.canEdit,
      canAdmin: access.canAdmin,
      createdAt: b.created_at,
      activityAt: b.activity_at,
      stats: { lists: listsByBoard.get(b.id) ?? [], ...s },
      coverUrl: coverByBoard.get(b.id) ?? null,
      thumbnailUrl: thumbnailUrlFor(b),
      background: backgroundDto(b),
      theme: boardTheme(b.theme),
      thumbnailThemeTokens: thumbnailThemeTokensFor(b.thumbnail_key),
      backgroundThemeTokens: backgroundThemeTokensFor(b.background_key),
      defaultView: isBoardDefaultView(b.default_view) ? (b.default_view as BoardDefaultView) : null,
      viewPreset: isBoardViewPreset(b.view_preset) ? (b.view_preset as BoardViewPreset) : null,
      importJobId: b.import_job_id ?? null,
    }
  })
}

/** Home page photo thumbnail URL for a board, versioned by its storage key so a replacement shows at once. */
export function thumbnailUrlFor(b: Pick<BoardRow, 'id' | 'thumbnail_key'>): string | null {
  if (!b.thumbnail_key) return null
  if (isLinkedThumbnailKey(b.thumbnail_key)) return linkedThumbnailUrl(b.thumbnail_key)
  const version = b.thumbnail_key.replace(/[^a-z0-9]/gi, '').slice(-12)
  return 'files/board-thumbnails/' + encodeURIComponent(b.id) + '?v=' + version
}

function inactiveMembers(
  ctx: Ctx,
  boardId: string,
  memberIds: string[],
  cache: Map<string, boolean>,
): { inactiveMemberIds?: string[] } {
  const inactive: string[] = []
  for (const memberId of memberIds) {
    const key = boardId + ':' + memberId
    let flag = cache.get(key)
    if (flag === undefined) {
      flag = assignmentIsInactive(ctx, boardId, memberId)
      cache.set(key, flag)
    }
    if (flag) inactive.push(memberId)
  }
  return inactive.length ? { inactiveMemberIds: inactive } : {}
}
