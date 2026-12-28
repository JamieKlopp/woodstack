import { enforceGate, maybeGateAgentWrite } from './approvals'
import type { Ctx } from '../context'
import type { Comment } from '../../shared/types'
import { newId } from '../util/ids'
import { badRequest, forbidden, notFound } from '../util/errors'
import { logActivity } from './activity'
import { cardRef, cardWithAccess, commentDto } from './cards'
import { notify, notifyMentions } from './notifications'
import { dispatchBoardWebhookEvent } from './webhooks'
import type { Actor, CommentRow, MemberRow } from './rows'

function excerpt(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > 280 ? clean.slice(0, 279) + '…' : clean
}

function cleanBody(raw: string): string {
  const body = raw.replace(/\r\n/g, '\n').trim().slice(0, 20000)
  if (!body) throw badRequest('Comment text is required')
  return body
}

function getComment(ctx: Ctx, id: string): CommentRow {
  const row = ctx.db.get<CommentRow>('SELECT * FROM comments WHERE id = ?', [id])
  if (!row) throw notFound('Comment')
  return row
}

function canEdit(actor: Actor, comment: CommentRow, canAdmin: boolean): boolean {
  if (actor.member.role === 'admin' || canAdmin) return true
  return !!comment.member_id && comment.member_id === actor.member.id
}

/**
 * Resolves the thread a reply belongs to. The parent must be a comment on the same card.
 * Replying to a reply is flattened to that reply's top-level parent, so threads stay one level deep.
 */
function resolveThreadRoot(ctx: Ctx, cardId: string, parentCommentId: string): string {
  let current = ctx.db.get<CommentRow>('SELECT * FROM comments WHERE id = ?', [parentCommentId])
  if (!current || current.card_id !== cardId) throw badRequest('The comment you are replying to is not on this card')
  const seen = new Set<string>([current.id])
  while (current.parent_comment_id) {
    const up: CommentRow | undefined = ctx.db.get<CommentRow>('SELECT * FROM comments WHERE id = ?', [current.parent_comment_id])
    if (!up || up.card_id !== cardId || seen.has(up.id)) break
    seen.add(up.id)
    current = up
  }
  return current.id
}

/**
 * @mention handles in comment text for outbound webhooks. A handle starts at the beginning of the
 * text or after whitespace or an opening bracket/quote, so e-mail addresses (alice@example.com) are ignored.
 */
const COMMENT_MENTION_RE = /(?:^|[\s([{"'])@([\p{L}\p{N}][\p{L}\p{N}\p{M}._-]{0,63})/gu

export interface CommentMentionMember {
  id: string
  name: string
  username: string
  memberType: 'human' | 'agent'
}

/** Parses unique @handles from a comment body, preserving the order and letter case as written. */
export function parseCommentMentions(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  if (!text) return out
  for (const m of text.matchAll(COMMENT_MENTION_RE)) {
    // Trailing dots, dashes or underscores are sentence punctuation, not part of the handle.
    const handle = m[1].replace(/[._-]+$/, '')
    if (!handle) continue
    const key = handle.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(handle)
  }
  return out
}

function slugifyName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** Resolves parsed handles to active workspace members/agents by username, slugified display name, or email local-part. */
export function resolveMentionedMembers(ctx: Ctx, handles: string[]): CommentMentionMember[] {
  if (handles.length === 0) return []
  const members = ctx.db.all<MemberRow>(
    'SELECT * FROM members WHERE workspace_id = ? AND deactivated_at IS NULL ORDER BY created_at, id',
    [ctx.workspaceId],
  )
  const resolved: CommentMentionMember[] = []
  const added = new Set<string>()
  for (const raw of handles) {
    const h = raw.toLowerCase()
    const hNorm = raw
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
    const compact = hNorm.replace(/[^a-z0-9]/g, '')
    const matches = members.filter((m) => {
      const uname = (m.username ?? '').toLowerCase()
      if (uname && (uname === h || uname === hNorm)) return true
      const dname = (m.display_name ?? '').trim().toLowerCase()
      if (dname && (dname === h || dname.split(/\s+/)[0] === h)) return true
      const slug = slugifyName(m.display_name ?? '')
      if (slug && (slug === hNorm || (compact.length > 0 && slug.replace(/-/g, '') === compact))) return true
      const local = (m.email ?? '').split('@')[0]?.toLowerCase()
      return !!local && (local === h || local === hNorm)
    })
    for (const m of matches) {
      if (added.has(m.id)) continue
      added.add(m.id)
      resolved.push({
        id: m.id,
        name: m.display_name,
        username: m.username,
        memberType: m.member_type === 'agent' ? 'agent' : 'human',
      })
    }
  }
  return resolved
}

export interface ResolvedCommentMentions {
  /** Handles as written (multi-word display names kept whole), in order, deduplicated case-insensitively. */
  mentions: string[]
  members: CommentMentionMember[]
}

function isMentionStart(text: string, at: number): boolean {
  if (at === 0) return true
  return /[\s([{"']/.test(text[at - 1])
}

/**
 * Resolves @mentions in a comment body against active workspace members.
 * Supports @"Display Name", multi-word display names via longest match (@Woodstack CEO),
 * single-word Unicode handles (@josé, @агент), usernames, and hyphenated slugs (@woodstack-ceo).
 * Email addresses are ignored. Only members that actually matched are returned.
 */
export function resolveCommentMentions(ctx: Ctx, text: string): ResolvedCommentMentions {
  const mentions: string[] = []
  const seen = new Set<string>()
  const members: CommentMentionMember[] = []
  const added = new Set<string>()
  if (!text) return { mentions, members }
  const roster = ctx.db.all<MemberRow>(
    'SELECT * FROM members WHERE workspace_id = ? AND deactivated_at IS NULL ORDER BY created_at, id',
    [ctx.workspaceId],
  )
  const names = roster
    .map((m) => ({ m, name: (m.display_name ?? '').trim() }))
    .filter((x) => x.name.length > 0)
    .sort((a, b) => b.name.length - a.name.length)
  const pushMention = (handle: string) => {
    const key = handle.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    mentions.push(handle)
  }
  const pushMember = (m: MemberRow) => {
    if (added.has(m.id)) return
    added.add(m.id)
    members.push({ id: m.id, name: m.display_name, username: m.username, memberType: m.member_type === 'agent' ? 'agent' : 'human' })
  }
  const lower = text.toLowerCase()
  let i = 0
  while (i < text.length) {
    const at = text.indexOf('@', i)
    if (at < 0) break
    if (!isMentionStart(text, at)) {
      i = at + 1
      continue
    }
    const rest = text.slice(at + 1)
    // Quoted display name: @"Woodstack CEO"
    const quoted = /^["“]([^"”\n]{1,120})["”]/.exec(rest)
    if (quoted) {
      const wanted = quoted[1].trim().toLowerCase()
      const hits = roster.filter((m) => (m.display_name ?? '').trim().toLowerCase() === wanted || (m.username ?? '').toLowerCase() === wanted)
      pushMention(quoted[1].trim())
      for (const m of hits) pushMember(m)
      i = at + 1 + quoted[0].length
      continue
    }
    // Longest multi-word display name match.
    let matched: { name: string; hits: MemberRow[] } | null = null
    for (const { name } of names) {
      if (!/\s/.test(name)) continue
      const candidate = lower.slice(at + 1, at + 1 + name.length)
      if (candidate !== name.toLowerCase()) continue
      const nextCh = text[at + 1 + name.length]
      if (nextCh && /[\p{L}\p{N}\p{M}_-]/u.test(nextCh)) continue
      matched = { name: text.slice(at + 1, at + 1 + name.length), hits: roster.filter((m) => (m.display_name ?? '').trim().toLowerCase() === name.toLowerCase()) }
      break
    }
    if (matched) {
      pushMention(matched.name)
      for (const m of matched.hits) pushMember(m)
      i = at + 1 + matched.name.length
      continue
    }
    const single = /^([\p{L}\p{N}][\p{L}\p{N}\p{M}._-]{0,63})/u.exec(rest)
    if (!single) {
      i = at + 1
      continue
    }
    const handle = single[1].replace(/[._-]+$/, '')
    if (handle) {
      pushMention(handle)
      for (const m of resolveMentionedMembers(ctx, [handle])) {
        const row = roster.find((r) => r.id === m.id)
        if (row) pushMember(row)
      }
    }
    i = at + 1 + single[1].length
  }
  return { mentions, members }
}

/** Public base URL for links in webhook payloads, or null when none is configured. */
function webhookPublicBase(ctx: Ctx): string | null {
  const candidates = [process.env.PUBLIC_BASE_URL, process.env.WOODSTACK_PUBLIC_URL, ctx.config.publicUrl]
  for (const c of candidates) {
    const v = (c ?? '').trim().replace(/\/+$/, '')
    if (v && /^https?:\/\//i.test(v)) return v
  }
  return null
}

/** Deep link to a card: absolute when a public base URL is configured, otherwise a relative path. */
export function commentCardUrl(ctx: Ctx, boardId: string, cardId: string): string {
  const basePath = (ctx.config.basePath || '/').replace(/\/+$/, '')
  const rel = basePath + '/b/' + encodeURIComponent(boardId) + '/c/' + encodeURIComponent(cardId)
  const base = webhookPublicBase(ctx)
  return base ? base + rel : rel
}

function dispatchCommentWebhooks(
  ctx: Ctx,
  actor: Actor,
  card: { id: string; board_id: string; title: string },
  boardTitle: string,
  comment: CommentRow,
): void {
  try {
    const resolvedMentions = resolveCommentMentions(ctx, comment.body)
    const mentions = resolvedMentions.mentions
    const mentionedMembers = resolvedMentions.members
    const data: Record<string, unknown> = {
      boardId: card.board_id,
      boardTitle,
      cardId: card.id,
      cardTitle: card.title,
      commentId: comment.id,
      parentCommentId: comment.parent_comment_id ?? null,
      author: {
        id: actor.member.id,
        name: actor.member.display_name,
        memberType: actor.member.member_type === 'agent' ? 'agent' : 'human',
      },
      body: comment.body,
      mentions,
      mentionedMembers,
      cardUrl: commentCardUrl(ctx, card.board_id, card.id),
      createdAt: comment.created_at,
    }
    dispatchBoardWebhookEvent(ctx, card.board_id, 'comment.created', data)
    if (mentionedMembers.length > 0) dispatchBoardWebhookEvent(ctx, card.board_id, 'mention.created', data)
  } catch {
    // Webhook fan-out must never fail comment creation.
  }
}

export function addComment(
  ctx: Ctx,
  actor: Actor,
  cardId: string,
  bodyRaw: string,
  parentCommentId: string | null = null,
): Comment {
  const { card, access } = cardWithAccess(ctx, actor.member, cardId, 'edit')
  const body = cleanBody(bodyRaw)
  const parentId = parentCommentId ? resolveThreadRoot(ctx, cardId, parentCommentId) : null
  const at = ctx.now().toISOString()
  const row = ctx.db.tx(() => {
    const comment: CommentRow = {
      id: newId('cm'),
      card_id: cardId,
      member_id: actor.member.id,
      author_name: actor.member.display_name,
      body,
      source_id: null,
      created_at: at,
      edited_at: null,
      parent_comment_id: parentId,
    }
    ctx.db.run(
      `INSERT INTO comments (id, card_id, member_id, author_name, body, parent_comment_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [comment.id, cardId, comment.member_id, comment.author_name, body, parentId, at],
    )
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [at, cardId])
    logActivity(ctx, {
      boardId: card.board_id,
      cardId,
      memberId: actor.member.id,
      type: 'comment_added',
      data: { card: cardRef(card), body: excerpt(body) },
    })
    const mentioned = new Set(
      notifyMentions(ctx, { text: body, actor: actor.member, card, boardTitle: access.board.title }),
    )
    const assignees = ctx.db.all<{ member_id: string }>('SELECT member_id FROM card_members WHERE card_id = ?', [cardId])
    for (const a of assignees) {
      if (mentioned.has(a.member_id)) continue
      notify(ctx, {
        memberId: a.member_id,
        type: 'comment',
        boardId: card.board_id,
        cardId,
        actorId: actor.member.id,
        data: { cardTitle: card.title, boardTitle: access.board.title, excerpt: body.slice(0, 160) },
      })
    }
    return comment
  })
  ctx.bus.publish({ type: 'board', boardId: card.board_id, cardId, clientId: actor.clientId })
  dispatchCommentWebhooks(ctx, actor, card, access.board.title, row)
  return commentDto(row)
}

export function editComment(ctx: Ctx, actor: Actor, commentId: string, bodyRaw: string): Comment {
  const existing = getComment(ctx, commentId)
  const { card, access } = cardWithAccess(ctx, actor.member, existing.card_id, 'edit')
  if (!canEdit(actor, existing, access.canAdmin)) throw forbidden('You can only edit your own comments')
  const body = cleanBody(bodyRaw)
  if (body === existing.body) return commentDto(existing)
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Edit comment on "' + card.title + '"',
      payload: { kind: 'edit_comment', commentId, body },
      before: { cardTitle: card.title, commentId, body: existing.body.slice(0, 200) },
      after: { cardTitle: card.title, commentId, body: body.slice(0, 200) },
    }),
  )
  const at = ctx.now().toISOString()
  ctx.db.tx(() => {
    ctx.db.run('UPDATE comments SET body = ?, edited_at = ? WHERE id = ?', [body, at, commentId])
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [at, card.id])
    logActivity(ctx, {
      boardId: card.board_id,
      cardId: card.id,
      memberId: actor.member.id,
      type: 'comment_edited',
      data: { card: cardRef(card), before: excerpt(existing.body), after: excerpt(body) },
    })
    notifyMentions(ctx, {
      text: body,
      previousText: existing.body,
      actor: actor.member,
      card,
      boardTitle: access.board.title,
    })
  })
  ctx.bus.publish({ type: 'board', boardId: card.board_id, cardId: card.id, clientId: actor.clientId })
  return commentDto(getComment(ctx, commentId))
}

export function deleteComment(ctx: Ctx, actor: Actor, commentId: string): void {
  const existing = getComment(ctx, commentId)
  const { card, access } = cardWithAccess(ctx, actor.member, existing.card_id, 'edit')
  if (!canEdit(actor, existing, access.canAdmin)) throw forbidden('You can only remove your own comments')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: card.board_id,
      cardId: card.id,
      operation: 'agent_change',
      summary: 'Delete comment on "' + card.title + '"',
      payload: { kind: 'delete_comment', commentId },
      before: { cardTitle: card.title, commentId, body: existing.body.slice(0, 200) },
      after: { cardTitle: card.title, commentId, deleted: true },
    }),
  )
  ctx.db.tx(() => {
    ctx.db.run('DELETE FROM comments WHERE id = ?', [commentId])
    ctx.db.run('UPDATE cards SET updated_at = ? WHERE id = ?', [ctx.now().toISOString(), card.id])
    logActivity(ctx, {
      boardId: card.board_id,
      cardId: card.id,
      memberId: actor.member.id,
      type: 'comment_deleted',
      data: { card: cardRef(card), body: excerpt(existing.body) },
    })
  })
  ctx.bus.publish({ type: 'board', boardId: card.board_id, cardId: card.id, clientId: actor.clientId })
}
