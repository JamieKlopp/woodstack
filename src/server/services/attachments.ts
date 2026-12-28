import { customThemeForBoard } from './customThemes'
import { backgroundThemeTokensFor, thumbnailThemeTokensFor } from './thumbnailTheme'
import path from 'node:path'
import type { Ctx } from '../context'
import type { Attachment } from '../../shared/types'
import { newId } from '../util/ids'
import { badRequest, notFound } from '../util/errors'
import { IMAGE_MIME, imageSize, sniffImageType } from '../util/imageSize'
import { writeAttachmentThumb } from '../images'
import { logActivity } from './activity'
import { attachmentDto, isImageMime } from './dto'
import { isOfficeDocument } from './officePreview'
import { cardRef, cardWithAccess, getCardRow } from './cards'
import { requireBoardAccess } from './permissions'
import { enforceGate, maybeGateAgentWrite } from './approvals'
import type { Actor, AttachmentRow, CardRow, MemberRow } from './rows'

const BLOCKED_EXT = new Set([
  'exe', 'bat', 'cmd', 'com', 'msi', 'sh', 'bash', 'ps1', 'js', 'mjs', 'cjs', 'html', 'htm', 'svg', 'xhtml', 'xml', 'php', 'dll', 'scr', 'jar',
])

function publish(ctx: Ctx, actor: Actor, card: CardRow) {
  ctx.bus.publish({ type: 'board', boardId: card.board_id, cardId: card.id, clientId: actor.clientId })
}

function safeName(raw: string, fallbackExt: string): string {
  const base = path.basename(raw.replace(/\\/g, '/')).replace(/[\u0000-\u001f]/g, '').trim()
  const cleaned = (base || `file.${fallbackExt}`).slice(0, 180)
  return cleaned
}

function extensionOf(name: string): string {
  const m = name.toLowerCase().match(/\.([a-z0-9]{1,8})$/)
  return m ? m[1] : ''
}

function assertSize(ctx: Ctx, bytes: number) {
  const max = ctx.config.maxUploadMb * 1024 * 1024
  if (bytes > max) throw badRequest(`Files must be ${ctx.config.maxUploadMb} MB or smaller`)
  if (bytes <= 0) throw badRequest('The file is empty')
}

function maybeAutoCover(ctx: Ctx, card: CardRow, attachment: AttachmentRow) {
  if (card.cover_cleared || card.cover_attachment_id) return
  if (attachment.kind !== 'file' || !attachment.storage_key || !isImageMime(attachment.mime_type)) return
  ctx.db.run('UPDATE cards SET cover_attachment_id = ?, cover_cleared = 0 WHERE id = ?', [attachment.id, card.id])
  card.cover_attachment_id = attachment.id
}

export async function addFile(
  ctx: Ctx,
  actor: Actor,
  cardId: string,
  file: { name: string; bytes: Uint8Array; claimedType?: string },
): Promise<Attachment> {
  const { card } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  assertSize(ctx, file.bytes.byteLength)
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Attach file "' + file.name.slice(0, 120) + '" to "' + card.title + '"',
      payload: { kind: 'add_file', cardId, name: file.name, claimedType: file.claimedType ?? null, bytesBase64: Buffer.from(file.bytes).toString('base64') },
      before: { cardTitle: card.title },
      after: { cardTitle: card.title, file: file.name },
    }),
  )
  const sniffed = sniffImageType(file.bytes)
  const ext = sniffed ?? extensionOf(file.name)
  if (!sniffed && BLOCKED_EXT.has(ext)) throw badRequest('That file type is not allowed')
  if (!sniffed && !ext) throw badRequest('Give the file a name that includes its type, such as notes.pdf')
  const mime = sniffed ? IMAGE_MIME[sniffed] : file.claimedType && file.claimedType !== 'application/octet-stream' ? file.claimedType.slice(0, 120) : 'application/octet-stream'
  const name = safeName(file.name, ext || 'bin')
  const size = imageSize(file.bytes)
  const key = await ctx.storage.save(file.bytes, ext || 'bin', ctx.now())
  try {
    const at = ctx.now().toISOString()
    const row = ctx.db.tx(() => {
      const a: AttachmentRow = {
        id: newId('at'),
        card_id: cardId,
        kind: 'file',
        name,
        url: null,
        storage_key: key,
        thumb_key: null,
        mime_type: mime,
        size: file.bytes.byteLength,
        width: size?.width ?? null,
        height: size?.height ?? null,
        external: 0,
        source_id: null,
        created_by: actor.member.id,
        created_at: at,
        deleted_at: null,
      }
      ctx.db.run(
        `INSERT INTO attachments (id, card_id, kind, name, url, storage_key, thumb_key, mime_type, size, width, height, external, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          a.id,
          a.card_id,
          a.kind,
          a.name,
          a.url,
          a.storage_key,
          a.thumb_key,
          a.mime_type,
          a.size,
          a.width,
          a.height,
          a.external,
          a.created_by,
          a.created_at,
        ],
      )
      maybeAutoCover(ctx, card, a)
      ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [at, cardId])
      logActivity(ctx, {
        boardId: card.board_id,
        cardId,
        memberId: actor.member.id,
        type: 'attachment_added',
        data: { card: cardRef(card), name, kind: 'file', before: null, after: name },
      })
      return a
    })
    if (isImageMime(row.mime_type)) {
      try {
        await writeAttachmentThumb(ctx, row, file.bytes)
      } catch {
        /* the full file is already stored; the preview can be built on demand */
      }
    }
    publish(ctx, actor, card)
    return attachmentDto(row)
  } catch (err) {
    await ctx.storage.remove(key)
    throw err
  }
}

export function addLink(ctx: Ctx, actor: Actor, cardId: string, input: { url: string; name?: string }): Attachment {
  const { card } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Attach link to "' + card.title + '"',
      payload: { kind: 'add_link', cardId, input },
      before: { cardTitle: card.title },
      after: { cardTitle: card.title, url: input.url },
    }),
  )
  let url: URL
  try {
    url = new URL(input.url.trim())
  } catch {
    throw badRequest('Enter a full link, starting with https://')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw badRequest('Only http and https links can be attached')
  if (url.toString().length > 2000) throw badRequest('That link is too long')
  const fallback = url.pathname.split('/').filter(Boolean).pop() || url.hostname
  const name = (input.name?.trim() || decodeURIComponent(fallback)).slice(0, 180)
  const at = ctx.now().toISOString()
  const row = ctx.db.tx(() => {
    const a: AttachmentRow = {
      id: newId('at'),
      card_id: cardId,
      kind: 'link',
      name,
      url: url.toString(),
      storage_key: null,
      thumb_key: null,
      mime_type: null,
      size: null,
      width: null,
      height: null,
      external: 0,
      source_id: null,
      created_by: actor.member.id,
      created_at: at,
      deleted_at: null,
    }
    ctx.db.run(
      `INSERT INTO attachments (id, card_id, kind, name, url, storage_key, mime_type, size, external, created_by, created_at)
       VALUES (?, ?, 'link', ?, ?, NULL, NULL, NULL, 0, ?, ?)`,
      [a.id, cardId, name, a.url, actor.member.id, at],
    )
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [at, cardId])
    logActivity(ctx, {
      boardId: card.board_id,
      cardId,
      memberId: actor.member.id,
      type: 'attachment_added',
      data: { card: cardRef(card), name, kind: 'link', before: null, after: name },
    })
    return a
  })
  publish(ctx, actor, card)
  return attachmentDto(row)
}

export function removeAttachment(ctx: Ctx, actor: Actor, attachmentId: string): void {
  const a = requireAttachment(ctx, attachmentId)
  const card = getCardRow(ctx, a.card_id)
  cardWithAccess(ctx, actor.member, card.id, 'edit')
  const at = ctx.now().toISOString()
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Remove attachment from "' + card.title + '"',
      payload: { kind: 'remove_attachment', attachmentId },
      before: { cardTitle: card.title, attachmentId },
      after: { cardTitle: card.title, attachmentId, removed: true },
    }),
  )
  ctx.db.tx(() => {
    ctx.db.run('UPDATE attachments SET deleted_at = ? WHERE id = ?', [at, attachmentId])
    if (card.cover_attachment_id === attachmentId) {
      const next = ctx.db.get<{ id: string }>(
        `SELECT id FROM attachments WHERE card_id = ? AND deleted_at IS NULL AND id != ? AND storage_key IS NOT NULL
         AND mime_type LIKE 'image/%' ORDER BY created_at LIMIT 1`,
        [card.id, attachmentId],
      )
      ctx.db.run('UPDATE cards SET cover_attachment_id = ? WHERE id = ?', [card.cover_cleared ? null : next?.id ?? null, card.id])
    }
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [at, card.id])
    logActivity(ctx, {
      boardId: card.board_id,
      cardId: card.id,
      memberId: actor.member.id,
      type: 'attachment_removed',
      data: { card: cardRef(card), name: a.name, attachmentId, before: a.name, after: null },
    })
  })
  publish(ctx, actor, card)
}

export function restoreAttachment(ctx: Ctx, actor: Actor, attachmentId: string): Attachment {
  const a = ctx.db.get<AttachmentRow>('SELECT * FROM attachments WHERE id = ?', [attachmentId])
  if (!a) throw notFound('Attachment')
  const card = getCardRow(ctx, a.card_id)
  cardWithAccess(ctx, actor.member, card.id, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Restore attachment on "' + card.title + '"',
      payload: { kind: 'restore_attachment', attachmentId },
      before: { cardTitle: card.title, attachmentId },
      after: { cardTitle: card.title, attachmentId, restored: true },
    }),
  )
  if (!a.deleted_at) return attachmentDto(a)
  ctx.db.tx(() => {
    ctx.db.run('UPDATE attachments SET deleted_at = NULL WHERE id = ?', [attachmentId])
    maybeAutoCover(ctx, card, { ...a, deleted_at: null })
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [ctx.now().toISOString(), card.id])
  })
  publish(ctx, actor, card)
  return attachmentDto({ ...a, deleted_at: null })
}

function requireAttachment(ctx: Ctx, id: string): AttachmentRow {
  const a = ctx.db.get<AttachmentRow>('SELECT * FROM attachments WHERE id = ? AND deleted_at IS NULL', [id])
  if (!a) throw notFound('Attachment')
  return a
}

export function openAttachment(ctx: Ctx, member: MemberRow, attachmentId: string): { row: AttachmentRow; absolutePath: string } {
  const a = requireAttachment(ctx, attachmentId)
  const card = getCardRow(ctx, a.card_id)
  requireBoardAccess(ctx, member, card.board_id, 'view')
  if (!a.storage_key) throw notFound('File')
  if (!ctx.storage.exists(a.storage_key)) throw notFound('File')
  return { row: a, absolutePath: ctx.storage.resolve(a.storage_key) }
}

/** Metadata for the dedicated document viewer page: the attachment plus where it lives and how it can be previewed. */
export function attachmentInfo(ctx: Ctx, member: MemberRow, attachmentId: string) {
  const a = requireAttachment(ctx, attachmentId)
  const card = getCardRow(ctx, a.card_id)
  requireBoardAccess(ctx, member, card.board_id, 'view')
  const board = ctx.db.get<{ theme: string | null; title: string; thumbnail_key: string | null; background_key: string | null }>('SELECT theme, title, thumbnail_key, background_key FROM boards WHERE id = ?', [card.board_id])
  const local = a.kind === 'file' && !!a.storage_key && !a.external
  return {
    attachment: attachmentDto(a),
    boardId: card.board_id,
    boardTitle: board?.title ?? '',
    boardTheme: board?.theme ?? 'default',
    customTheme: customThemeForBoard(ctx, board?.theme),
    thumbnailThemeTokens: thumbnailThemeTokensFor(board?.thumbnail_key),
    backgroundThemeTokens: backgroundThemeTokensFor(board?.background_key),
    cardId: card.id,
    cardTitle: (card as unknown as { title: string }).title ?? '',
    office: local && isOfficeDocument(a.mime_type, a.name),
  }
}
