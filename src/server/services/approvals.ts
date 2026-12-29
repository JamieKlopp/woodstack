import { recordAssignmentChange } from './assignmentWebhooks'
import type { Ctx } from '../context'
import {
  assertNoWebhookSecretUpdate,
  protectProposal,
  redactProposalData,
  relevantStoredProposal,
  storeProposalSecret,
  webhookInputForApproval,
} from '../db/proposalSecrets'
import { nowIso } from '../context'
import type {
  AgentPolicyMode,
  AgentProposal,
  ApprovalGateKey,
  ApprovalPolicyGates,
  BoardApprovalPolicy,
  DependencyType,
  PendingApprovalResponse,
  ProposalActionType,
  ProposalOperation,
  ProposalStatus,
  ScheduleRepairChange,
  WorkspaceApprovalPolicy,
} from '../../shared/types'
import { PendingApprovalError, badRequest, conflict, forbidden, notFound } from '../util/errors'
import { newId } from '../util/ids'
import { runWithApprovalAttribution } from './activity'
import { requireWorkspaceAdmin } from './admin'
import { applyDeferredWrite, undoDeferredWrite } from './deferredWrites'
import { tokenAllowedBoardIds } from './tokenScope'
import { applyAiPlan, undoAiPlanBatch, type AiPlan } from './aiPlan'
import { recordAudit } from './auditLog'
import { applyScheduleChanges } from './baselines'
import { deleteBoard, setBoardArchived } from './boards'
import {
  deleteCard,
  getCardRow,
  moveCard,
  setCardArchived,
  updateCard,
  type UpdateCardInput,
} from './cards'
import { archiveAllCards, deleteList, getListRow, setListArchived } from './lists'
import { getMember, memberDto } from './members'
import { requireBoardAccess } from './permissions'
import type { Actor, BoardRuleRow, CardDependencyRow, CardRow, MemberRow } from './rows'
import { createBoardRule, deleteBoardRule, updateBoardRule } from './rules'
import { createDependency, deleteDependency, replaceCardPredecessors } from './timeline'
import {
  createBoardWebhook,
  deleteBoardWebhook,
  updateBoardWebhook,
  type CreateWebhookInput,
  type UpdateWebhookInput,
} from './webhooks'

export const DEFAULT_APPROVAL_GATES: ApprovalPolicyGates = {
  schedule_shift: true,
  move_done_blocked: true,
  delete_card: true,
  bulk_update: true,
}

const DONE_OR_BLOCKED_LIST_RE =
  /\b(done|complete|completed|closed|shipped|finished|blocked|on[\s-]?hold|stalled|waiting)\b/i

interface ApprovalPolicyRow {
  id: string
  workspace_id: string
  board_id: string | null
  mode: 'inherit' | 'custom'
  gates_json: string
  updated_by: string | null
  updated_at: string
}

interface AgentProposalRow {
  id: string
  workspace_id: string
  board_id: string | null
  board_title?: string | null
  card_id: string | null
  card_title?: string | null
  agent_member_id: string
  agent_name?: string
  agent_username?: string
  action_type: ProposalActionType
  operation: ProposalOperation
  status: ProposalStatus
  summary: string
  payload_json: string
  before_json: string | null
  after_json: string | null
  decided_by_member_id: string | null
  decided_by_name?: string | null
  decided_at: string | null
  decision_note: string | null
  applied_at: string | null
  undone_by_member_id: string | null
  undone_by_name?: string | null
  undone_at: string | null
  created_at: string
}

function parseJsonObj(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function normalizeGates(input: unknown, fallback: ApprovalPolicyGates = DEFAULT_APPROVAL_GATES): ApprovalPolicyGates {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {}
  return {
    schedule_shift: typeof raw.schedule_shift === 'boolean' ? raw.schedule_shift : fallback.schedule_shift,
    move_done_blocked: typeof raw.move_done_blocked === 'boolean' ? raw.move_done_blocked : fallback.move_done_blocked,
    delete_card: typeof raw.delete_card === 'boolean' ? raw.delete_card : fallback.delete_card,
    bulk_update: typeof raw.bulk_update === 'boolean' ? raw.bulk_update : fallback.bulk_update,
  }
}

export function isAgentActor(actor: Actor): boolean {
  if (actor.bypassApprovalGates) return false
  return actor.member.member_type === 'agent'
}

export function isDoneOrBlockedList(title: string, stage?: string | null): boolean {
  if (stage === 'done') return true
  return DONE_OR_BLOCKED_LIST_RE.test(title)
}

export function getWorkspaceApprovalPolicy(ctx: Ctx): WorkspaceApprovalPolicy {
  const row = ctx.db.get<ApprovalPolicyRow>(
    'SELECT * FROM approval_policies WHERE workspace_id = ? AND board_id IS NULL',
    [ctx.workspaceId],
  )
  if (!row) {
    return { gates: { ...DEFAULT_APPROVAL_GATES }, updatedAt: null, updatedBy: null }
  }
  return {
    gates: normalizeGates(parseJsonObj(row.gates_json), DEFAULT_APPROVAL_GATES),
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  }
}

export function setWorkspaceApprovalPolicy(
  ctx: Ctx,
  actor: Actor,
  gatesInput: Partial<ApprovalPolicyGates>,
): WorkspaceApprovalPolicy {
  requireWorkspaceAdmin(actor)
  const before = getWorkspaceApprovalPolicy(ctx)
  const gates = normalizeGates(gatesInput, before.gates)
  const now = nowIso(ctx)
  const existing = ctx.db.get<ApprovalPolicyRow>(
    'SELECT * FROM approval_policies WHERE workspace_id = ? AND board_id IS NULL',
    [ctx.workspaceId],
  )
  if (existing) {
    ctx.db.run(
      'UPDATE approval_policies SET gates_json = ?, updated_by = ?, updated_at = ? WHERE id = ?',
      [JSON.stringify(gates), actor.member.id, now, existing.id],
    )
  } else {
    ctx.db.run(
      `INSERT INTO approval_policies (id, workspace_id, board_id, mode, gates_json, updated_by, updated_at)
       VALUES (?, ?, NULL, 'custom', ?, ?, ?)`,
      [newId('pr'), ctx.workspaceId, JSON.stringify(gates), actor.member.id, now],
    )
  }
  recordAudit(ctx, {
    actor,
    actionType: 'policy.updated',
    summary: `${actor.member.display_name} updated workspace agent approval gates`,
    before: { gates: before.gates },
    after: { gates },
  })
  ctx.bus.publish({ type: 'proposals', clientId: actor.clientId })
  return { gates, updatedAt: now, updatedBy: actor.member.id }
}

export function getBoardApprovalPolicy(ctx: Ctx, boardId: string): BoardApprovalPolicy {
  const ws = getWorkspaceApprovalPolicy(ctx)
  const row = ctx.db.get<ApprovalPolicyRow>(
    'SELECT * FROM approval_policies WHERE workspace_id = ? AND board_id = ?',
    [ctx.workspaceId, boardId],
  )
  if (!row || row.mode === 'inherit') {
    const storedGates = row ? normalizeGates(parseJsonObj(row.gates_json), ws.gates) : { ...ws.gates }
    return {
      boardId,
      mode: 'inherit',
      gates: storedGates,
      effectiveGates: { ...ws.gates },
      updatedAt: row?.updated_at ?? ws.updatedAt,
      updatedBy: row?.updated_by ?? ws.updatedBy,
    }
  }
  const customGates = normalizeGates(parseJsonObj(row.gates_json), ws.gates)
  return {
    boardId,
    mode: 'custom',
    gates: customGates,
    effectiveGates: customGates,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  }
}

export function setBoardApprovalPolicy(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  input: { mode: 'inherit' | 'custom'; gates?: Partial<ApprovalPolicyGates> },
): BoardApprovalPolicy {
  if (actor.member.member_type === 'agent') {
    throw forbidden('AI agents cannot modify approval policies')
  }
  requireBoardAccess(ctx, actor.member, boardId, 'admin')
  if (input.mode !== 'inherit' && input.mode !== 'custom') {
    throw badRequest('mode must be inherit or custom')
  }
  const before = getBoardApprovalPolicy(ctx, boardId)
  const gates = normalizeGates(input.gates, before.gates)
  const now = nowIso(ctx)
  const existing = ctx.db.get<ApprovalPolicyRow>(
    'SELECT * FROM approval_policies WHERE workspace_id = ? AND board_id = ?',
    [ctx.workspaceId, boardId],
  )
  if (existing) {
    ctx.db.run(
      'UPDATE approval_policies SET mode = ?, gates_json = ?, updated_by = ?, updated_at = ? WHERE id = ?',
      [input.mode, JSON.stringify(gates), actor.member.id, now, existing.id],
    )
  } else {
    ctx.db.run(
      `INSERT INTO approval_policies (id, workspace_id, board_id, mode, gates_json, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [newId('pr'), ctx.workspaceId, boardId, input.mode, JSON.stringify(gates), actor.member.id, now],
    )
  }
  const after = getBoardApprovalPolicy(ctx, boardId)
  recordAudit(ctx, {
    actor,
    boardId,
    actionType: 'policy.updated',
    summary: `${actor.member.display_name} updated board agent approval policy (${input.mode})`,
    before: { mode: before.mode, gates: before.effectiveGates },
    after: { mode: after.mode, gates: after.effectiveGates },
  })
  ctx.bus.publish({ type: 'proposals', boardId, clientId: actor.clientId })
  return after
}

export function resolveEffectivePolicyForAgent(
  ctx: Ctx,
  agentMember: MemberRow,
  boardId?: string,
): { mode: AgentPolicyMode; gates: ApprovalPolicyGates; allWrites: boolean } {
  const baseGates = boardId
    ? getBoardApprovalPolicy(ctx, boardId).effectiveGates
    : getWorkspaceApprovalPolicy(ctx).gates
  const dto = memberDto(agentMember)
  const override = dto.agentMeta?.approvalPolicy
  const mode: AgentPolicyMode = override?.mode ?? 'inherit'
  if (mode === 'trusted') {
    return {
      mode,
      gates: { schedule_shift: false, move_done_blocked: false, delete_card: false, bulk_update: false },
      allWrites: false,
    }
  }
  if (mode === 'all_writes') {
    return {
      mode,
      gates: { schedule_shift: true, move_done_blocked: true, delete_card: true, bulk_update: true },
      allWrites: true,
    }
  }
  if (mode === 'custom' && override?.gates) {
    return {
      mode,
      gates: normalizeGates(override.gates, baseGates),
      allWrites: false,
    }
  }
  return { mode: 'inherit', gates: baseGates, allWrites: false }
}

/**
 * Default agent approval gates are "enabled" when every default gate is on for the effective policy.
 * In that state every agent write (not just the four gated categories) pauses for human approval.
 * Turning any gate off keeps the category-specific behavior; 'all_writes' always gates every write.
 */
export function defaultGatesEnabled(gates: ApprovalPolicyGates): boolean {
  return gates.schedule_shift && gates.move_done_blocked && gates.delete_card && gates.bulk_update
}

function policyGatesAllWrites(policy: { gates: ApprovalPolicyGates; allWrites: boolean }): boolean {
  return policy.allWrites || defaultGatesEnabled(policy.gates)
}

function shouldGate(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  gateKey: ApprovalGateKey | null,
): ProposalActionType | null {
  if (!isAgentActor(actor)) return null
  const policy = resolveEffectivePolicyForAgent(ctx, actor.member, boardId)
  if (gateKey && policy.gates[gateKey]) return gateKey
  if (policyGatesAllWrites(policy)) return gateKey ?? 'agent_write'
  return null
}

function shouldGateAny(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  gateKeys: ApprovalGateKey[],
): ProposalActionType | null {
  if (!isAgentActor(actor)) return null
  const policy = resolveEffectivePolicyForAgent(ctx, actor.member, boardId)
  for (const key of gateKeys) {
    if (policy.gates[key]) return key
  }
  if (policyGatesAllWrites(policy)) return gateKeys[0] ?? 'agent_write'
  return null
}

export function enforceGate(pending: PendingApprovalResponse | null): void {
  if (pending) throw new PendingApprovalError(pending)
}

function proposalRowToDto(row: AgentProposalRow): AgentProposal {
  const relevant = relevantStoredProposal(row.operation, row.payload_json)
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    boardId: row.board_id,
    boardTitle: row.board_title ?? null,
    cardId: row.card_id,
    cardTitle: row.card_title ?? null,
    agentMemberId: row.agent_member_id,
    agentName: row.agent_name ?? 'AI Agent',
    agentUsername: row.agent_username ?? '',
    actionType: row.action_type,
    operation: row.operation,
    status: row.status,
    summary: row.summary,
    payload: redactProposalData(row.operation, relevant, parseJsonObj(row.payload_json)) ?? {},
    before: redactProposalData(row.operation, relevant, parseJsonObj(row.before_json)),
    after: redactProposalData(row.operation, relevant, parseJsonObj(row.after_json)),
    decidedByMemberId: row.decided_by_member_id,
    decidedByName: row.decided_by_name ?? null,
    decidedAt: row.decided_at,
    decisionNote: row.decision_note,
    appliedAt: row.applied_at,
    undoneByMemberId: row.undone_by_member_id,
    undoneByName: row.undone_by_name ?? null,
    undoneAt: row.undone_at,
    createdAt: row.created_at,
  }
}

const PROPOSAL_SELECT = `
  SELECT p.*,
         b.title AS board_title,
         c.title AS card_title,
         am.display_name AS agent_name,
         am.username AS agent_username,
         dm.display_name AS decided_by_name,
         um.display_name AS undone_by_name
  FROM agent_proposals p
  LEFT JOIN boards b ON b.id = p.board_id
  LEFT JOIN cards c ON c.id = p.card_id
  LEFT JOIN members am ON am.id = p.agent_member_id
  LEFT JOIN members dm ON dm.id = p.decided_by_member_id
  LEFT JOIN members um ON um.id = p.undone_by_member_id
`

function createProposal(
  ctx: Ctx,
  actor: Actor,
  input: {
    boardId: string | null
    cardId?: string | null
    actionType: ProposalActionType
    operation: ProposalOperation
    summary: string
    payload: Record<string, unknown>
    before: Record<string, unknown> | null
    after: Record<string, unknown> | null
  },
): PendingApprovalResponse {
  const id = newId('pr')
  const createdAt = nowIso(ctx)
  const stored = protectProposal(input.operation, input.payload, input.before, input.after)
  input = { ...input, payload: stored.payload, before: stored.before, after: stored.after }
  ctx.db.tx(() => {
  ctx.db.run(
    `INSERT INTO agent_proposals
      (id, workspace_id, board_id, card_id, agent_member_id, action_type, operation, status,
       summary, payload_json, before_json, after_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
    [
      id,
      ctx.workspaceId,
      input.boardId,
      input.cardId ?? null,
      actor.member.id,
      input.actionType,
      input.operation,
      input.summary,
      JSON.stringify(input.payload),
      input.before ? JSON.stringify(input.before) : null,
      input.after ? JSON.stringify(input.after) : null,
      createdAt,
    ],
  )
  storeProposalSecret(ctx.db, id, stored.secretEnc)
  })

  recordAudit(ctx, {
    actor,
    boardId: input.boardId ?? undefined,
    cardId: input.cardId ?? null,
    proposalId: id,
    actionType: 'proposal.created',
    summary: `${actor.member.display_name} proposed: ${input.summary}`,
    before: input.before,
    after: input.after,
  })

  ctx.bus.publish({
    type: 'proposals',
    boardId: input.boardId ?? undefined,
    cardId: input.cardId ?? undefined,
    clientId: actor.clientId,
  })

  return {
    pending_approval: true,
    proposal_id: id,
    status: 'pending',
    action_type: input.actionType,
    summary: input.summary,
    diff: {
      before: input.before,
      after: input.after,
    },
    message: `Action requires human approval (${input.actionType}). Queued as proposal ${id}.`,
  }
}

/**
 * Generic gate for agent writes that are not one of the four default categories (card creation,
 * copies, checklist / label / assignee edits, list edits, ...). Pauses only when the agent is in
 * 'all_writes' mode or when every default gate is enabled.
 */
export function maybeGateAgentWrite(
  ctx: Ctx,
  actor: Actor,
  input: {
    boardId: string
    cardId?: string | null
    operation: ProposalOperation
    summary: string
    payload: Record<string, unknown>
    before: Record<string, unknown> | null
    after: Record<string, unknown> | null
    access?: 'view' | 'edit' | 'admin'
  },
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  requireBoardAccess(ctx, actor.member, input.boardId, input.access ?? 'edit')
  const actionType = shouldGate(ctx, actor, input.boardId, null)
  if (!actionType) return null
  return createProposal(ctx, actor, {
    boardId: input.boardId,
    cardId: input.cardId ?? null,
    actionType,
    operation: input.operation,
    summary: input.summary,
    payload: input.payload,
    before: input.before,
    after: input.after,
  })
}

/**
 * Gate for an agent write that is not attached to an existing board (creating a board).
 * The proposal is stored with board_id NULL and is reviewed by a workspace admin.
 */
export function maybeGateWorkspaceWrite(
  ctx: Ctx,
  actor: Actor,
  input: {
    operation: ProposalOperation
    summary: string
    payload: Record<string, unknown>
    before: Record<string, unknown> | null
    after: Record<string, unknown> | null
  },
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  const policy = resolveEffectivePolicyForAgent(ctx, actor.member)
  if (!policyGatesAllWrites(policy)) return null
  return createProposal(ctx, actor, {
    boardId: null,
    cardId: null,
    actionType: 'agent_write',
    operation: input.operation,
    summary: input.summary,
    payload: input.payload,
    before: input.before,
    after: input.after,
  })
}

function requireProposalReviewAccess(
  ctx: Ctx,
  actor: Actor,
  row: AgentProposalRow,
  level: 'view' | 'edit' | 'admin',
): void {
  if (row.board_id) {
    requireBoardAccess(ctx, actor.member, row.board_id, level)
    return
  }
  if (actor.member.role !== 'admin' || actor.member.deactivated_at || actor.member.status === 'suspended') {
    throw forbidden('Only workspace admins can review workspace-level proposals')
  }
}

export function maybeGateBulkCards(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  operation: 'bulk_move_cards' | 'bulk_copy_cards',
  payload: Record<string, unknown>,
  before: Array<{ cardId: string; listId: string; index: number; title: string }>,
  targetListTitle: string,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  let actionType: ProposalActionType | null
  if (before.length > 1) {
    actionType = shouldGate(ctx, actor, boardId, 'bulk_update')
  } else {
    const target = ctx.db.get<{ title: string }>('SELECT title FROM lists WHERE id = ?', [String(payload.targetListId ?? '')])
    actionType =
      operation === 'bulk_move_cards' && target && isDoneOrBlockedList(target.title)
        ? shouldGate(ctx, actor, boardId, 'move_done_blocked')
        : shouldGate(ctx, actor, boardId, null)
  }
  if (!actionType) return null
  const verb = operation === 'bulk_move_cards' ? 'Move' : 'Copy'
  return createProposal(ctx, actor, {
    boardId,
    cardId: before.length === 1 ? before[0].cardId : null,
    actionType,
    operation,
    summary: verb + ' ' + before.length + ' card' + (before.length === 1 ? '' : 's') + ' to "' + targetListTitle + '"',
    payload: { ...payload, boardId },
    before: { count: before.length, items: before },
    after: {
      count: before.length,
      targetListId: payload.targetListId,
      targetListTitle,
      items: before.map((b) => ({ cardId: b.cardId, title: b.title, listTitle: targetListTitle })),
    },
  })
}

// ---------------------------------------------------------------------------
// Gate interceptors for each write operation
// ---------------------------------------------------------------------------

export function maybeGateCardUpdate(
  ctx: Ctx,
  actor: Actor,
  cardId: string,
  patch: UpdateCardInput,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  const card = getCardRow(ctx, cardId)
  requireBoardAccess(ctx, actor.member, card.board_id, 'edit')

  let gateKey: ApprovalGateKey | null = null
  const scheduleChanged =
    (patch.startAt !== undefined && patch.startAt !== card.start_at) ||
    (patch.dueAt !== undefined && patch.dueAt !== card.due_at) ||
    (patch.isMilestone !== undefined && Boolean(patch.isMilestone) !== Boolean(card.is_milestone)) ||
    (patch.parentCardId !== undefined && patch.parentCardId !== card.parent_card_id)

  const completionChanged =
    (patch.dueComplete !== undefined && Boolean(patch.dueComplete) !== Boolean(card.due_complete)) ||
    (patch.percentComplete !== undefined && (patch.percentComplete === 100) !== (card.percent_complete === 100))

  if (scheduleChanged) gateKey = 'schedule_shift'
  else if (completionChanged) gateKey = 'move_done_blocked'

  const actionType = shouldGate(ctx, actor, card.board_id, gateKey)
  if (!actionType) return null

  const before: Record<string, unknown> = { cardTitle: card.title }
  const after: Record<string, unknown> = { cardTitle: patch.title ?? card.title }
  const parts: string[] = []

  if (patch.title !== undefined && patch.title !== card.title) {
    before.title = card.title
    after.title = patch.title
    parts.push(`title -> "${patch.title}"`)
  }
  if (patch.startAt !== undefined && patch.startAt !== card.start_at) {
    before.startAt = card.start_at
    after.startAt = patch.startAt
    parts.push(`start date ${card.start_at ?? 'none'} -> ${patch.startAt ?? 'none'}`)
  }
  if (patch.dueAt !== undefined && patch.dueAt !== card.due_at) {
    before.dueAt = card.due_at
    after.dueAt = patch.dueAt
    parts.push(`due date ${card.due_at ?? 'none'} -> ${patch.dueAt ?? 'none'}`)
  }
  if (patch.dueComplete !== undefined && Boolean(patch.dueComplete) !== Boolean(card.due_complete)) {
    before.dueComplete = Boolean(card.due_complete)
    after.dueComplete = patch.dueComplete
    parts.push(patch.dueComplete ? 'mark complete' : 'mark incomplete')
  }
  if (patch.percentComplete !== undefined && patch.percentComplete !== card.percent_complete) {
    before.percentComplete = card.percent_complete
    after.percentComplete = patch.percentComplete
    parts.push(`progress ${card.percent_complete ?? 0}% -> ${patch.percentComplete}%`)
  }
  if (patch.isMilestone !== undefined && Boolean(patch.isMilestone) !== Boolean(card.is_milestone)) {
    before.isMilestone = Boolean(card.is_milestone)
    after.isMilestone = patch.isMilestone
    parts.push(`milestone -> ${patch.isMilestone}`)
  }
  if (patch.description !== undefined && patch.description !== card.description) {
    before.description = card.description.slice(0, 160)
    after.description = patch.description.slice(0, 160)
    parts.push('update description')
  }

  const summary =
    parts.length > 0
      ? `Update "${card.title}": ${parts.join(', ')}`
      : `Update card "${card.title}"`

  return createProposal(ctx, actor, {
    boardId: card.board_id,
    cardId: card.id,
    actionType,
    operation: 'update_card',
    summary,
    payload: { cardId: card.id, patch },
    before,
    after,
  })
}

export function maybeGateCardMove(
  ctx: Ctx,
  actor: Actor,
  cardId: string,
  input: { listId: string; index: number },
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  const card = getCardRow(ctx, cardId)
  requireBoardAccess(ctx, actor.member, card.board_id, 'edit')
  const targetList = getListRow(ctx, input.listId)
  const sourceList = getListRow(ctx, card.list_id)

  const gateKey: ApprovalGateKey | null =
    targetList.id !== sourceList.id &&
    (isDoneOrBlockedList(targetList.title) || isDoneOrBlockedList(sourceList.title))
      ? 'move_done_blocked'
      : null

  const actionType = shouldGate(ctx, actor, card.board_id, gateKey)
  if (!actionType) return null

  const siblings = ctx.db.all<{ id: string }>(
    'SELECT id FROM cards WHERE list_id = ? AND archived_at IS NULL ORDER BY position, id',
    [card.list_id],
  )
  const currentIndex = Math.max(0, siblings.findIndex((s) => s.id === card.id))

  return createProposal(ctx, actor, {
    boardId: card.board_id,
    cardId: card.id,
    actionType,
    operation: 'move_card',
    summary: `Move "${card.title}" from "${sourceList.title}" to "${targetList.title}"`,
    payload: { cardId: card.id, listId: input.listId, index: input.index },
    before: { cardTitle: card.title, listId: sourceList.id, listTitle: sourceList.title, index: currentIndex },
    after: { cardTitle: card.title, listId: targetList.id, listTitle: targetList.title, index: input.index },
  })
}

export function maybeGateCardArchive(
  ctx: Ctx,
  actor: Actor,
  cardId: string,
  archived: boolean,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  const card = getCardRow(ctx, cardId)
  requireBoardAccess(ctx, actor.member, card.board_id, 'edit')
  const gateKey: ApprovalGateKey | null = archived ? 'delete_card' : null
  const actionType = shouldGate(ctx, actor, card.board_id, gateKey)
  if (!actionType) return null

  return createProposal(ctx, actor, {
    boardId: card.board_id,
    cardId: card.id,
    actionType,
    operation: 'archive_card',
    summary: archived ? `Archive card "${card.title}"` : `Restore card "${card.title}"`,
    payload: { cardId: card.id, archived },
    before: { cardTitle: card.title, archived: Boolean(card.archived_at) },
    after: { cardTitle: card.title, archived },
  })
}

export function maybeGateCardDelete(
  ctx: Ctx,
  actor: Actor,
  cardId: string,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  const card = getCardRow(ctx, cardId)
  requireBoardAccess(ctx, actor.member, card.board_id, 'edit')
  const actionType = shouldGate(ctx, actor, card.board_id, 'delete_card')
  if (!actionType) return null
  const list = getListRow(ctx, card.list_id)

  return createProposal(ctx, actor, {
    boardId: card.board_id,
    cardId: card.id,
    actionType,
    operation: 'delete_card',
    summary: `Delete card "${card.title}" from "${list.title}"`,
    payload: { cardId: card.id },
    before: {
      cardTitle: card.title,
      listId: card.list_id,
      listTitle: list.title,
      startAt: card.start_at,
      dueAt: card.due_at,
      deleted: false,
    },
    after: { cardTitle: card.title, deleted: true },
  })
}

export function maybeGateCreateDependency(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  input: { predecessorCardId: string; successorCardId: string; depType?: DependencyType; lagDays?: number; autoSchedule?: boolean },
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  const actionType = shouldGate(ctx, actor, boardId, 'schedule_shift')
  if (!actionType) return null
  const pred = getCardRow(ctx, input.predecessorCardId)
  const succ = getCardRow(ctx, input.successorCardId)
  const depType = input.depType ?? 'FS'
  const lagDays = input.lagDays ?? 0

  return createProposal(ctx, actor, {
    boardId,
    cardId: succ.id,
    actionType,
    operation: 'create_dependency',
    summary: `Add ${depType} dependency: "${pred.title}" -> "${succ.title}"${lagDays ? ` (lag ${lagDays}d)` : ''}`,
    payload: { boardId, ...input, depType, lagDays },
    before: { dependency: null },
    after: { predecessor: pred.title, successor: succ.title, depType, lagDays },
  })
}

export function maybeGateDeleteDependency(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  depId: string,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  const existing = ctx.db.get<CardDependencyRow>(
    'SELECT * FROM card_dependencies WHERE id = ? AND board_id = ?',
    [depId, boardId],
  )
  if (!existing) throw notFound('Dependency')
  const actionType = shouldGate(ctx, actor, boardId, 'schedule_shift')
  if (!actionType) return null
  const pred = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [existing.predecessor_card_id])
  const succ = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ?', [existing.successor_card_id])

  return createProposal(ctx, actor, {
    boardId,
    cardId: existing.successor_card_id,
    actionType,
    operation: 'delete_dependency',
    summary: `Remove ${existing.dep_type} dependency: "${pred?.title ?? existing.predecessor_card_id}" -> "${succ?.title ?? existing.successor_card_id}"`,
    payload: { boardId, depId },
    before: {
      depId: existing.id,
      predecessorCardId: existing.predecessor_card_id,
      successorCardId: existing.successor_card_id,
      predecessor: pred?.title ?? existing.predecessor_card_id,
      successor: succ?.title ?? existing.successor_card_id,
      depType: existing.dep_type,
      lagDays: existing.lag_days,
    },
    after: { dependency: null },
  })
}

export function maybeGateReplacePredecessors(
  ctx: Ctx,
  actor: Actor,
  cardId: string,
  input: { predecessors: Array<{ predecessorCardId: string; depType?: DependencyType; lagDays?: number }>; autoSchedule?: boolean },
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  const card = getCardRow(ctx, cardId)
  requireBoardAccess(ctx, actor.member, card.board_id, 'edit')
  const actionType = shouldGate(ctx, actor, card.board_id, 'schedule_shift')
  if (!actionType) return null

  const existing = ctx.db.all<CardDependencyRow>(
    'SELECT * FROM card_dependencies WHERE successor_card_id = ? AND board_id = ?',
    [cardId, card.board_id],
  )
  return createProposal(ctx, actor, {
    boardId: card.board_id,
    cardId: card.id,
    actionType,
    operation: 'replace_predecessors',
    summary: `Replace predecessors on "${card.title}" (${existing.length} -> ${input.predecessors.length})`,
    payload: { cardId, ...input },
    before: {
      predecessors: existing.map((d) => ({
        predecessorCardId: d.predecessor_card_id,
        depType: d.dep_type,
        lagDays: d.lag_days,
      })),
    },
    after: { predecessors: input.predecessors },
  })
}

export function maybeGateApplySchedule(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  changes: ScheduleRepairChange[],
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  const gateKey: ApprovalGateKey = changes.length > 1 ? 'bulk_update' : 'schedule_shift'
  const actionType = shouldGate(ctx, actor, boardId, gateKey)
  if (!actionType) return null

  const beforeCards: Array<Record<string, unknown>> = []
  const afterCards: Array<Record<string, unknown>> = []
  for (const ch of changes) {
    const row = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ? AND board_id = ?', [ch.cardId, boardId])
    if (!row) continue
    beforeCards.push({ cardId: row.id, title: row.title, startAt: row.start_at, dueAt: row.due_at })
    afterCards.push({
      cardId: row.id,
      title: row.title,
      startAt: ch.startAt !== undefined ? ch.startAt : row.start_at,
      dueAt: ch.dueAt !== undefined ? ch.dueAt : row.due_at,
    })
  }

  return createProposal(ctx, actor, {
    boardId,
    cardId: changes.length === 1 ? changes[0].cardId : null,
    actionType,
    operation: 'apply_schedule',
    summary: `Apply schedule changes across ${beforeCards.length} card${beforeCards.length === 1 ? '' : 's'}`,
    payload: { boardId, changes },
    before: { count: beforeCards.length, cards: beforeCards },
    after: { count: afterCards.length, cards: afterCards },
  })
}

export interface BulkCardUpdateItem {
  cardId: string
  patch?: UpdateCardInput
  listId?: string
  index?: number
  archived?: boolean
}

export function applyBulkCardUpdates(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  updates: BulkCardUpdateItem[],
): { updatedCount: number; cardIds: string[] } {
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  enforceGate(maybeGateBulkCardUpdates(ctx, actor, boardId, updates))
  if (!Array.isArray(updates) || updates.length === 0) {
    throw badRequest('Provide at least one card update')
  }
  const updatedIds: string[] = []
  for (const item of updates) {
    const card = getCardRow(ctx, item.cardId)
    if (card.board_id !== boardId) throw badRequest('All cards in a bulk update must belong to this board')
    if (item.patch && Object.keys(item.patch).length > 0) {
      updateCard(ctx, actor, item.cardId, item.patch)
    }
    if (item.listId) {
      const targetIndex = item.index ?? 0
      moveCard(ctx, actor, item.cardId, { listId: item.listId, index: targetIndex })
    }
    if (typeof item.archived === 'boolean') {
      setCardArchived(ctx, actor, item.cardId, item.archived)
    }
    updatedIds.push(item.cardId)
  }
  return { updatedCount: updatedIds.length, cardIds: updatedIds }
}

export function maybeGateBulkCardUpdates(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  updates: BulkCardUpdateItem[],
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  if (!Array.isArray(updates) || updates.length === 0) return null
  const gateKey: ApprovalGateKey = updates.length > 1 ? 'bulk_update' : 'schedule_shift'
  const actionType = shouldGate(ctx, actor, boardId, gateKey)
  if (!actionType) return null

  const beforeItems: Array<Record<string, unknown>> = []
  const afterItems: Array<Record<string, unknown>> = []
  for (const item of updates) {
    const card = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ? AND board_id = ?', [item.cardId, boardId])
    if (!card) continue
    beforeItems.push({
      cardId: card.id,
      title: card.title,
      listId: card.list_id,
      startAt: card.start_at,
      dueAt: card.due_at,
      archived: Boolean(card.archived_at),
    })
    afterItems.push({
      cardId: card.id,
      title: item.patch?.title ?? card.title,
      listId: item.listId ?? card.list_id,
      startAt: item.patch?.startAt !== undefined ? item.patch.startAt : card.start_at,
      dueAt: item.patch?.dueAt !== undefined ? item.patch.dueAt : card.due_at,
      archived: item.archived !== undefined ? item.archived : Boolean(card.archived_at),
    })
  }

  return createProposal(ctx, actor, {
    boardId,
    cardId: updates.length === 1 ? updates[0].cardId : null,
    actionType,
    operation: 'bulk_update',
    summary: `Bulk update ${beforeItems.length} card${beforeItems.length === 1 ? '' : 's'}`,
    payload: { boardId, updates },
    before: { count: beforeItems.length, items: beforeItems },
    after: { count: afterItems.length, items: afterItems },
  })
}

export function maybeGateArchiveListCards(
  ctx: Ctx,
  actor: Actor,
  listId: string,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  const list = getListRow(ctx, listId)
  requireBoardAccess(ctx, actor.member, list.board_id, 'edit')
  const cards = ctx.db.all<{ id: string; title: string }>(
    'SELECT id, title FROM cards WHERE list_id = ? AND archived_at IS NULL ORDER BY position',
    [listId],
  )
  if (cards.length === 0) return null
  const actionType = shouldGateAny(ctx, actor, list.board_id, ['delete_card', 'bulk_update'])
  if (!actionType) return null
  return createProposal(ctx, actor, {
    boardId: list.board_id,
    cardId: null,
    actionType,
    operation: 'archive_list_cards',
    summary: `Archive all ${cards.length} card${cards.length === 1 ? '' : 's'} in list "${list.title}"`,
    payload: { listId },
    before: { listId, listTitle: list.title, openCardCount: cards.length, cardIds: cards.map((c) => c.id) },
    after: { listId, listTitle: list.title, archivedCount: cards.length },
  })
}

export function maybeGateListArchive(
  ctx: Ctx,
  actor: Actor,
  listId: string,
  archived: boolean,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  const list = getListRow(ctx, listId)
  requireBoardAccess(ctx, actor.member, list.board_id, 'edit')
  if (!!list.archived_at === archived) return null
  const actionType = archived
    ? shouldGateAny(ctx, actor, list.board_id, ['delete_card', 'bulk_update'])
    : shouldGate(ctx, actor, list.board_id, null)
  if (!actionType) return null
  const cardCount = ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cards WHERE list_id = ? AND archived_at IS NULL', [listId])?.n ?? 0
  return createProposal(ctx, actor, {
    boardId: list.board_id,
    cardId: null,
    actionType,
    operation: 'archive_list',
    summary: `${archived ? 'Archive' : 'Restore'} list "${list.title}"${archived && cardCount > 0 ? ` (${cardCount} open cards)` : ''}`,
    payload: { listId, archived },
    before: { listId, listTitle: list.title, archived: Boolean(list.archived_at), openCardCount: cardCount },
    after: { listId, listTitle: list.title, archived },
  })
}

export function maybeGateListDelete(
  ctx: Ctx,
  actor: Actor,
  listId: string,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  const list = getListRow(ctx, listId)
  requireBoardAccess(ctx, actor.member, list.board_id, 'admin')
  const actionType = shouldGateAny(ctx, actor, list.board_id, ['delete_card', 'bulk_update'])
  if (!actionType) return null
  const cardCount = ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cards WHERE list_id = ?', [listId])?.n ?? 0
  return createProposal(ctx, actor, {
    boardId: list.board_id,
    cardId: null,
    actionType,
    operation: 'delete_list',
    summary: `Permanently delete list "${list.title}" (${cardCount} cards)`,
    payload: { listId },
    before: { listId, listTitle: list.title, cardCount },
    after: { deleted: true },
  })
}

export function maybeGateBoardArchive(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  archived: boolean,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  const access = requireBoardAccess(ctx, actor.member, boardId, 'admin')
  if (!!access.board.archived_at === archived) return null
  const actionType = archived
    ? shouldGateAny(ctx, actor, boardId, ['delete_card', 'bulk_update'])
    : shouldGate(ctx, actor, boardId, null)
  if (!actionType) return null
  return createProposal(ctx, actor, {
    boardId,
    cardId: null,
    actionType,
    operation: 'archive_board',
    summary: `${archived ? 'Archive' : 'Restore'} board "${access.board.title}"`,
    payload: { boardId, archived },
    before: { boardId, boardTitle: access.board.title, archived: Boolean(access.board.archived_at) },
    after: { boardId, boardTitle: access.board.title, archived },
  })
}

export function maybeGateBoardDelete(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  const access = requireBoardAccess(ctx, actor.member, boardId, 'admin')
  const actionType = shouldGateAny(ctx, actor, boardId, ['delete_card', 'bulk_update'])
  if (!actionType) return null
  const cardCount = ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cards WHERE board_id = ?', [boardId])?.n ?? 0
  return createProposal(ctx, actor, {
    boardId,
    cardId: null,
    actionType,
    operation: 'delete_board',
    summary: `Permanently delete board "${access.board.title}" (${cardCount} cards)`,
    payload: { boardId },
    before: { boardId, boardTitle: access.board.title, cardCount },
    after: { deleted: true },
  })
}

export function maybeGateApplyAiPlan(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  plan: AiPlan,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  const actionType = shouldGateAny(ctx, actor, boardId, ['bulk_update', 'schedule_shift'])
  if (!actionType) return null
  const listCount = plan.lists?.length ?? 0
  const cardCount = (plan.lists ?? []).reduce((sum, l) => sum + (l.cards?.length ?? 0), 0)
  const depCount = plan.dependencies?.length ?? 0
  return createProposal(ctx, actor, {
    boardId,
    cardId: null,
    actionType,
    operation: 'apply_ai_plan',
    summary: `Apply AI plan (${listCount} list${listCount === 1 ? '' : 's'}, ${cardCount} card${cardCount === 1 ? '' : 's'}${depCount ? `, ${depCount} dep${depCount === 1 ? '' : 's'}` : ''})`,
    payload: { boardId, plan },
    before: { boardId },
    after: { listCount, cardCount, dependencyCount: depCount, summary: plan.summary ?? '' },
  })
}

function webhookProposalDetails(ctx: Ctx, events: unknown, filter: string | null | undefined): string {
  let text = ''
  const list = Array.isArray(events) ? events : []
  const assignment = list.includes('card.assigned') || list.includes('card.unassigned')
  if (assignment) text += ' | Events: ' + list.filter((e): e is string => typeof e === 'string').join(', ')
  if (filter !== undefined) {
    const name = filter === null ? 'Everyone' :
      (ctx.db.get<{ display_name: string }>('SELECT display_name FROM members WHERE id = ? AND workspace_id = ?', [filter, ctx.workspaceId])?.display_name ?? 'Unknown member')
    const scope = assignment ? (list.includes('mention.created') ? 'Mentions and assignments' : 'Assignments') : 'Mentions'
    text += ' | ' + scope + ': ' + name
  }
  return text
}

export function maybeGateCreateWebhook(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  input: CreateWebhookInput,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  requireBoardAccess(ctx, actor.member, boardId, 'admin')
  const actionType = shouldGateAny(ctx, actor, boardId, ['bulk_update', 'delete_card'])
  if (!actionType) return null
  const name = (input.name ?? '').trim() || 'Outbound webhook'
  return createProposal(ctx, actor, {
    boardId,
    cardId: null,
    actionType,
    operation: 'create_webhook',
    summary: `Create outbound webhook "${name}" -> ${input.url}` + webhookProposalDetails(ctx, input.events, input.mentionedUserId),
    payload: { boardId, input },
    before: null,
    after: {
    name,
    url: input.url,
    events: input.events,
    preset: input.preset ?? 'custom',
    enabled: input.enabled !== false,
    ...(input.signatureFormat !== undefined ? { signatureFormat: input.signatureFormat } : {}),
    ...(input.mentionedUserId !== undefined ? { mentionedUserId: input.mentionedUserId } : {}),
  },
  })
}

function parseStoredWebhookEvents(raw: string): unknown[] {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function maybeGateUpdateWebhook(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  webhookId: string,
  patch: UpdateWebhookInput,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  requireBoardAccess(ctx, actor.member, boardId, 'admin')
  const existing = ctx.db.get<{ id: string; name: string; url: string; preset: string; events_json: string; enabled: number; signature_format: string; mentioned_user_id: string | null }>(
    'SELECT id, name, url, preset, events_json, enabled, signature_format, mentioned_user_id FROM board_webhooks WHERE id = ? AND board_id = ?',
    [webhookId, boardId],
  )
  if (!existing) throw notFound('Webhook')
  const actionType = shouldGateAny(ctx, actor, boardId, ['bulk_update', 'delete_card'])
  if (!actionType) return null
  return createProposal(ctx, actor, {
    boardId,
    cardId: null,
    actionType,
    operation: 'update_webhook',
    summary: `Update outbound webhook "${existing.name}"` + (patch.mentionedUserId !== undefined || (Array.isArray(patch.events) && (patch.events.includes('card.assigned') || patch.events.includes('card.unassigned'))) ? webhookProposalDetails(ctx, patch.events ?? parseStoredWebhookEvents(existing.events_json), patch.mentionedUserId) : ''),
    payload: { boardId, webhookId, patch },
    before: {
      ...(patch.mentionedUserId !== undefined || patch.events !== undefined ? { events: parseStoredWebhookEvents(existing.events_json) } : {}),
      name: existing.name,
      url: existing.url,
      preset: existing.preset,
      enabled: Boolean(existing.enabled),
      ...(patch.signatureFormat !== undefined ? { signatureFormat: existing.signature_format } : {}),
      ...(patch.mentionedUserId !== undefined ? { mentionedUserId: existing.mentioned_user_id } : {}),
    },
    after: {
      ...(patch.mentionedUserId !== undefined || patch.events !== undefined ? { events: patch.events ?? parseStoredWebhookEvents(existing.events_json) } : {}),
      name: patch.name ?? existing.name,
      url: patch.url ?? existing.url,
      preset: patch.preset ?? existing.preset,
      enabled: patch.enabled !== undefined ? patch.enabled : Boolean(existing.enabled),
      ...(patch.signatureFormat !== undefined ? { signatureFormat: patch.signatureFormat } : {}),
      ...(patch.mentionedUserId !== undefined ? { mentionedUserId: patch.mentionedUserId } : {}),
    },
  })
}

export function maybeGateDeleteWebhook(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  webhookId: string,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  requireBoardAccess(ctx, actor.member, boardId, 'admin')
  const existing = ctx.db.get<{ id: string; name: string; url: string }>(
    'SELECT id, name, url FROM board_webhooks WHERE id = ? AND board_id = ?',
    [webhookId, boardId],
  )
  if (!existing) throw notFound('Webhook')
  const actionType = shouldGateAny(ctx, actor, boardId, ['delete_card', 'bulk_update'])
  if (!actionType) return null
  return createProposal(ctx, actor, {
    boardId,
    cardId: null,
    actionType,
    operation: 'delete_webhook',
    summary: `Delete outbound webhook "${existing.name}"`,
    payload: { boardId, webhookId },
    before: { webhookId, name: existing.name, url: existing.url },
    after: { deleted: true },
  })
}

export function maybeGateCreateRule(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  input: {
    name?: string
    promptText?: string
    enabled?: boolean
    triggerType: string
    condition?: unknown
    actionType: string
    action?: unknown
  },
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  const actionType = shouldGateAny(ctx, actor, boardId, ['bulk_update', 'move_done_blocked', 'schedule_shift', 'delete_card'])
  if (!actionType) return null
  const name = (input.name ?? '').trim() || `${input.triggerType} -> ${input.actionType}`
  return createProposal(ctx, actor, {
    boardId,
    cardId: null,
    actionType,
    operation: 'create_rule',
    summary: `Create automation rule "${name}"`,
    payload: { boardId, input },
    before: null,
    after: { name, triggerType: input.triggerType, actionType: input.actionType, enabled: input.enabled !== false },
  })
}

export function maybeGateUpdateRule(
  ctx: Ctx,
  actor: Actor,
  ruleId: string,
  patch: Record<string, unknown>,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  const existing = ctx.db.get<BoardRuleRow>('SELECT * FROM board_rules WHERE id = ?', [ruleId])
  if (!existing) throw notFound('Rule not found')
  requireBoardAccess(ctx, actor.member, existing.board_id, 'edit')
  const actionType = shouldGateAny(ctx, actor, existing.board_id, ['bulk_update', 'move_done_blocked', 'schedule_shift', 'delete_card'])
  if (!actionType) return null
  return createProposal(ctx, actor, {
    boardId: existing.board_id,
    cardId: null,
    actionType,
    operation: 'update_rule',
    summary: `Update automation rule "${existing.name}"`,
    payload: { ruleId, patch },
    before: { name: existing.name, enabled: Boolean(existing.enabled), triggerType: existing.trigger_type, actionType: existing.action_type },
    after: { ...patch },
  })
}

export function maybeGateDeleteRule(
  ctx: Ctx,
  actor: Actor,
  ruleId: string,
): PendingApprovalResponse | null {
  if (!isAgentActor(actor)) return null
  const existing = ctx.db.get<BoardRuleRow>('SELECT * FROM board_rules WHERE id = ?', [ruleId])
  if (!existing) throw notFound('Rule not found')
  requireBoardAccess(ctx, actor.member, existing.board_id, 'edit')
  const actionType = shouldGateAny(ctx, actor, existing.board_id, ['delete_card', 'bulk_update'])
  if (!actionType) return null
  return createProposal(ctx, actor, {
    boardId: existing.board_id,
    cardId: null,
    actionType,
    operation: 'delete_rule',
    summary: `Delete automation rule "${existing.name}"`,
    payload: { ruleId },
    before: { ruleId, name: existing.name, triggerType: existing.trigger_type, actionType: existing.action_type },
    after: { deleted: true },
  })
}

// ---------------------------------------------------------------------------
// Querying Proposals
// ---------------------------------------------------------------------------

export interface ListProposalsQuery {
  boardId?: string
  status?: ProposalStatus | 'all'
  agentMemberId?: string
  limit?: number
}

export function listProposals(ctx: Ctx, actor: Actor, query: ListProposalsQuery = {}): AgentProposal[] {
  const isWsAdmin = actor.member.role === 'admin' && !actor.member.deactivated_at && actor.member.status !== 'suspended'
  if (query.boardId) {
    requireBoardAccess(ctx, actor.member, query.boardId, 'view')
  }

  const where: string[] = ['p.workspace_id = ?']
  const params: (string | number | null)[] = [ctx.workspaceId]

  if (query.boardId) {
    where.push('p.board_id = ?')
    params.push(query.boardId)
  } else if (!isWsAdmin) {
    where.push(
      `(p.board_id IN (
          SELECT b.id FROM boards b
          LEFT JOIN board_members bm ON bm.board_id = b.id AND bm.member_id = ?
          WHERE b.workspace_id = ? AND (b.visibility = 'workspace' OR bm.member_id IS NOT NULL)
        ) OR p.agent_member_id = ?)`,
    )
    params.push(actor.member.id, ctx.workspaceId, actor.member.id)
  }

  const tokenBoards = tokenAllowedBoardIds()
  if (tokenBoards !== null) {
    where.push(tokenBoards.length ? `p.board_id IN (${tokenBoards.map(() => '?').join(', ')})` : '0')
    params.push(...tokenBoards)
  }

  if (query.status && query.status !== 'all') {
    where.push('p.status = ?')
    params.push(query.status)
  }
  if (query.agentMemberId) {
    where.push('p.agent_member_id = ?')
    params.push(query.agentMemberId)
  }

  const limit = Math.min(Math.max(query.limit ?? 100, 1), 200)
  const rows = ctx.db.all<AgentProposalRow>(
    `${PROPOSAL_SELECT} WHERE ${where.join(' AND ')} ORDER BY p.created_at DESC LIMIT ?`,
    [...params, limit],
  )
  return rows.map(proposalRowToDto)
}

export function getProposal(ctx: Ctx, actor: Actor, proposalId: string): AgentProposal {
  const row = ctx.db.get<AgentProposalRow>(
    `${PROPOSAL_SELECT} WHERE p.id = ? AND p.workspace_id = ?`,
    [proposalId, ctx.workspaceId],
  )
  if (!row) throw notFound('Proposal')
  requireProposalReviewAccess(ctx, actor, row, 'view')
  return proposalRowToDto(row)
}

// ---------------------------------------------------------------------------
// Human-Only Approve / Reject / Undo
// ---------------------------------------------------------------------------

function requireHumanReviewer(actor: Actor): void {
  if (actor.member.member_type === 'agent') {
    throw forbidden('AI agents cannot approve, reject, or undo proposals. A human member must review.')
  }
}

export async function approveProposal(
  ctx: Ctx,
  actor: Actor,
  proposalId: string,
  note?: string | null,
): Promise<AgentProposal> {
  requireHumanReviewer(actor)
  const row = ctx.db.get<AgentProposalRow>(
    `${PROPOSAL_SELECT} WHERE p.id = ? AND p.workspace_id = ?`,
    [proposalId, ctx.workspaceId],
  )
  if (!row) throw notFound('Proposal')
  requireProposalReviewAccess(ctx, actor, row, row.operation === 'archive_board' || row.operation === 'delete_board' ? 'admin' : 'edit')
  if (row.status !== 'pending') {
    throw conflict(`Proposal is already ${row.status}`)
  }

  const agent = getMember(ctx, row.agent_member_id)
  const agentName = agent?.display_name ?? row.agent_name ?? 'AI Agent'
  const execActor: Actor = { member: actor.member, clientId: actor.clientId, bypassApprovalGates: true }
  const payload = parseJsonObj(row.payload_json) ?? {}
  let undoSnapshot: Record<string, unknown> | null = parseJsonObj(row.before_json)
  let boardDeleted = false

  await runWithApprovalAttribution(
    {
      agentMemberId: row.agent_member_id,
      agentName,
      approverMemberId: actor.member.id,
      approverName: actor.member.display_name,
      proposalId: row.id,
    },
    async () => {
      switch (row.operation) {
        case 'update_card': {
          const cardId = String(payload.cardId ?? row.card_id ?? '')
          const patch = (payload.patch ?? {}) as UpdateCardInput
          const beforeCard = getCardRow(ctx, cardId)
          undoSnapshot = {
            ...(undoSnapshot ?? {}),
            _undo: {
              title: beforeCard.title,
              description: beforeCard.description,
              startAt: beforeCard.start_at,
              dueAt: beforeCard.due_at,
              dueComplete: Boolean(beforeCard.due_complete),
              percentComplete: beforeCard.percent_complete,
              isMilestone: Boolean(beforeCard.is_milestone),
              parentCardId: beforeCard.parent_card_id,
            },
          }
          updateCard(ctx, execActor, cardId, patch)
          break
        }
        case 'move_card': {
          const cardId = String(payload.cardId ?? row.card_id ?? '')
          const beforeCard = getCardRow(ctx, cardId)
          const siblings = ctx.db.all<{ id: string }>(
            'SELECT id FROM cards WHERE list_id = ? AND archived_at IS NULL ORDER BY position, id',
            [beforeCard.list_id],
          )
          const currentIndex = Math.max(0, siblings.findIndex((s) => s.id === beforeCard.id))
          undoSnapshot = {
            ...(undoSnapshot ?? {}),
            _undo: { listId: beforeCard.list_id, index: currentIndex },
          }
          moveCard(ctx, execActor, cardId, {
            listId: String(payload.listId),
            index: Number(payload.index ?? 0),
          })
          break
        }
        case 'archive_card': {
          const cardId = String(payload.cardId ?? row.card_id ?? '')
          const beforeCard = getCardRow(ctx, cardId)
          undoSnapshot = {
            ...(undoSnapshot ?? {}),
            _undo: { archived: Boolean(beforeCard.archived_at) },
          }
          setCardArchived(ctx, execActor, cardId, Boolean(payload.archived))
          break
        }
        case 'delete_card': {
          const cardId = String(payload.cardId ?? row.card_id ?? '')
          const beforeCard = getCardRow(ctx, cardId)
          const cardMembers = ctx.db.all<{ member_id: string }>('SELECT member_id FROM card_members WHERE card_id = ?', [cardId])
          const cardLabels = ctx.db.all<{ label_id: string }>('SELECT label_id FROM card_labels WHERE card_id = ?', [cardId])
          undoSnapshot = {
            ...(undoSnapshot ?? {}),
            _undo: {
              card: beforeCard,
              memberIds: cardMembers.map((m) => m.member_id),
              labelIds: cardLabels.map((l) => l.label_id),
            },
          }
          if (!beforeCard.archived_at) setCardArchived(ctx, execActor, cardId, true)
          await deleteCard(ctx, execActor, cardId)
          break
        }
        case 'archive_list_cards': {
          const listId = String(payload.listId ?? '')
          const archivedIds = archiveAllCards(ctx, execActor, listId)
          undoSnapshot = {
            ...(undoSnapshot ?? {}),
            _undo: { archivedCardIds: archivedIds },
          }
          break
        }
        case 'archive_list': {
          const listId = String(payload.listId ?? '')
          const beforeList = getListRow(ctx, listId)
          undoSnapshot = {
            ...(undoSnapshot ?? {}),
            _undo: { listId, archived: Boolean(beforeList.archived_at) },
          }
          setListArchived(ctx, execActor, listId, Boolean(payload.archived))
          break
        }
        case 'delete_list': {
          const listId = String(payload.listId ?? '')
          const beforeList = getListRow(ctx, listId)
          if (!beforeList.archived_at) setListArchived(ctx, execActor, listId, true)
          await deleteList(ctx, execActor, listId)
          break
        }
        case 'archive_board': {
          const boardId = String(payload.boardId ?? row.board_id)
          const access = requireBoardAccess(ctx, actor.member, boardId, 'admin')
          undoSnapshot = {
            ...(undoSnapshot ?? {}),
            _undo: { boardId, archived: Boolean(access.board.archived_at) },
          }
          setBoardArchived(ctx, execActor, boardId, Boolean(payload.archived))
          break
        }
        case 'delete_board': {
          const boardId = String(payload.boardId ?? row.board_id)
          const access = requireBoardAccess(ctx, actor.member, boardId, 'admin')
          if (!access.board.archived_at) setBoardArchived(ctx, execActor, boardId, true)
          await deleteBoard(ctx, execActor, boardId)
          boardDeleted = true
          break
        }
        case 'apply_ai_plan': {
          const boardId = String(payload.boardId ?? row.board_id)
          const plan = payload.plan as AiPlan
          const res = applyAiPlan(ctx, boardId, actor.member.id, plan, { bypassApprovalGates: true })
          undoSnapshot = {
            ...(undoSnapshot ?? {}),
            _undo: { batchId: res.batchId },
          }
          break
        }
        case 'create_webhook': {
          const boardId = String(payload.boardId ?? row.board_id)
          const current = ctx.db.get<{ status: string }>('SELECT status FROM agent_proposals WHERE id = ?', [row.id])
          if (!current || current.status !== 'pending') throw conflict('Proposal is no longer pending')
          const input = webhookInputForApproval(ctx.db, row.id, payload) as unknown as CreateWebhookInput
          const res = createBoardWebhook(ctx, execActor, boardId, input)
          undoSnapshot = {
            ...(undoSnapshot ?? {}),
            _undo: { createdWebhookId: res.webhook.id },
          }
          break
        }
        case 'update_webhook': {
          const boardId = String(payload.boardId ?? row.board_id)
          assertNoWebhookSecretUpdate(payload.patch)
          const webhookId = String(payload.webhookId ?? '')
          const prev = ctx.db.get<{ name: string; url: string; preset: string; events_json: string; enabled: number; signature_format: string; mentioned_user_id: string | null }>(
            'SELECT name, url, preset, events_json, enabled, signature_format, mentioned_user_id FROM board_webhooks WHERE id = ? AND board_id = ?',
            [webhookId, boardId],
          )
          if (prev) {
            undoSnapshot = {
              ...(undoSnapshot ?? {}),
              _undo: {
                webhookId,
                name: prev.name,
                url: prev.url,
                preset: prev.preset,
                events: JSON.parse(prev.events_json),
                enabled: Boolean(prev.enabled),
                signatureFormat: prev.signature_format,
                mentionedUserId: prev.mentioned_user_id ?? null,
              },
            }
          }
          updateBoardWebhook(ctx, execActor, boardId, webhookId, (payload.patch ?? {}) as UpdateWebhookInput)
          break
        }
        case 'delete_webhook': {
          const boardId = String(payload.boardId ?? row.board_id)
          const webhookId = String(payload.webhookId ?? '')
          deleteBoardWebhook(ctx, execActor, boardId, webhookId)
          break
        }
        case 'create_rule': {
          const boardId = String(payload.boardId ?? row.board_id)
          const input = (payload.input ?? {}) as any
          const created = createBoardRule(ctx, execActor, boardId, input)
          undoSnapshot = {
            ...(undoSnapshot ?? {}),
            _undo: { createdRuleId: created.id },
          }
          break
        }
        case 'update_rule': {
          const ruleId = String(payload.ruleId ?? '')
          const prev = ctx.db.get<BoardRuleRow>('SELECT * FROM board_rules WHERE id = ?', [ruleId])
          if (prev) {
            undoSnapshot = {
              ...(undoSnapshot ?? {}),
              _undo: {
                ruleId,
                name: prev.name,
                enabled: Boolean(prev.enabled),
                triggerType: prev.trigger_type,
                condition: JSON.parse(prev.condition_json),
                actionType: prev.action_type,
                action: JSON.parse(prev.action_json),
              },
            }
          }
          updateBoardRule(ctx, execActor, ruleId, (payload.patch ?? {}) as any)
          break
        }
        case 'delete_rule': {
          const ruleId = String(payload.ruleId ?? '')
          deleteBoardRule(ctx, execActor, ruleId)
          break
        }
        case 'create_dependency': {
          const res = createDependency(ctx, execActor, (row.board_id ?? ''), {
            predecessorCardId: String(payload.predecessorCardId),
            successorCardId: String(payload.successorCardId),
            depType: payload.depType as DependencyType | undefined,
            lagDays: typeof payload.lagDays === 'number' ? payload.lagDays : undefined,
            autoSchedule: typeof payload.autoSchedule === 'boolean' ? payload.autoSchedule : undefined,
          })
          undoSnapshot = {
            ...(undoSnapshot ?? {}),
            _undo: { createdDepId: res.dependency.id },
          }
          break
        }
        case 'delete_dependency': {
          const depId = String(payload.depId)
          const dep = ctx.db.get<CardDependencyRow>(
            'SELECT * FROM card_dependencies WHERE id = ? AND board_id = ?',
            [depId, row.board_id ?? ''],
          )
          if (dep) {
            undoSnapshot = {
              ...(undoSnapshot ?? {}),
              _undo: {
                predecessorCardId: dep.predecessor_card_id,
                successorCardId: dep.successor_card_id,
                depType: dep.dep_type,
                lagDays: dep.lag_days,
              },
            }
            deleteDependency(ctx, execActor, row.board_id ?? '', depId)
          }
          break
        }
        case 'replace_predecessors': {
          const cardId = String(payload.cardId ?? row.card_id ?? '')
          const existing = ctx.db.all<CardDependencyRow>(
            'SELECT * FROM card_dependencies WHERE successor_card_id = ? AND board_id = ?',
            [cardId, row.board_id ?? ''],
          )
          undoSnapshot = {
            ...(undoSnapshot ?? {}),
            _undo: {
              predecessors: existing.map((d) => ({
                predecessorCardId: d.predecessor_card_id,
                depType: d.dep_type,
                lagDays: d.lag_days,
              })),
            },
          }
          replaceCardPredecessors(ctx, execActor, cardId, {
            predecessors: Array.isArray(payload.predecessors) ? (payload.predecessors as any) : [],
            autoSchedule: typeof payload.autoSchedule === 'boolean' ? payload.autoSchedule : undefined,
          })
          break
        }
        case 'apply_schedule': {
          const changes = Array.isArray(payload.changes) ? (payload.changes as ScheduleRepairChange[]) : []
          const prevDates = changes
            .map((ch) => ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ? AND board_id = ?', [ch.cardId, row.board_id ?? '']))
            .filter((c): c is CardRow => !!c)
            .map((c) => ({ cardId: c.id, startAt: c.start_at, dueAt: c.due_at }))
          undoSnapshot = { ...(undoSnapshot ?? {}), _undo: { changes: prevDates } }
          applyScheduleChanges(ctx, execActor, row.board_id ?? '', changes)
          break
        }
        case 'bulk_update': {
          const updates = Array.isArray(payload.updates) ? (payload.updates as BulkCardUpdateItem[]) : []
          const prevItems = updates
            .map((u) => ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ? AND board_id = ?', [u.cardId, row.board_id ?? '']))
            .filter((c): c is CardRow => !!c)
            .map((c) => ({
              cardId: c.id,
              patch: {
                title: c.title,
                description: c.description,
                startAt: c.start_at,
                dueAt: c.due_at,
                dueComplete: Boolean(c.due_complete),
                percentComplete: c.percent_complete,
              },
              listId: c.list_id,
              archived: Boolean(c.archived_at),
            }))
          undoSnapshot = { ...(undoSnapshot ?? {}), _undo: { updates: prevItems } }
          applyBulkCardUpdates(ctx, execActor, row.board_id ?? '', updates)
          break
        }
        case 'create_card':
        case 'copy_card':
        case 'bulk_move_cards':
        case 'bulk_copy_cards':
        case 'agent_change': {
          const undoData = await applyDeferredWrite(ctx, execActor, row.operation, payload)
          undoSnapshot = { ...(undoSnapshot ?? {}), _undo: undoData }
          if (Array.isArray(undoData.createdCardIds) && typeof undoData.createdCardIds[0] === 'string' && !row.card_id) {
            ctx.db.run('UPDATE agent_proposals SET card_id = ? WHERE id = ?', [undoData.createdCardIds[0], row.id])
          }
          break
        }
        default:
          throw badRequest(`Unsupported proposal operation: ${String(row.operation)}`)
      }
    },
  )

  const now = nowIso(ctx)
  const cleanNote = note?.trim() ? note.trim().slice(0, 500) : null

  if (boardDeleted) {
    recordAudit(ctx, {
      actorMemberId: row.agent_member_id,
      actorType: 'agent',
      actorName: agentName,
      approverMemberId: actor.member.id,
      approverName: actor.member.display_name,
      boardId: null,
      cardId: null,
      proposalId: null,
      actionType: 'proposal.approved',
      summary: `Approved ${agentName}'s proposal: ${row.summary}`,
      before: parseJsonObj(row.before_json),
      after: parseJsonObj(row.after_json),
    })
    ctx.bus.publish({ type: 'proposals', clientId: actor.clientId })
    return {
      ...proposalRowToDto(row),
      status: 'approved',
      decidedByMemberId: actor.member.id,
      decidedByName: actor.member.display_name,
      decidedAt: now,
      decisionNote: cleanNote,
      appliedAt: now,
    }
  }

  ctx.db.run(
    `UPDATE agent_proposals
     SET status = 'approved', decided_by_member_id = ?, decided_at = ?, decision_note = ?, applied_at = ?, before_json = ?
     WHERE id = ?`,
    [
      actor.member.id,
      now,
      cleanNote,
      now,
      undoSnapshot ? JSON.stringify(undoSnapshot) : row.before_json,
      row.id,
    ],
  )

  recordAudit(ctx, {
    actorMemberId: row.agent_member_id,
    actorType: 'agent',
    actorName: agentName,
    approverMemberId: actor.member.id,
    approverName: actor.member.display_name,
    boardId: row.board_id ?? undefined,
    cardId: row.card_id,
    proposalId: row.id,
    actionType: 'proposal.approved',
    summary: `Approved ${agentName}'s proposal: ${row.summary}`,
    before: parseJsonObj(row.before_json),
    after: parseJsonObj(row.after_json),
  })

  ctx.bus.publish({ type: 'proposals', boardId: row.board_id ?? undefined, cardId: row.card_id ?? undefined, clientId: actor.clientId })
  ctx.bus.publish({ type: 'board', boardId: row.board_id ?? undefined, cardId: row.card_id ?? undefined, clientId: actor.clientId })

  return getProposal(ctx, actor, row.id)
}

export function rejectProposal(
  ctx: Ctx,
  actor: Actor,
  proposalId: string,
  note?: string | null,
): AgentProposal {
  requireHumanReviewer(actor)
  const row = ctx.db.get<AgentProposalRow>(
    `${PROPOSAL_SELECT} WHERE p.id = ? AND p.workspace_id = ?`,
    [proposalId, ctx.workspaceId],
  )
  if (!row) throw notFound('Proposal')
  requireProposalReviewAccess(ctx, actor, row, row.operation === 'archive_board' || row.operation === 'delete_board' ? 'admin' : 'edit')
  if (row.status !== 'pending') {
    throw conflict(`Proposal is already ${row.status}`)
  }

  const now = nowIso(ctx)
  const cleanNote = note?.trim() ? note.trim().slice(0, 500) : null
  ctx.db.run(
    `UPDATE agent_proposals
     SET status = 'rejected', decided_by_member_id = ?, decided_at = ?, decision_note = ?
     WHERE id = ?`,
    [actor.member.id, now, cleanNote, row.id],
  )

  const agent = getMember(ctx, row.agent_member_id)
  recordAudit(ctx, {
    actorMemberId: row.agent_member_id,
    actorType: 'agent',
    actorName: agent?.display_name ?? row.agent_name ?? 'AI Agent',
    approverMemberId: actor.member.id,
    approverName: actor.member.display_name,
    boardId: row.board_id ?? undefined,
    cardId: row.card_id,
    proposalId: row.id,
    actionType: 'proposal.rejected',
    summary: `Rejected ${agent?.display_name ?? 'AI Agent'}'s proposal: ${row.summary}${cleanNote ? ` (${cleanNote})` : ''}`,
    before: parseJsonObj(row.before_json),
    after: parseJsonObj(row.after_json),
  })

  ctx.bus.publish({ type: 'proposals', boardId: row.board_id ?? undefined, cardId: row.card_id ?? undefined, clientId: actor.clientId })
  return getProposal(ctx, actor, row.id)
}

export function undoProposal(
  ctx: Ctx,
  actor: Actor,
  proposalId: string,
  note?: string | null,
): AgentProposal {
  requireHumanReviewer(actor)
  const row = ctx.db.get<AgentProposalRow>(
    `${PROPOSAL_SELECT} WHERE p.id = ? AND p.workspace_id = ?`,
    [proposalId, ctx.workspaceId],
  )
  if (!row) throw notFound('Proposal')
  requireProposalReviewAccess(ctx, actor, row, row.operation === 'archive_board' || row.operation === 'delete_board' ? 'admin' : 'edit')
  if (row.status !== 'approved') {
    throw conflict('Only approved proposals can be undone')
  }

  const execActor: Actor = { member: actor.member, clientId: actor.clientId, bypassApprovalGates: true }
  const payload = parseJsonObj(row.payload_json) ?? {}
  const beforeObj = parseJsonObj(row.before_json) ?? {}
  const undo = (beforeObj._undo && typeof beforeObj._undo === 'object' ? beforeObj._undo : beforeObj) as Record<string, any>

  switch (row.operation) {
    case 'archive_list_cards': {
      const ids = Array.isArray(undo.archivedCardIds) ? (undo.archivedCardIds as string[]) : []
      for (const id of ids) {
        if (ctx.db.get('SELECT id FROM cards WHERE id = ?', [id])) {
          setCardArchived(ctx, execActor, id, false)
        }
      }
      break
    }
    case 'archive_list': {
      const listId = String(undo.listId ?? payload.listId ?? '')
      if (listId && ctx.db.get('SELECT id FROM lists WHERE id = ?', [listId])) {
        setListArchived(ctx, execActor, listId, Boolean(undo.archived))
      }
      break
    }
    case 'archive_board': {
      const boardId = String(undo.boardId ?? payload.boardId ?? row.board_id)
      if (boardId && ctx.db.get('SELECT id FROM boards WHERE id = ?', [boardId])) {
        setBoardArchived(ctx, execActor, boardId, Boolean(undo.archived))
      }
      break
    }
    case 'apply_ai_plan': {
      const batchId = typeof undo.batchId === 'string' ? undo.batchId : ''
      if (batchId) undoAiPlanBatch(ctx, execActor, row.board_id ?? '', batchId)
      break
    }
    case 'create_webhook': {
      const id = typeof undo.createdWebhookId === 'string' ? undo.createdWebhookId : ''
      if (id && ctx.db.get('SELECT id FROM board_webhooks WHERE id = ?', [id])) {
        deleteBoardWebhook(ctx, execActor, row.board_id ?? '', id)
      }
      break
    }
    case 'update_webhook': {
      const id = typeof undo.webhookId === 'string' ? undo.webhookId : String(payload.webhookId ?? '')
      if (id && ctx.db.get('SELECT id FROM board_webhooks WHERE id = ?', [id])) {
        updateBoardWebhook(ctx, execActor, row.board_id ?? '', id, {
          name: typeof undo.name === 'string' ? undo.name : undefined,
          url: typeof undo.url === 'string' ? undo.url : undefined,
          preset: typeof undo.preset === 'string' ? (undo.preset as any) : undefined,
          events: Array.isArray(undo.events) ? undo.events : undefined,
          enabled: typeof undo.enabled === 'boolean' ? undo.enabled : undefined,
          ...(undo.signatureFormat === 'woodstack' || undo.signatureFormat === 'stripe' ? { signatureFormat: undo.signatureFormat } : {}),
          ...(typeof undo.mentionedUserId === 'string' || undo.mentionedUserId === null ? { mentionedUserId: undo.mentionedUserId as string | null } : {}),
        })
      }
      break
    }
    case 'create_rule': {
      const id = typeof undo.createdRuleId === 'string' ? undo.createdRuleId : ''
      if (id && ctx.db.get('SELECT id FROM board_rules WHERE id = ?', [id])) {
        deleteBoardRule(ctx, execActor, id)
      }
      break
    }
    case 'update_rule': {
      const id = typeof undo.ruleId === 'string' ? undo.ruleId : String(payload.ruleId ?? '')
      if (id && ctx.db.get('SELECT id FROM board_rules WHERE id = ?', [id])) {
        updateBoardRule(ctx, execActor, id, {
          name: typeof undo.name === 'string' ? undo.name : undefined,
          enabled: typeof undo.enabled === 'boolean' ? undo.enabled : undefined,
          triggerType: undo.triggerType,
          condition: undo.condition,
          actionType: undo.actionType,
          action: undo.action,
        })
      }
      break
    }
    case 'update_card': {
      const cardId = String(payload.cardId ?? row.card_id ?? '')
      updateCard(ctx, execActor, cardId, {
        title: typeof undo.title === 'string' ? undo.title : undefined,
        description: typeof undo.description === 'string' ? undo.description : undefined,
        startAt: 'startAt' in undo ? (undo.startAt ?? null) : undefined,
        dueAt: 'dueAt' in undo ? (undo.dueAt ?? null) : undefined,
        dueComplete: typeof undo.dueComplete === 'boolean' ? undo.dueComplete : undefined,
        percentComplete: typeof undo.percentComplete === 'number' ? undo.percentComplete : undefined,
        isMilestone: typeof undo.isMilestone === 'boolean' ? undo.isMilestone : undefined,
        parentCardId: 'parentCardId' in undo ? (undo.parentCardId ?? null) : undefined,
        autoSchedule: typeof undo.autoSchedule === 'boolean' ? undo.autoSchedule : undefined,
      })
      break
    }
    case 'move_card': {
      const cardId = String(payload.cardId ?? row.card_id ?? '')
      if (typeof undo.listId === 'string') {
        moveCard(ctx, execActor, cardId, { listId: undo.listId, index: Number(undo.index ?? 0) })
      }
      break
    }
    case 'archive_card': {
      const cardId = String(payload.cardId ?? row.card_id ?? '')
      setCardArchived(ctx, execActor, cardId, Boolean(undo.archived))
      break
    }
    case 'delete_card': {
      const savedCard = undo.card as CardRow | undefined
      if (!savedCard) throw badRequest('Missing card snapshot for undo')
      ctx.db.tx(() => {
        ctx.db.run(
          `INSERT INTO cards
            (id, board_id, list_id, number, title, description, position, due_at, due_complete, start_at,
             cover_attachment_id, cover_size, cover_color, source_id, archived_at, created_at, updated_at,
             parent_card_id, percent_complete, is_milestone, timeline_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            savedCard.id,
            savedCard.board_id,
            savedCard.list_id,
            savedCard.number,
            savedCard.title,
            savedCard.description,
            savedCard.position,
            savedCard.due_at,
            savedCard.due_complete,
            savedCard.start_at,
            savedCard.cover_attachment_id,
            savedCard.cover_size,
            savedCard.cover_color,
            savedCard.source_id,
            savedCard.archived_at,
            savedCard.created_at,
            nowIso(ctx),
            savedCard.parent_card_id ?? null,
            savedCard.percent_complete ?? 0,
            savedCard.is_milestone ?? 0,
            savedCard.timeline_order ?? null,
          ],
        )
        const memberIds = Array.isArray(undo.memberIds) ? (undo.memberIds as string[]) : []
        for (const mid of memberIds) {
          if (ctx.db.get('SELECT id FROM members WHERE id = ?', [mid])) {
            const inserted = ctx.db.run('INSERT OR IGNORE INTO card_members (card_id, member_id, added_at) VALUES (?, ?, ?)', [savedCard.id, mid, ctx.now().toISOString()])
            if (inserted.changes && !savedCard.archived_at) recordAssignmentChange(ctx, execActor, savedCard.id, mid, 'card.assigned')
          }
        }
        const labelIds = Array.isArray(undo.labelIds) ? (undo.labelIds as string[]) : []
        for (const lid of labelIds) {
          ctx.db.run('INSERT OR IGNORE INTO card_labels (card_id, label_id) VALUES (?, ?)', [savedCard.id, lid])
        }
        ctx.db.run('UPDATE agent_proposals SET card_id = ? WHERE id = ?', [savedCard.id, row.id])
      })
      break
    }
    case 'create_dependency': {
      if (typeof undo.createdDepId === 'string') {
        try {
          deleteDependency(ctx, execActor, row.board_id ?? '', undo.createdDepId)
        } catch {
          /* already removed */
        }
      }
      break
    }
    case 'delete_dependency': {
      if (typeof undo.predecessorCardId === 'string' && typeof undo.successorCardId === 'string') {
        createDependency(ctx, execActor, (row.board_id ?? ''), {
          predecessorCardId: undo.predecessorCardId,
          successorCardId: undo.successorCardId,
          depType: undo.depType as DependencyType | undefined,
          lagDays: typeof undo.lagDays === 'number' ? undo.lagDays : 0,
        })
      }
      break
    }
    case 'replace_predecessors': {
      const cardId = String(payload.cardId ?? row.card_id ?? '')
      replaceCardPredecessors(ctx, execActor, cardId, {
        predecessors: Array.isArray(undo.predecessors) ? undo.predecessors : [],
      })
      break
    }
    case 'apply_schedule': {
      const prevChanges = Array.isArray(undo.changes) ? (undo.changes as ScheduleRepairChange[]) : []
      if (prevChanges.length > 0) applyScheduleChanges(ctx, execActor, row.board_id ?? '', prevChanges)
      break
    }
    case 'bulk_update': {
      const prevUpdates = Array.isArray(undo.updates) ? (undo.updates as BulkCardUpdateItem[]) : []
      if (prevUpdates.length > 0) applyBulkCardUpdates(ctx, execActor, row.board_id ?? '', prevUpdates)
      break
    }
    case 'create_card':
    case 'copy_card':
    case 'bulk_move_cards':
    case 'bulk_copy_cards':
    case 'agent_change': {
      undoDeferredWrite(ctx, execActor, row.operation, payload, undo, parseJsonObj(row.before_json))
      break
    }
  }

  const now = nowIso(ctx)
  ctx.db.run(
    `UPDATE agent_proposals
     SET status = 'undone', undone_by_member_id = ?, undone_at = ?
     WHERE id = ?`,
    [actor.member.id, now, row.id],
  )

  const agent = getMember(ctx, row.agent_member_id)
  recordAudit(ctx, {
    actorMemberId: row.agent_member_id,
    actorType: 'agent',
    actorName: agent?.display_name ?? row.agent_name ?? 'AI Agent',
    approverMemberId: actor.member.id,
    approverName: actor.member.display_name,
    boardId: row.board_id ?? undefined,
    cardId: row.card_id,
    proposalId: row.id,
    actionType: 'proposal.undone',
    summary: `Undid ${agent?.display_name ?? 'AI Agent'}'s approved proposal: ${row.summary}${note ? ` (${note})` : ''}`,
    before: parseJsonObj(row.after_json),
    after: parseJsonObj(row.before_json),
  })

  ctx.bus.publish({ type: 'proposals', boardId: row.board_id ?? undefined, cardId: row.card_id ?? undefined, clientId: actor.clientId })
  ctx.bus.publish({ type: 'board', boardId: row.board_id ?? undefined, cardId: row.card_id ?? undefined, clientId: actor.clientId })

  return getProposal(ctx, actor, row.id)
}
