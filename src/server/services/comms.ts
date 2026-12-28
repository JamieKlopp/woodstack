import type { Ctx } from '../context'
import { nowIso } from '../context'
import type {
  AgentProposal,
  CommsEvent,
  CommsFrequency,
  CommsInputMode,
  CommsIntentClass,
  CommsTransmission,
  Comment,
} from '../../shared/types'
import { badRequest, notFound } from '../util/errors'
import { newId } from '../util/ids'
import { updateAgentMember } from './agents'
import { getProposal, listProposals } from './approvals'
import { recordAudit } from './auditLog'
import { addComment } from './comments'
import { commsRowToDto } from './controlTower'
import { getMember } from './members'
import { requireBoardAccess } from './permissions'
import type { Actor, CardRow } from './rows'

export interface SendCommsInput {
  frequencyType?: 'agent' | 'directed' | 'board' | 'sector' | 'all'
  frequency?: CommsFrequency
  targetAgentId?: string | null
  boardId?: string | null
  cardId?: string | null
  text: string
  mode?: CommsInputMode
  confirmAllCall?: boolean
}

export interface SendCommsResult {
  transmission: CommsTransmission
  comment: Comment | null
  recipients: string[]
  linkedProposal: AgentProposal | null
}

export interface IngestReadbackInput {
  transmissionId?: string | null
  agentMemberId?: string | null
  boardId?: string | null
  cardId?: string | null
  text: string
  intent?: CommsIntentClass
  proposalId?: string | null
  audioUrl?: string | null
}

export interface IngestReadbackResult {
  transmission: CommsTransmission
  proposal: AgentProposal | null
}

const INTENT_PATTERNS: Array<{ intent: CommsIntentClass; re: RegExp }> = [
  { intent: 'delete_card', re: /\b(delete|remove|purge|archive)\b/i },
  { intent: 'deploy', re: /\b(deploy|release|publish|rollout|push to prod|push to main)\b/i },
  { intent: 'schedule_shift', re: /\b(reschedule|shift|slip|delay|push due|move due|extend deadline|date)\b/i },
  { intent: 'move_done_blocked', re: /\b(mark done|move to done|move to blocked|complete|block)\b/i },
  { intent: 'bulk_update', re: /\b(bulk|all cards|every card|batch)\b/i },
  { intent: 'permission_change', re: /\b(permission|role|revoke|grant|admin)\b/i },
  { intent: 'external_send', re: /\b(email|slack|notify customer|external|send message)\b/i },
]

export function classifyCommsIntent(text: string, frequency: CommsFrequency): CommsIntentClass {
  if (frequency.kind === 'all') return 'all_call'
  for (const p of INTENT_PATTERNS) {
    if (p.re.test(text)) return p.intent
  }
  return 'routine'
}

function normalizeFrequency(input: SendCommsInput): CommsFrequency {
  if (input.frequency) {
    if (input.frequency.kind === 'directed') {
      if (!input.frequency.agentMemberId) throw badRequest('targetAgentId is required for directed frequency')
      return {
        kind: 'directed',
        agentMemberId: input.frequency.agentMemberId,
        ...(input.frequency.cardId ? { cardId: input.frequency.cardId } : {}),
      }
    }
    if (input.frequency.kind === 'sector') {
      if (!input.frequency.boardId) throw badRequest('boardId is required for sector frequency')
      return { kind: 'sector', boardId: input.frequency.boardId }
    }
    return { kind: 'all' }
  }
  const kind = input.frequencyType ?? (input.targetAgentId ? 'directed' : input.boardId ? 'sector' : 'all')
  if (kind === 'agent' || kind === 'directed') {
    const agentId = (input.targetAgentId ?? '').trim()
    if (!agentId) throw badRequest('targetAgentId is required for directed agent frequency')
    return {
      kind: 'directed',
      agentMemberId: agentId,
      ...(input.cardId ? { cardId: input.cardId } : {}),
    }
  }
  if (kind === 'board' || kind === 'sector') {
    const boardId = (input.boardId ?? '').trim()
    if (!boardId) throw badRequest('boardId is required for board sector frequency')
    return { kind: 'sector', boardId }
  }
  return { kind: 'all' }
}

export function sendCommsTransmission(ctx: Ctx, actor: Actor, input: SendCommsInput): SendCommsResult {
  const transcript = (input.text ?? '').trim()
  if (!transcript) throw badRequest('Transmission text cannot be empty')
  if (transcript.length > 4000) throw badRequest('Transmission text is too long (max 4000 chars)')

  const frequency = normalizeFrequency(input)
  const inputMode: CommsInputMode =
    input.mode === 'ptt' || input.mode === 'open_mic' || input.mode === 'voice' || input.mode === 'text'
      ? input.mode
      : 'text'

  let boardId: string | null = input.boardId?.trim() || null
  let cardId: string | null = input.cardId?.trim() || (frequency.kind === 'directed' ? frequency.cardId ?? null : null)
  let targetAgentId: string | null = null
  let targetAgentHandle: string | null = null
  const recipients: string[] = []

  if (frequency.kind === 'directed') {
    const agent = getMember(ctx, frequency.agentMemberId)
    if (!agent) throw notFound('Target agent')
    targetAgentId = agent.id
    targetAgentHandle = agent.username
    recipients.push(agent.id)

    // Auto-resolve to target agent's active work card if cardId was omitted
    if (!cardId) {
      const now = nowIso(ctx)
      const active = ctx.db.get<{ card_id: string; board_id: string }>(
        `SELECT card_id, board_id FROM card_active_work
         WHERE workspace_id = ? AND actor_member_id = ? AND expires_at > ?
         ORDER BY last_heartbeat_at DESC LIMIT 1`,
        [ctx.workspaceId, agent.id, now],
      )
      if (active) {
        cardId = active.card_id
        boardId = active.board_id
      } else {
        const pending = ctx.db.get<{ card_id: string | null; board_id: string }>(
          `SELECT card_id, board_id FROM agent_proposals
           WHERE workspace_id = ? AND agent_member_id = ? AND status = 'pending'
           ORDER BY created_at DESC LIMIT 1`,
          [ctx.workspaceId, agent.id],
        )
        if (pending) {
          if (pending.card_id) cardId = pending.card_id
          if (!boardId) boardId = pending.board_id
        }
      }
    }
  } else if (frequency.kind === 'sector') {
    boardId = frequency.boardId
    requireBoardAccess(ctx, actor.member, boardId, 'view')
    const boardAgents = ctx.db.all<{ id: string }>(
      `SELECT DISTINCT m.id FROM members m
       LEFT JOIN board_members bm ON bm.member_id = m.id AND bm.board_id = ?
       WHERE m.workspace_id = ? AND m.member_type = 'agent' AND m.deactivated_at IS NULL
         AND (bm.member_id IS NOT NULL OR EXISTS (SELECT 1 FROM boards b WHERE b.id = ? AND b.visibility = 'workspace'))`,
      [boardId, ctx.workspaceId, boardId],
    )
    for (const a of boardAgents) recipients.push(a.id)
  } else {
    const allAgents = ctx.db.all<{ id: string }>(
      "SELECT id FROM members WHERE workspace_id = ? AND member_type = 'agent' AND deactivated_at IS NULL",
      [ctx.workspaceId],
    )
    for (const a of allAgents) recipients.push(a.id)
  }

  // Validate cardId & resolve boardId from card
  let cardRow: CardRow | null = null
  if (cardId) {
    cardRow = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [cardId]) ?? null
    if (!cardRow) throw notFound('Card')
    boardId = cardRow.board_id
    requireBoardAccess(ctx, actor.member, boardId, 'view')
  }

  // Anchor to work: post real card comment so comment.created + mention.created webhooks fire!
  let comment: Comment | null = null
  if (cardRow && boardId) {
    try {
      const access = requireBoardAccess(ctx, actor.member, boardId, 'edit')
      if (access) {
        let commentBody = transcript
        if (targetAgentHandle) {
          const handleRe = new RegExp(`@${targetAgentHandle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
          if (!handleRe.test(commentBody)) {
            commentBody = `@${targetAgentHandle} ${commentBody}`
          }
        }
        comment = addComment(ctx, actor, cardRow.id, commentBody)
      }
    } catch {
      // Viewer-only user can still log comms without card comment write permission
      comment = null
    }
  }

  const intentClass = classifyCommsIntent(transcript, frequency)

  // Check for an existing pending proposal on this card/agent so we link instead of duplicating
  let linkedProposal: AgentProposal | null = null
  if (targetAgentId || cardId) {
    const pending = listProposals(ctx, actor, {
      status: 'pending',
      boardId: boardId ?? undefined,
      agentMemberId: targetAgentId ?? undefined,
      limit: 20,
    })
    linkedProposal =
      (cardId ? pending.find((p) => p.cardId === cardId) : undefined) ??
      (targetAgentId ? pending.find((p) => p.agentMemberId === targetAgentId) : undefined) ??
      null
  }

  const id = newId('ct')
  const createdAt = nowIso(ctx)
  const senderType: 'human' | 'agent' = actor.member.member_type === 'agent' ? 'agent' : 'human'

  ctx.db.run(
    `INSERT INTO comms_transmissions
      (id, workspace_id, sender_member_id, sender_name, sender_type, direction,
       frequency_kind, target_agent_id, board_id, card_id, comment_id,
       input_mode, transcript, intent_class, proposal_id, parent_transmission_id, created_at)
     VALUES (?, ?, ?, ?, ?, 'tx', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    [
      id,
      ctx.workspaceId,
      actor.member.id,
      actor.member.display_name,
      senderType,
      frequency.kind,
      targetAgentId,
      boardId,
      cardId,
      comment?.id ?? null,
      inputMode,
      transcript,
      intentClass,
      linkedProposal?.id ?? null,
      createdAt,
    ],
  )

  const row = ctx.db.get<any>('SELECT * FROM comms_transmissions WHERE id = ?', [id])!
  const transmission = commsRowToDto(row)

  const freqLabel =
    frequency.kind === 'directed'
      ? `@${targetAgentHandle ?? targetAgentId}`
      : frequency.kind === 'sector'
        ? `#${boardId}`
        : 'ALL-CALL'

  recordAudit(ctx, {
    actor,
    boardId,
    cardId,
    proposalId: linkedProposal?.id ?? null,
    actionType: 'comms.transmission',
    summary: `[${freqLabel}] ${transcript.slice(0, 140)}`,
    after: {
      transmissionId: id,
      frequency,
      inputMode,
      intentClass,
      commentId: comment?.id ?? null,
      recipients,
    },
  })

  const txEvent: CommsEvent = { type: 'comms.tx', transmission }
  ctx.bus.publish({
    type: 'comms',
    boardId: boardId ?? undefined,
    cardId: cardId ?? undefined,
    clientId: actor.clientId,
    commsEvent: txEvent,
  })

  const deliveredEvent: CommsEvent = {
    type: 'comms.delivered',
    transmissionId: id,
    recipients,
  }
  ctx.bus.publish({
    type: 'comms',
    boardId: boardId ?? undefined,
    cardId: cardId ?? undefined,
    clientId: actor.clientId,
    commsEvent: deliveredEvent,
  })

  return { transmission, comment, recipients, linkedProposal }
}

export function ingestCommsReadback(ctx: Ctx, actor: Actor, input: IngestReadbackInput): IngestReadbackResult {
  const text = (input.text ?? '').trim()
  if (!text) throw badRequest('Readback text cannot be empty')
  if (text.length > 4000) throw badRequest('Readback text is too long (max 4000 chars)')

  const agentMember = input.agentMemberId
    ? getMember(ctx, input.agentMemberId)
    : actor.member
  if (!agentMember) throw notFound('Agent member')

  let boardId: string | null = input.boardId?.trim() || null
  let cardId: string | null = input.cardId?.trim() || null
  let proposal: AgentProposal | null = null

  if (input.proposalId) {
    proposal = getProposal(ctx, actor, input.proposalId)
    if (!boardId) boardId = proposal.boardId
    if (!cardId) cardId = proposal.cardId
  }

  let parentTxId: string | null = input.transmissionId?.trim() || null
  if (parentTxId) {
    const parent = ctx.db.get<{ id: string; board_id: string | null; card_id: string | null }>(
      'SELECT id, board_id, card_id FROM comms_transmissions WHERE id = ? AND workspace_id = ?',
      [parentTxId, ctx.workspaceId],
    )
    if (parent) {
      if (!boardId) boardId = parent.board_id
      if (!cardId) cardId = parent.card_id
    } else {
      parentTxId = null
    }
  }

  const intent: CommsIntentClass =
    input.intent ??
    (proposal
      ? (proposal.actionType === 'agent_write' ? 'routine' : proposal.actionType)
      : 'routine')

  const id = newId('ct')
  const createdAt = nowIso(ctx)
  const senderType: 'human' | 'agent' = agentMember.member_type === 'agent' ? 'agent' : 'human'

  ctx.db.run(
    `INSERT INTO comms_transmissions
      (id, workspace_id, sender_member_id, sender_name, sender_type, direction,
       frequency_kind, target_agent_id, board_id, card_id, comment_id,
       input_mode, transcript, intent_class, proposal_id, parent_transmission_id, created_at)
     VALUES (?, ?, ?, ?, ?, 'rx', 'directed', ?, ?, ?, NULL, 'text', ?, ?, ?, ?, ?)`,
    [
      id,
      ctx.workspaceId,
      agentMember.id,
      agentMember.display_name,
      senderType,
      agentMember.id,
      boardId,
      cardId,
      text,
      intent,
      proposal?.id ?? null,
      parentTxId,
      createdAt,
    ],
  )

  const row = ctx.db.get<any>('SELECT * FROM comms_transmissions WHERE id = ?', [id])!
  const transmission = commsRowToDto(row)

  recordAudit(ctx, {
    actor: { member: agentMember, clientId: actor.clientId },
    boardId,
    cardId,
    proposalId: proposal?.id ?? null,
    actionType: 'comms.readback',
    summary: `Readback from ${agentMember.display_name}: ${text.slice(0, 140)}`,
    after: {
      transmissionId: id,
      parentTransmissionId: parentTxId,
      intent,
      proposalId: proposal?.id ?? null,
    },
  })

  const readbackEvent: CommsEvent = {
    type: 'comms.readback',
    transmissionId: id,
    transmission,
    agentMemberId: agentMember.id,
    agentName: agentMember.display_name,
    boardId,
    cardId,
    text,
    audioUrl: input.audioUrl ?? null,
    intent,
    proposalId: proposal?.id ?? null,
    proposal,
  }

  ctx.bus.publish({
    type: 'comms',
    boardId: boardId ?? undefined,
    cardId: cardId ?? undefined,
    memberId: agentMember.id,
    clientId: actor.clientId,
    commsEvent: readbackEvent,
  })

  return { transmission, proposal }
}

export function setAgentPaused(ctx: Ctx, actor: Actor, agentId: string, paused?: boolean) {
  const existing = getMember(ctx, agentId)
  if (!existing || existing.member_type !== 'agent') throw notFound('AI agent')
  const currentlyPaused = existing.status === 'suspended' || !!existing.deactivated_at
  const nextPaused = typeof paused === 'boolean' ? paused : !currentlyPaused
  const updated = updateAgentMember(ctx, actor, agentId, {
    status: nextPaused ? 'suspended' : 'active',
  })
  ctx.bus.publish({
    type: 'agent_status',
    memberId: agentId,
    clientId: actor.clientId,
    agentStatus: {
      memberId: agentId,
      paused: nextPaused,
      state: nextPaused ? 'paused' : 'idle',
    },
  })
  return { agent: updated, paused: nextPaused }
}
