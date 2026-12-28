import type { Ctx } from '../context'
import type {
  BaselineEntry,
  BoardBaseline,
  CardDependency,
  CardSummary,
  ScheduleRepairChange,
  ScheduleRepairOption,
  ScheduleRepairProposal,
} from '../../shared/types'
import { addDays, dayDiff, localDay, todayKey } from '../../shared/schedule'
import { buildTimelineTree, cardDayBounds, computeConstrainedDates, computeCriticalPath, computeSummaryRollups, dayKeyToIso } from '../../shared/cpm'
import { badRequest, notFound } from '../util/errors'
import { newId } from '../util/ids'
import { requireBoardAccess } from './permissions'
import { enforceGate, maybeGateAgentWrite, maybeGateApplySchedule } from './approvals'
import { extractJsonObject } from './aiPlan'
import { generateWithProvider, resolveAiProvider, type AiCallOptions } from './aiProviders'
import type { Actor, BoardBaselineRow, CardDependencyRow, CardRow } from './rows'

function baselineDto(row: BoardBaselineRow): BoardBaseline {
  let entries: BaselineEntry[] = []
  try {
    const parsed = JSON.parse(row.entries_json)
    if (Array.isArray(parsed)) entries = parsed
  } catch {
    entries = []
  }
  return {
    id: row.id,
    boardId: row.board_id,
    name: row.name,
    entries,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
  }
}

export function listBaselines(ctx: Ctx, actor: Actor, boardId: string): BoardBaseline[] {
  requireBoardAccess(ctx, actor.member, boardId, 'view')
  const rows = ctx.db.all<BoardBaselineRow>(
    'SELECT * FROM board_baselines WHERE board_id = ? ORDER BY created_at DESC, id DESC',
    [boardId],
  )
  return rows.map(baselineDto)
}

export function createBaseline(ctx: Ctx, actor: Actor, boardId: string, name?: string): BoardBaseline {
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: boardId,
      cardId: null,
      operation: 'agent_change',
      summary: 'Create baseline',
      payload: { kind: 'create_baseline', boardId, name },
      before: null,
      after: { name: name ?? null },
    }),
  )
  const now = ctx.now().toISOString()
  const label = (name ?? '').trim() || `Baseline ${now.slice(0, 10)}`
  if (label.length > 120) throw badRequest('Baseline name must be at most 120 characters')

  const cards = ctx.db.all<CardRow>(
    `SELECT c.* FROM cards c JOIN lists l ON l.id = c.list_id
     WHERE c.board_id = ? AND c.archived_at IS NULL AND l.archived_at IS NULL
     ORDER BY COALESCE(c.timeline_order, 1e12), l.position, c.position`,
    [boardId],
  )
  const entries: BaselineEntry[] = cards.map((c) => ({
    cardId: c.id,
    title: c.title,
    startAt: c.start_at ?? null,
    dueAt: c.due_at ?? null,
  }))

  const id = newId('bl')
  ctx.db.run(
    'INSERT INTO board_baselines (id, board_id, name, entries_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [id, boardId, label, JSON.stringify(entries), actor.member.id, now],
  )
  ctx.bus.publish({ type: 'board', boardId, clientId: actor.clientId })
  const row = ctx.db.get<BoardBaselineRow>('SELECT * FROM board_baselines WHERE id = ?', [id])!
  return baselineDto(row)
}

export function deleteBaseline(ctx: Ctx, actor: Actor, baselineId: string): void {
  const row = ctx.db.get<BoardBaselineRow>('SELECT * FROM board_baselines WHERE id = ?', [baselineId])
  if (!row) throw notFound('Baseline not found')
  requireBoardAccess(ctx, actor.member, row.board_id, 'edit')
  enforceGate(
    maybeGateAgentWrite(ctx, actor, {
      boardId: row.board_id,
      cardId: null,
      operation: 'agent_change',
      summary: 'Delete baseline',
      payload: { kind: 'delete_baseline', baselineId },
      before: { baselineId },
      after: { baselineId, deleted: true },
    }),
  )
  ctx.db.run('DELETE FROM board_baselines WHERE id = ?', [baselineId])
  ctx.bus.publish({ type: 'board', boardId: row.board_id, clientId: actor.clientId })
}

/**
 * Signed slip in calendar days relative to a baseline entry.
 * Positive means current schedule slipped later than baseline; negative means ahead.
 */
export function computeBaselineSlipDays(
  entry: Pick<BaselineEntry, 'startAt' | 'dueAt'>,
  current: { startAt?: string | null; dueAt?: string | null },
): number | null {
  const baseDay = localDay(entry.dueAt) ?? localDay(entry.startAt)
  const curDay = localDay(current.dueAt) ?? localDay(current.startAt)
  if (!baseDay || !curDay) return null
  return dayDiff(baseDay, curDay)
}

function minimalCardSummary(c: CardRow): CardSummary {
  return {
    id: c.id,
    boardId: c.board_id,
    listId: c.list_id,
    number: c.number,
    title: c.title,
    startAt: c.start_at ?? null,
    dueAt: c.due_at ?? null,
    dueComplete: !!c.due_complete,
    parentCardId: c.parent_card_id ?? null,
    percentComplete: c.percent_complete ?? 0,
    isMilestone: !!c.is_milestone,
    timelineOrder: c.timeline_order ?? null,
    archivedAt: c.archived_at ?? null,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
    coverColor: c.cover_color ?? null,
    miroUrl: null,
    cover: null,
    coverSize: 'compact',
    hasDescription: !!c.description,
    labelIds: [],
    memberIds: [],
    counts: { comments: 0, attachments: 0, checkItems: 0, checkItemsChecked: 0 },
  }
}

function countViolatedDependencies(cards: CardRow[], deps: CardDependency[]): number {
  const byId = new Map(cards.map((c) => [c.id, c]))
  let violations = 0
  for (const dep of deps) {
    const pred = byId.get(dep.predecessorCardId)
    const succ = byId.get(dep.successorCardId)
    if (!pred || !succ || succ.due_complete) continue
    const predSpan = cardDayBounds({ startAt: pred.start_at ?? null, dueAt: pred.due_at ?? null, isMilestone: !!pred.is_milestone })
    const succSpan = cardDayBounds({ startAt: succ.start_at ?? null, dueAt: succ.due_at ?? null, isMilestone: !!succ.is_milestone })
    if (!predSpan.startDay || !predSpan.endDay || !succSpan.startDay || !succSpan.endDay) continue
    const constrained = computeConstrainedDates(predSpan, succSpan, dep.depType, dep.lagDays || 0)
    if (constrained?.shifted) violations++
  }
  return violations
}

function buildDeterministicScheduleRepair(
  cards: CardRow[],
  deps: CardDependency[],
  criticalTaskIds: Set<string>,
  baselineMap: Map<string, BaselineEntry>,
  today: string,
): ScheduleRepairProposal {
  const incomplete = cards.filter((c) => !c.due_complete && (c.start_at || c.due_at))
  const overdueCards = incomplete.filter((c) => {
    const due = localDay(c.due_at)
    return due !== null && due < today
  })

  // Calculate max slip vs baseline or vs today
  let maxSlip = 0
  for (const c of incomplete) {
    const base = baselineMap.get(c.id)
    if (base) {
      const s = computeBaselineSlipDays(base, { startAt: c.start_at, dueAt: c.due_at })
      if (s !== null && s > maxSlip) maxSlip = s
    }
    const due = localDay(c.due_at)
    if (due && due < today) {
      const od = dayDiff(due, today)
      if (od > maxSlip) maxSlip = od
    }
  }

  const violatedDeps = countViolatedDependencies(cards, deps)

  // On-track guard: do not propose re-baselining future tasks when there is zero slip,
  // zero overdue tasks, and zero violated dependencies.
  if (overdueCards.length === 0 && maxSlip <= 0 && violatedDeps === 0) {
    return {
      onTrack: true,
      summary: `Schedule is on track (${criticalTaskIds.size} critical-path ${criticalTaskIds.size === 1 ? 'task' : 'tasks'}, 0 overdue, 0d baseline slip). No schedule repair needed.`,
      impactDays: 0,
      source: 'heuristic',
      options: [],
    }
  }

  // Option 1: Compress Critical Path / Overdue Tasks by ~25% (min 1d) to recover slip
  const targetCompress = incomplete.filter((c) => criticalTaskIds.has(c.id) || overdueCards.some((o) => o.id === c.id))
  const compressList = targetCompress.length > 0 ? targetCompress : incomplete.slice(0, 6)
  const compressChanges: ScheduleRepairChange[] = []
  let savedDays = 0
  for (const c of compressList.slice(0, 8)) {
    const startDay = localDay(c.start_at) ?? localDay(c.due_at)
    const dueDay = localDay(c.due_at) ?? localDay(c.start_at)
    if (!startDay || !dueDay) continue
    const span = Math.max(1, dayDiff(startDay, dueDay) + 1)
    if (span >= 3) {
      const trim = Math.max(1, Math.floor(span * 0.25))
      const newDue = addDays(dueDay, -trim)
      compressChanges.push({
        cardId: c.id,
        title: c.title,
        startAt: dayKeyToIso(startDay, 9),
        dueAt: dayKeyToIso(newDue < startDay ? startDay : newDue, 17),
      })
      savedDays += trim
    } else if (dueDay < today) {
      const newStart = today
      const newDue = addDays(today, Math.max(0, span - 1))
      compressChanges.push({
        cardId: c.id,
        title: c.title,
        startAt: dayKeyToIso(newStart, 9),
        dueAt: dayKeyToIso(newDue, 17),
      })
    }
  }

  // Option 2: Re-baseline overdue tasks forward from today while preserving duration and FS order
  const rebaselineChanges: ScheduleRepairChange[] = []
  const shiftedEnd = new Map<string, string>()
  const byId = new Map(cards.map((c) => [c.id, c]))
  const shiftQueue = overdueCards.length > 0 ? overdueCards : incomplete.slice(0, 5)
  for (const c of shiftQueue.slice(0, 8)) {
    const startDay = localDay(c.start_at) ?? localDay(c.due_at)
    const dueDay = localDay(c.due_at) ?? localDay(c.start_at)
    if (!startDay || !dueDay) continue
    const dur = Math.max(0, dayDiff(startDay, dueDay))
    const newStart = startDay < today ? today : startDay
    const newDue = addDays(newStart, dur)
    shiftedEnd.set(c.id, newDue)
    rebaselineChanges.push({
      cardId: c.id,
      title: c.title,
      startAt: dayKeyToIso(newStart, 9),
      dueAt: dayKeyToIso(newDue, 17),
    })
  }
  // Propagate immediate FS successors that would start before shifted predecessor finishes
  for (const dep of deps) {
    if (dep.depType !== 'FS') continue
    const predEnd = shiftedEnd.get(dep.predecessorCardId)
    if (!predEnd) continue
    if (shiftedEnd.has(dep.successorCardId)) continue
    const succ = byId.get(dep.successorCardId)
    if (!succ || succ.due_complete) continue
    const sStart = localDay(succ.start_at) ?? localDay(succ.due_at)
    const sDue = localDay(succ.due_at) ?? localDay(succ.start_at)
    if (!sStart || !sDue) continue
    const minStart = addDays(predEnd, 1 + (dep.lagDays || 0))
    if (sStart < minStart) {
      const dur = Math.max(0, dayDiff(sStart, sDue))
      const newDue = addDays(minStart, dur)
      shiftedEnd.set(succ.id, newDue)
      rebaselineChanges.push({
        cardId: succ.id,
        title: succ.title,
        startAt: dayKeyToIso(minStart, 9),
        dueAt: dayKeyToIso(newDue, 17),
      })
    }
  }

  const options: ScheduleRepairOption[] = [
    {
      title: 'Fast-track critical path',
      rationale:
        savedDays > 0
          ? `Compresses longer critical/overdue tasks by ~25% to recover roughly ${savedDays}d without dropping scope.`
          : 'Tightens active critical tasks onto current dates to keep the milestone on track.',
      changes: compressChanges,
    },
    {
      title: 'Re-baseline overdue tasks from today',
      rationale:
        overdueCards.length > 0
          ? `Shifts ${overdueCards.length} overdue ${overdueCards.length === 1 ? 'task' : 'tasks'} to start from ${today} while preserving durations and finish-to-start links.`
          : `Aligns upcoming tasks cleanly from ${today} while preserving task durations.`,
      changes: rebaselineChanges,
    },
  ]

  const summary =
    overdueCards.length > 0
      ? `Found ${overdueCards.length} overdue ${overdueCards.length === 1 ? 'task' : 'tasks'} and ${criticalTaskIds.size} critical-path ${criticalTaskIds.size === 1 ? 'task' : 'tasks'} (max slip ${maxSlip}d). Heuristic recovery options generated.`
      : maxSlip > 0
        ? `Schedule slipped ${maxSlip}d against the selected baseline across ${criticalTaskIds.size} critical-path tasks. Heuristic recovery options generated.`
        : `Schedule is currently on track (${criticalTaskIds.size} critical-path tasks). Proposed optimization options below.`

  return {
    onTrack: false,
    summary,
    impactDays: maxSlip,
    source: 'heuristic',
    options,
  }
}

const SCHEDULE_REPAIR_SYSTEM_PROMPT = [
  'You are the Woodstack Schedule Repair assistant. Analyze the project schedule, critical path, overdue tasks, and baseline slip, then propose 2 concrete recovery options.',
  'Respond with ONE JSON object and nothing else:',
  '{',
  '  "summary": string,',
  '  "impactDays": integer,',
  '  "options": [',
  '    {',
  '      "title": string,',
  '      "rationale": string,',
  '      "changes": [ { "cardId": string, "startAt": "YYYY-MM-DD", "dueAt": "YYYY-MM-DD" } ]',
  '    }',
  '  ]',
  '}',
  'Rules:',
  '- Return exactly 2 options.',
  '- Only use cardId values present in the provided task list.',
  '- Dates must be YYYY-MM-DD and startAt <= dueAt.',
].join('\n')

export async function proposeScheduleRepair(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  input: { prompt?: string; baselineId?: string },
  opts: AiCallOptions & { env?: NodeJS.ProcessEnv } = {},
): Promise<ScheduleRepairProposal> {
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  const cards = ctx.db.all<CardRow>(
    `SELECT c.* FROM cards c JOIN lists l ON l.id = c.list_id
     WHERE c.board_id = ? AND c.archived_at IS NULL AND l.archived_at IS NULL
     ORDER BY COALESCE(c.timeline_order, 1e12), l.position, c.position`,
    [boardId],
  )
  const deps: CardDependency[] = ctx.db
    .all<CardDependencyRow>('SELECT * FROM card_dependencies WHERE board_id = ?', [boardId])
    .map((d) => ({
      id: d.id,
      boardId: d.board_id,
      predecessorCardId: d.predecessor_card_id,
      successorCardId: d.successor_card_id,
      depType: d.dep_type,
      lagDays: d.lag_days ?? 0,
      createdAt: d.created_at,
    }))

  const baselineMap = new Map<string, BaselineEntry>()
  if (input.baselineId) {
    const bRow = ctx.db.get<BoardBaselineRow>('SELECT * FROM board_baselines WHERE id = ? AND board_id = ?', [
      input.baselineId,
      boardId,
    ])
    if (bRow) {
      for (const e of baselineDto(bRow).entries) baselineMap.set(e.cardId, e)
    }
  }

  const summaries = cards.map(minimalCardSummary)
  const rows = buildTimelineTree(summaries, [])
  const rollups = computeSummaryRollups(rows)
  const cpm = computeCriticalPath(rows, rollups, deps)
  const today = todayKey()

  const fallback = buildDeterministicScheduleRepair(cards, deps, cpm.criticalTaskIds, baselineMap, today)
  if (fallback.onTrack) return fallback

  const env = opts.env ?? process.env
  const resolved = resolveAiProvider(ctx, env)
  const provider = resolved.provider
  if (
    (provider === 'gemini' || provider === 'openai' || provider === 'anthropic' || provider === 'xai' || provider === 'ollama') &&
    resolved.ready &&
    !resolved.keyUnreadable
  ) {
    try {
      const validIds = new Map(cards.map((c) => [c.id, c]))
      const taskContext = cards.slice(0, 80).map((c) => {
        const base = baselineMap.get(c.id)
        return {
          cardId: c.id,
          title: c.title,
          startDate: localDay(c.start_at),
          dueDate: localDay(c.due_at),
          dueComplete: !!c.due_complete,
          critical: cpm.criticalTaskIds.has(c.id),
          baselineDue: base ? localDay(base.dueAt) : null,
        }
      })
      const userMsg = [
        `Today: ${today}`,
        `User constraint / goal: ${(input.prompt ?? '').trim() || 'Recover schedule slip while protecting key milestones'}`,
        `Tasks: ${JSON.stringify(taskContext)}`,
        `Dependencies: ${JSON.stringify(deps.slice(0, 120).map((d) => ({ from: d.predecessorCardId, to: d.successorCardId, type: d.depType, lagDays: d.lagDays })))}`,
      ].join('\n')

      const raw = await generateWithProvider(
        {
          provider,
          model: resolved.model,
          baseUrl: resolved.baseUrl,
          apiKey: resolved.apiKey,
          system: SCHEDULE_REPAIR_SYSTEM_PROMPT,
          user: userMsg,
        },
        { fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs ?? 60_000 },
      )
      const parsed = JSON.parse(extractJsonObject(raw)) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.options) && parsed.options.length > 0) {
        const options: ScheduleRepairOption[] = []
        for (const opt of parsed.options.slice(0, 3)) {
          if (!opt || typeof opt !== 'object') continue
          const o = opt as Record<string, unknown>
          const title = typeof o.title === 'string' && o.title.trim() ? o.title.trim().slice(0, 160) : 'Recovery option'
          const rationale = typeof o.rationale === 'string' ? o.rationale.trim().slice(0, 600) : ''
          const changes: ScheduleRepairChange[] = []
          if (Array.isArray(o.changes)) {
            for (const ch of o.changes) {
              if (!ch || typeof ch !== 'object') continue
              const cObj = ch as Record<string, unknown>
              const cid = typeof cObj.cardId === 'string' ? cObj.cardId : ''
              const cardRow = validIds.get(cid)
              if (!cardRow) continue
              const sDay = typeof cObj.startAt === 'string' ? localDay(cObj.startAt) : null
              const dDay = typeof cObj.dueAt === 'string' ? localDay(cObj.dueAt) : null
              if (!sDay && !dDay) continue
              changes.push({
                cardId: cid,
                title: cardRow.title,
                ...(sDay ? { startAt: dayKeyToIso(sDay, 9) } : {}),
                ...(dDay ? { dueAt: dayKeyToIso(dDay, 17) } : {}),
              })
            }
          }
          options.push({ title, rationale, changes })
        }
        if (options.length > 0) {
          return {
            onTrack: false,
            summary: typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : fallback.summary,
            impactDays: typeof parsed.impactDays === 'number' && Number.isFinite(parsed.impactDays) ? Math.round(parsed.impactDays) : fallback.impactDays,
            source: 'ai',
            options,
          }
        }
      }
    } catch {
      // Fall back to deterministic critical-path recovery cleanly
    }
  }

  return fallback
}

/** Atomically applies a batch of schedule date changes on a board. */
export function applyScheduleChanges(
  ctx: Ctx,
  actor: Actor,
  boardId: string,
  changes: ScheduleRepairChange[],
): { updatedCount: number } {
  requireBoardAccess(ctx, actor.member, boardId, 'edit')
  enforceGate(maybeGateApplySchedule(ctx, actor, boardId, changes))
  if (!Array.isArray(changes) || changes.length === 0) throw badRequest('changes must be a non-empty array')
  const now = ctx.now().toISOString()
  let updatedCount = 0
  ctx.db.tx(() => {
    for (const ch of changes) {
      if (!ch || typeof ch.cardId !== 'string') continue
      const row = ctx.db.get<CardRow>('SELECT * FROM cards WHERE id = ? AND board_id = ?', [ch.cardId, boardId])
      if (!row) continue
      const nextStart = ch.startAt !== undefined ? ch.startAt : row.start_at
      const nextDue = ch.dueAt !== undefined ? ch.dueAt : row.due_at
      ctx.db.run('UPDATE cards SET start_at = ?, due_at = ?, updated_at = ? WHERE id = ?', [
        nextStart,
        nextDue,
        now,
        row.id,
      ])
      updatedCount++
    }
  })
  ctx.bus.publish({ type: 'board', boardId, clientId: actor.clientId })
  return { updatedCount }
}
