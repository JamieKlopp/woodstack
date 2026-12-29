import { recordAssignmentChange } from './assignmentWebhooks'
import { canAssignMember } from './assignments'
import type { Ctx } from '../context'
import { rejectCredentialFields } from '../db/proposalSecrets'
import type {
  BoardRule,
  RuleActionConfig,
  RuleActionType,
  RuleCondition,
  RuleTriggerType,
} from '../../shared/types'
import { badRequest, notFound } from '../util/errors'
import { newId } from '../util/ids'
import { requireBoardAccess } from './permissions'
import { enforceGate, maybeGateCreateRule, maybeGateDeleteRule, maybeGateUpdateRule } from './approvals'
import { extractJsonObject } from './aiPlan'
import { generateWithProvider, resolveAiProvider, type AiCallOptions } from './aiProviders'
import { normalizeCustomFieldValue } from './customFields'
import type { Actor, BoardRuleRow, CardRow, CustomFieldDefRow } from './rows'

const VALID_TRIGGERS = new Set<RuleTriggerType>([
  'card_created',
  'card_moved',
  'due_date_set',
  'dependency_unblocked',
])

const VALID_ACTIONS = new Set<RuleActionType>([
  'move_to_list',
  'add_label',
  'assign_member',
  'set_due_complete',
  'set_custom_field',
  'notify_webhook',
])

/** Strict max-depth = 1 loop guard so rule actions never re-trigger rules. */
let ruleExecutionDepth = 0

function ruleDto(row: BoardRuleRow): BoardRule {
  let condition: RuleCondition = {}
  let action: RuleActionConfig = {}
  try {
    const c = JSON.parse(row.condition_json)
    if (c && typeof c === 'object') condition = c as RuleCondition
  } catch {
    condition = {}
  }
  try {
    const a = JSON.parse(row.action_json)
    if (a && typeof a === 'object') action = a as RuleActionConfig
  } catch {
    action = {}
  }
  return {
    id: row.id,
    boardId: row.board_id,
    name: row.name,
    promptText: row.prompt_text,
    enabled: !!row.enabled,
    triggerType: row.trigger_type as RuleTriggerType,
    condition,
    actionType: row.action_type as RuleActionType,
    action,
    runCount: row.run_count ?? 0,
    lastRunAt: row.last_run_at ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** SSRF guard for notify_webhook: allows only public http/https URLs and rejects loopback/private/link-local hosts. */
export function isSafePublicWebhookUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return false
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    return false
  }
  // IPv4 literal check
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    if (a === 10) return false
    if (a === 127) return false
    if (a === 0) return false
    if (a === 169 && b === 254) return false
    if (a === 172 && b >= 16 && b <= 31) return false
    if (a === 192 && b === 168) return false
    if (a === 100 && b >= 64 && b <= 127) return false
  }
  // IPv6 private/link-local prefixes
  if (host.includes(':')) {
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80') || host.startsWith('::ffff:127.')) {
      return false
    }
  }
  return true
}

export interface DraftBoardRule {
  name: string
  promptText: string
  triggerType: RuleTriggerType
  condition: RuleCondition
  actionType: RuleActionType
  action: RuleActionConfig
}

function validateRuleInput(input: {
  name?: string
  triggerType: string
  condition?: RuleCondition
  actionType: string
  action?: RuleActionConfig
}) {
  if (!VALID_TRIGGERS.has(input.triggerType as RuleTriggerType)) {
    throw badRequest('triggerType must be card_created, card_moved, due_date_set, or dependency_unblocked')
  }
  if (!VALID_ACTIONS.has(input.actionType as RuleActionType)) {
    throw badRequest('actionType must be move_to_list, add_label, assign_member, set_due_complete, set_custom_field, or notify_webhook')
  }
  const action = input.action ?? {}
  if (input.actionType === 'notify_webhook') {
    if (!action.webhookUrl || !isSafePublicWebhookUrl(action.webhookUrl)) {
      throw badRequest('Webhook URL must be a public http(s) URL (private/loopback hosts are blocked)')
    }
  }
}

export function listBoardRules(ctx: Ctx, actor: Actor, boardId: string): BoardRule[] {
  requireBoardAccess(ctx, actor.member, boardId, 'view')
  return ctx.db
    .all<BoardRuleRow>('SELECT * FROM board_rules WHERE board_id = ? ORDER BY created_at DESC, id DESC', [boardId])
    .map(ruleDto)
}

export function createBoardRule(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  input: {
    name?: string
    promptText?: string
    enabled?: boolean
    triggerType: RuleTriggerType
    condition?: RuleCondition
    actionType: RuleActionType
    action?: RuleActionConfig
  },
): BoardRule {
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  validateRuleInput(input)
  rejectCredentialFields(input.condition, 'condition')
  rejectCredentialFields(input.action, 'action')
  enforceGate(maybeGateCreateRule(ctx, actor, boardId, input))
  const now = ctx.now().toISOString()
  const name = (input.name ?? '').trim() || `${input.triggerType} → ${input.actionType}`
  if (name.length > 160) throw badRequest('Rule name must be at most 160 characters')
  const id = newId('rl')
  ctx.db.run(
    `INSERT INTO board_rules
     (id, board_id, name, prompt_text, enabled, trigger_type, condition_json, action_type, action_json, run_count, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    [
      id,
      boardId,
      name,
      (input.promptText ?? '').trim().slice(0, 1000),
      input.enabled === false ? 0 : 1,
      input.triggerType,
      JSON.stringify(input.condition ?? {}),
      input.actionType,
      JSON.stringify(input.action ?? {}),
      actor.member.id,
      now,
      now,
    ],
  )
  ctx.bus.publish({ type: 'board', boardId, clientId: actor.clientId })
  return ruleDto(ctx.db.get<BoardRuleRow>('SELECT * FROM board_rules WHERE id = ?', [id])!)
}

export function updateBoardRule(
  ctx: Ctx,
  actor: Actor,
  ruleId: string,
  patch: Partial<{
    name: string
    enabled: boolean
    triggerType: RuleTriggerType
    condition: RuleCondition
    actionType: RuleActionType
    action: RuleActionConfig
  }>,
): BoardRule {
  const existing = ctx.db.get<BoardRuleRow>('SELECT * FROM board_rules WHERE id = ?', [ruleId])
  if (!existing) throw notFound('Rule not found')
  requireBoardAccess(ctx, actor.member, existing.board_id, 'edit')
  rejectCredentialFields(patch.condition, 'condition')
  rejectCredentialFields(patch.action, 'action')
  enforceGate(maybeGateUpdateRule(ctx, actor, ruleId, patch as Record<string, unknown>))
  const cur = ruleDto(existing)
  const nextTrigger = patch.triggerType ?? cur.triggerType
  const nextActionType = patch.actionType ?? cur.actionType
  const nextAction = patch.action ?? cur.action
  validateRuleInput({ triggerType: nextTrigger, actionType: nextActionType, action: nextAction })

  const now = ctx.now().toISOString()
  ctx.db.run(
    `UPDATE board_rules
     SET name = ?, enabled = ?, trigger_type = ?, condition_json = ?, action_type = ?, action_json = ?, updated_at = ?
     WHERE id = ?`,
    [
      patch.name !== undefined ? patch.name.trim() || cur.name : cur.name,
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled,
      nextTrigger,
      JSON.stringify(patch.condition ?? cur.condition),
      nextActionType,
      JSON.stringify(nextAction),
      now,
      ruleId,
    ],
  )
  ctx.bus.publish({ type: 'board', boardId: existing.board_id, clientId: actor.clientId })
  return ruleDto(ctx.db.get<BoardRuleRow>('SELECT * FROM board_rules WHERE id = ?', [ruleId])!)
}

export function deleteBoardRule(ctx: Ctx, actor: Actor, ruleId: string): void {
  const existing = ctx.db.get<BoardRuleRow>('SELECT * FROM board_rules WHERE id = ?', [ruleId])
  if (!existing) throw notFound('Rule not found')
  requireBoardAccess(ctx, actor.member, existing.board_id, 'edit')
  enforceGate(maybeGateDeleteRule(ctx, actor, ruleId))
  ctx.db.run('DELETE FROM board_rules WHERE id = ?', [ruleId])
  ctx.bus.publish({ type: 'board', boardId: existing.board_id, clientId: actor.clientId })
}

/** Deterministic plain-English parser so Prompt-to-Rule works out of the box with zero API keys. */
export function parsePromptToRuleDeterministic(prompt: string): DraftBoardRule {
  const raw = prompt.trim()
  const lower = raw.toLowerCase()

  // 1. Trigger + Condition
  let triggerType: RuleTriggerType = 'card_moved'
  const condition: RuleCondition = {}

  if (/\b(unblock|unblocked|predecessor|dependency\s+unblocked)\b/i.test(lower)) {
    triggerType = 'dependency_unblocked'
  } else if (/\b(due\s*date\s+(is\s+)?set|due\s*date\s+added|given\s+a\s+due\s*date)\b/i.test(lower)) {
    triggerType = 'due_date_set'
    condition.hasDueDate = true
  } else if (/\b(creat(ed|es)|added|new\s+card|new\s+task)\b/i.test(lower) && !/\bmov(e|ed|es)\b/i.test(lower)) {
    triggerType = 'card_created'
  } else {
    triggerType = 'card_moved'
  }

  // Extract list name in trigger clause (before comma or "then")
  const clauseSplit = raw.split(/,|\bthen\b/i)
  const triggerPart = clauseSplit[0] ?? raw
  const actionPart = clauseSplit.slice(1).join(' ').trim() || raw

  const movedToMatch = triggerPart.match(/(?:moves?\s+to|moved\s+to|enters?|in\s+list|in\s+column)\s+["']?([A-Za-z0-9 _-]+?)["']?$/i)
  if (movedToMatch && movedToMatch[1]) {
    condition.listName = movedToMatch[1].trim()
  }
  const labelCondMatch = triggerPart.match(/(?:with\s+label|labeled|tagged)\s+["']?([A-Za-z0-9 _-]+?)["']?(?:\s|$)/i)
  if (labelCondMatch && labelCondMatch[1]) {
    condition.labelName = labelCondMatch[1].trim()
  }

  // 2. Action — explicit action phrases checked in strict precedence so "add the label" never falls through to mark complete
  let actionType: RuleActionType = 'set_due_complete'
  const action: RuleActionConfig = {}

  const cleanCaptured = (s: string | undefined): string =>
    (s ?? '')
      .trim()
      .replace(/^["']+|["']+$/g, '')
      .replace(/[.!?]+$/, '')
      .trim()

  const webhookMatch = actionPart.match(/(https?:\/\/[^\s"']+)/i)
  const addLabelMatch = actionPart.match(
    /(?:\b(?:add|apply|attach)\s+(?:the\s+|a\s+)?label(?:\s+(?:called|named))?|\b(?:tag|label)(?:\s+(?:it|the\s+card|the\s+task|card|task))?(?:\s+(?:with|as))?)\s+["']?([A-Za-z0-9 _-]+?)["']?(?:\s+label)?(?:[.!?]|\s*$)/i,
  )
  const assignMatch = actionPart.match(
    /\bassign(?:\s+(?:it|the\s+card|the\s+task|card|task))?(?:\s+to)?\s+@?["']?([A-Za-z0-9 ._@-]+?)["']?(?:[.!?]|\s*$)/i,
  )
  const moveMatch = actionPart.match(
    /\bmove(?:\s+(?:it|the\s+card|the\s+task|card|task))?\s+to\s+(?:(?:the\s+)?(?:list|column)\s+)?["']?([A-Za-z0-9 _-]+?)["']?(?:\s+(?:list|column))?(?:[.!?]|\s*$)/i,
  )
  const setFieldExplicitMatch = actionPart.match(
    /\bset\s+(?:the\s+)?(?:custom\s+)?field\s+["']?([^"']+?)["']?\s+(?:to|=)\s+["']?([^"'.!?]+?)["']?(?:[.!?]|\s*$)/i,
  )
  const setFieldShortMatch = actionPart.match(
    /\bset\s+(?:the\s+)?["']?([A-Za-z][A-Za-z0-9 _-]{0,40}?)["']?\s+(?:to|=)\s+["']?([^"'.!?]+?)["']?(?:[.!?]|\s*$)/i,
  )

  if (webhookMatch && /\b(webhook|notify|post|ping)\b/i.test(actionPart)) {
    actionType = 'notify_webhook'
    action.webhookUrl = webhookMatch[1]
  } else if (addLabelMatch) {
    actionType = 'add_label'
    action.labelName = cleanCaptured(addLabelMatch[1]) || 'Automated'
  } else if (assignMatch) {
    actionType = 'assign_member'
    action.memberName = cleanCaptured(assignMatch[1])
  } else if (moveMatch) {
    actionType = 'move_to_list'
    action.listName = cleanCaptured(moveMatch[1]) || 'Done'
  } else if (
    setFieldExplicitMatch ||
    (setFieldShortMatch && !/^(due|due\s+complete|complete|done|incomplete)$/i.test(cleanCaptured(setFieldShortMatch[1])))
  ) {
    const m = setFieldExplicitMatch ?? setFieldShortMatch!
    actionType = 'set_custom_field'
    action.fieldName = cleanCaptured(m[1]) || 'Status'
    const rawVal = cleanCaptured(m[2])
    if (rawVal.toLowerCase() === 'true') action.fieldValue = true
    else if (rawVal.toLowerCase() === 'false') action.fieldValue = false
    else if (rawVal !== '' && !Number.isNaN(Number(rawVal))) action.fieldValue = Number(rawVal)
    else action.fieldValue = rawVal
  } else if (/\b(mark\s+(?:(?:it|the\s+card|the\s+task|card|task|due)\s+)?(?:as\s+)?incomplete|unmark\s+complete|reopen)\b/i.test(actionPart)) {
    actionType = 'set_due_complete'
    action.dueComplete = false
  } else if (/\b(mark\s+(?:(?:it|the\s+card|the\s+task|card|task|due)\s+)?(?:as\s+)?(?:complete|completed|done|finished)|complete\s+(?:due|card|task)|check\s+due)\b/i.test(actionPart)) {
    actionType = 'set_due_complete'
    action.dueComplete = true
  } else {
    actionType = 'set_due_complete'
    action.dueComplete = true
  }

  const name = raw.length <= 80 ? raw : `${raw.slice(0, 77)}…`
  return { name, promptText: raw, triggerType, condition, actionType, action }
}

const RULE_GEN_SYSTEM_PROMPT = [
  'You convert a plain-English board automation request into a compact deterministic Woodstack rule JSON object.',
  'Respond with ONE JSON object and nothing else:',
  '{',
  '  "name": string,',
  '  "triggerType": "card_created" | "card_moved" | "due_date_set" | "dependency_unblocked",',
  '  "condition": { "listName"?: string, "labelName"?: string, "hasDueDate"?: boolean },',
  '  "actionType": "move_to_list" | "add_label" | "assign_member" | "set_due_complete" | "set_custom_field" | "notify_webhook",',
  '  "action": { "listName"?: string, "labelName"?: string, "memberName"?: string, "dueComplete"?: boolean, "fieldName"?: string, "fieldValue"?: string | number | boolean, "webhookUrl"?: string }',
  '}',
  'Action mapping rules (strict):',
  '- "add label X" / "add the label X" / "tag X" -> actionType: "add_label", action: { "labelName": "X" } (NEVER set_due_complete).',
  '- "assign to X" / "assign X" -> actionType: "assign_member", action: { "memberName": "X" }.',
  '- "move to X" / "move card to X" -> actionType: "move_to_list", action: { "listName": "X" }.',
  '- "set <field> to <value>" -> actionType: "set_custom_field", action: { "fieldName": "<field>", "fieldValue": <value> }.',
  '- "mark complete" / "mark done" -> actionType: "set_due_complete", action: { "dueComplete": true }.',
  '- "mark incomplete" -> actionType: "set_due_complete", action: { "dueComplete": false }.',
].join('\n')

export async function generateRuleFromPrompt(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  prompt: string,
  opts: AiCallOptions & { env?: NodeJS.ProcessEnv } = {},
): Promise<{ rule: DraftBoardRule; source: 'ai' | 'heuristic' }> {
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  const trimmed = prompt.trim()
  if (!trimmed) throw badRequest('Please enter a plain-English rule description')

  const fallback = parsePromptToRuleDeterministic(trimmed)
  const env = opts.env ?? process.env
  const resolved = resolveAiProvider(ctx, env)
  const provider = resolved.provider

  if (
    (provider === 'gemini' || provider === 'openai' || provider === 'anthropic' || provider === 'xai' || provider === 'ollama') &&
    resolved.ready &&
    !resolved.keyUnreadable
  ) {
    try {
      const lists = ctx.db.all<{ title: string }>('SELECT title FROM lists WHERE board_id = ? AND archived_at IS NULL', [boardId]).map((l) => l.title)
      const labels = ctx.db.all<{ name: string }>('SELECT name FROM labels WHERE board_id = ?', [boardId]).map((l) => l.name)
      const raw = await generateWithProvider(
        {
          provider,
          model: resolved.model,
          baseUrl: resolved.baseUrl,
          apiKey: resolved.apiKey,
          system: RULE_GEN_SYSTEM_PROMPT,
          user: `Board lists: ${JSON.stringify(lists)}\nBoard labels: ${JSON.stringify(labels)}\nRule: ${trimmed}`,
        },
        { fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs ?? 45_000 },
      )
      const parsed = JSON.parse(extractJsonObject(raw)) as Record<string, unknown>
      if (
        parsed &&
        typeof parsed === 'object' &&
        VALID_TRIGGERS.has(parsed.triggerType as RuleTriggerType) &&
        VALID_ACTIONS.has(parsed.actionType as RuleActionType)
      ) {
        const draft: DraftBoardRule = {
          name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim().slice(0, 120) : fallback.name,
          promptText: trimmed,
          triggerType: parsed.triggerType as RuleTriggerType,
          condition: parsed.condition && typeof parsed.condition === 'object' ? (parsed.condition as RuleCondition) : {},
          actionType: parsed.actionType as RuleActionType,
          action: parsed.action && typeof parsed.action === 'object' ? (parsed.action as RuleActionConfig) : {},
        }
        validateRuleInput(draft)
        return { rule: draft, source: 'ai' }
      }
    } catch {
      // Fall back cleanly to deterministic parser
    }
  }

  return { rule: fallback, source: 'heuristic' }
}

/**
 * Evaluates all enabled rules for a board/trigger locally with zero token cost.
 * Protected by strict max-depth = 1 recursion guard so rule actions never re-trigger rules.
 */
export function evaluateBoardRules(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  trigger: RuleTriggerType,
  cardId: string,
): number {
  if (ruleExecutionDepth >= 1) return 0

  const rows = ctx.db.all<BoardRuleRow>(
    'SELECT * FROM board_rules WHERE board_id = ? AND trigger_type = ? AND enabled = 1 ORDER BY created_at ASC',
    [boardId, trigger],
  )
  if (rows.length === 0) return 0

  const card = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ? AND board_id = ? AND archived_at IS NULL', [
    cardId,
    boardId,
  ])
  if (!card) return 0

  const list = ctx.db.get<{ id: string; title: string }>('SELECT id, title FROM lists WHERE id = ?', [card.list_id])
  const cardLabels = ctx.db
    .all<{ name: string }>(
      'SELECT l.name FROM card_labels cl JOIN labels l ON l.id = cl.label_id WHERE cl.card_id = ?',
      [cardId],
    )
    .map((r) => r.name.trim().toLowerCase())

  let executed = 0
  ruleExecutionDepth++
  try {
    const now = ctx.now().toISOString()
    for (const row of rows) {
      const rule = ruleDto(row)
      // Check conditions
      if (rule.condition.listName) {
        if (!list || list.title.trim().toLowerCase() !== rule.condition.listName.trim().toLowerCase()) continue
      }
      if (rule.condition.labelName) {
        if (!cardLabels.includes(rule.condition.labelName.trim().toLowerCase())) continue
      }
      if (rule.condition.hasDueDate === true && !card.due_at) continue
      if (rule.condition.hasDueDate === false && card.due_at) continue

      let didRun = false
      switch (rule.actionType) {
        case 'set_due_complete': {
          const val = rule.action.dueComplete === false ? 0 : 1
          ctx.db.run('UPDATE cards SET due_complete = ?, updated_at = ? WHERE id = ?', [val, now, cardId])
          didRun = true
          break
        }
        case 'move_to_list': {
          const targetName = rule.action.listName?.trim()
          if (targetName) {
            const targetList = ctx.db.get<{ id: string }>(
              'SELECT id FROM lists WHERE board_id = ? AND archived_at IS NULL AND lower(trim(title)) = lower(?)',
              [boardId, targetName],
            )
            if (targetList && targetList.id !== card.list_id) {
              const maxPos = ctx.db.get<{ m: number | null }>(
                'SELECT MAX(position) AS m FROM cards WHERE list_id = ? AND archived_at IS NULL',
                [targetList.id],
              )?.m
              ctx.db.run('UPDATE cards SET list_id = ?, position = ?, updated_at = ? WHERE id = ?', [
                targetList.id,
                (maxPos ?? 0) + 65536,
                now,
                cardId,
              ])
              didRun = true
            }
          }
          break
        }
        case 'add_label': {
          const labelName = rule.action.labelName?.trim()
          if (labelName) {
            let lb = ctx.db.get<{ id: string }>(
              'SELECT id FROM labels WHERE board_id = ? AND lower(trim(name)) = lower(?)',
              [boardId, labelName],
            )
            if (!lb) {
              const lid = newId('lb')
              ctx.db.run('INSERT INTO labels (id, board_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)', [
                lid,
                boardId,
                labelName,
                'orange',
                now,
              ])
              lb = { id: lid }
            }
            ctx.db.run('INSERT OR IGNORE INTO card_labels (card_id, label_id) VALUES (?, ?)', [cardId, lb.id])
            didRun = true
          }
          break
        }
        case 'assign_member': {
          const who = rule.action.memberName?.trim()
          if (who) {
            const member = ctx.db.get<{ id: string }>(
              `SELECT id FROM members WHERE workspace_id = ? AND deactivated_at IS NULL
               AND (lower(username) = lower(?) OR lower(display_name) = lower(?))`,
              [ctx.workspaceId, who, who],
            )
            if (member && canAssignMember(ctx, boardId, member.id)) {
              const inserted = ctx.db.run('INSERT OR IGNORE INTO card_members (card_id, member_id, added_at) VALUES (?, ?, ?)', [cardId, member.id, now])
              if (inserted.changes) recordAssignmentChange(ctx, actor, cardId, member.id, 'card.assigned')
              didRun = true
            }
          }
          break
        }
        case 'set_custom_field': {
          const fieldName = rule.action.fieldName?.trim()
          if (fieldName) {
            const field = ctx.db.get<CustomFieldDefRow>(
              'SELECT * FROM custom_field_defs WHERE board_id = ? AND lower(trim(name)) = lower(?)',
              [boardId, fieldName],
            )
            if (field) {
              try {
                const normalized = normalizeCustomFieldValue(field.field_type, rule.action.fieldValue ?? null)
                if (normalized === null) {
                  ctx.db.run('DELETE FROM card_custom_values WHERE card_id = ? AND field_id = ?', [cardId, field.id])
                } else {
                  ctx.db.run(
                    'INSERT INTO card_custom_values (card_id, field_id, value_json) VALUES (?, ?, ?) ON CONFLICT(card_id, field_id) DO UPDATE SET value_json = excluded.value_json',
                    [cardId, field.id, JSON.stringify(normalized)],
                  )
                }
                didRun = true
              } catch {
                // Ignore invalid value for field type
              }
            }
          }
          break
        }
        case 'notify_webhook': {
          const url = rule.action.webhookUrl
          if (url && isSafePublicWebhookUrl(url)) {
            didRun = true
            // Fire-and-forget public webhook with short timeout; never blocks DB mutation
            void fetch(url, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                event: trigger,
                ruleId: rule.id,
                ruleName: rule.name,
                boardId,
                cardId,
                cardTitle: card.title,
                triggeredBy: actor.member.username,
                at: now,
              }),
              signal: AbortSignal.timeout(5000),
            }).catch(() => undefined)
          }
          break
        }
      }

      if (didRun) {
        ctx.db.run('UPDATE board_rules SET run_count = run_count + 1, last_run_at = ?, updated_at = ? WHERE id = ?', [
          now,
          now,
          rule.id,
        ])
        executed++
      }
    }
  } finally {
    ruleExecutionDepth--
  }

  return executed
}

/** Checks if completing a card unblocked any successor cards (all their predecessors now due_complete=1) and fires dependency_unblocked rules. */
export function evaluateDependencyUnblockedRules(ctx: Ctx, actor: Actor, boardId: string, completedCardId: string): void {
  if (ruleExecutionDepth >= 1) return
  const successors = ctx.db.all<{ successor_card_id: string }>(
    'SELECT DISTINCT successor_card_id FROM card_dependencies WHERE board_id = ? AND predecessor_card_id = ?',
    [boardId, completedCardId],
  )
  for (const s of successors) {
    const remaining = ctx.db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM card_dependencies d
       JOIN cards c ON c.id = d.predecessor_card_id
       WHERE d.board_id = ? AND d.successor_card_id = ? AND c.archived_at IS NULL AND c.due_complete = 0`,
      [boardId, s.successor_card_id],
    )?.cnt
    if ((remaining ?? 0) === 0) {
      evaluateBoardRules(ctx, actor, boardId, 'dependency_unblocked', s.successor_card_id)
    }
  }
}
