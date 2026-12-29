import type { Ctx } from '../context'
import { HttpError, badRequest, notFound } from '../util/errors'
import type { Actor } from '../services/rows'
import type { ApiScope } from '../services/apiTokens'
import { createBoard, getSnapshot, listVisibleBoards } from '../services/boards'
import { createList, getListRow } from '../services/lists'
import {
  addCardMember,
  createCard,
  getCardDetail,
  getCardRow,
  moveCard,
  setCardArchived,
  setCardLabel,
  updateCard,
} from '../services/cards'
import { createDependency, deleteDependency, listDependencies } from '../services/timeline'
import { addChecklistItemToCard, createCheckItem, createChecklist, updateCheckItem } from '../services/checklists'
import { addComment } from '../services/comments'
import { bulkCopyCards, bulkMoveCards } from '../services/bulkCards'
import { searchCards } from '../services/search'
import { listMembers, memberDto } from '../services/members'
import { listAgentMembers } from '../services/agents'
import {
  getBoardApprovalPolicy,
  getProposal,
  getWorkspaceApprovalPolicy,
  listProposals,
  resolveEffectivePolicyForAgent,
} from '../services/approvals'
import { queryAuditLog } from '../services/auditLog'
import { stopCardActiveWork, upsertCardActiveWork } from '../services/activeWork'
import { computeBaselineSlipDays, createBaseline, listBaselines, proposeScheduleRepair } from '../services/baselines'
import { createSavedView, listSavedViews } from '../services/savedViews'
import { createBoardRule, listBoardRules, parsePromptToRuleDeterministic } from '../services/rules'
import { getBoardIntakeForm, upsertBoardIntakeForm } from '../services/intakeForms'
import { createBoardWebhook, listBoardWebhooks } from '../services/webhooks'
import { buildTimelineTree, computeCriticalPath, computeSummaryRollups } from '../../shared/cpm'
import { buildWorkloadGrid } from '../../shared/workload'
import type { DependencyType, SavedViewFilter, WebhookEventType, WebhookPreset } from '../../shared/types'

type Args = Record<string, unknown>

export interface McpToolDef {
  name: string
  title: string
  description: string
  scope: ApiScope
  inputSchema: Record<string, unknown>
  run: (ctx: Ctx, actor: Actor, args: Args) => unknown | Promise<unknown>
}

const str = (description: string) => ({ type: 'string', description })
const bool = (description: string) => ({ type: 'boolean', description })
const int = (description: string) => ({ type: 'integer', description })
const dateStr = (description: string) => ({
  type: ['string', 'null'],
  description: description + ' ISO 8601 date or date-time; null clears it.',
})

function schema(properties: Record<string, unknown>, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

function reqStr(args: Args, key: string, max = 5000): string {
  const v = args[key]
  if (typeof v !== 'string' || !v.trim()) throw badRequest(key + ' is required')
  return v.slice(0, max)
}

function optStr(args: Args, key: string, max = 5000): string | undefined {
  const v = args[key]
  if (v === undefined) return undefined
  if (typeof v !== 'string') throw badRequest(key + ' must be text')
  return v.slice(0, max)
}

function optNullableStr(args: Args, key: string, max = 5000): string | null | undefined {
  const v = args[key]
  if (v === undefined) return undefined
  if (v === null || v === '') return null
  if (typeof v !== 'string') throw badRequest(key + ' must be text or null')
  return v.slice(0, max)
}

function optBool(args: Args, key: string): boolean | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'boolean') throw badRequest(key + ' must be true or false')
  return v
}

function optInt(args: Args, key: string): number | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'number' || !Number.isInteger(v)) throw badRequest(key + ' must be a whole number')
  return v
}

function optStrList(args: Args, key: string): string[] | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw badRequest(key + ' must be a list of text values')
  return v as string[]
}

/** Accepts label ids or label names (case-insensitive) on the card's board. */
function resolveLabels(ctx: Ctx, boardId: string, wanted: string[]): string[] {
  const labels = ctx.db.all<{ id: string; name: string }>('SELECT id, name FROM labels WHERE board_id = ?', [boardId])
  return wanted.map((w) => {
    const hit = labels.find((l) => l.id === w) ?? labels.find((l) => l.name.toLowerCase() === w.trim().toLowerCase())
    if (!hit) throw badRequest('No label "' + w + '" on this board')
    return hit.id
  })
}

function cardDependencies(ctx: Ctx, actor: Actor, cardId: string) {
  const card = getCardRow(ctx, cardId)
  return listDependencies(ctx, actor.member, card.board_id).filter(
    (d) => d.predecessorCardId === cardId || d.successorCardId === cardId,
  )
}

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'list_boards',
    title: 'List boards',
    description: 'List the boards the signed-in person can see, with ids, titles, and summary counts.',
    scope: 'read',
    inputSchema: schema({ includeArchived: bool('Include archived boards (default false).') }),
    run: (ctx, actor, args) => ({
      boards: listVisibleBoards(ctx, actor.member, {
        archived: optBool(args, 'includeArchived') ? 'include' : 'exclude',
        templates: 'exclude',
      }),
    }),
  },
  {
    name: 'get_board',
    title: 'Get board',
    description: 'Get a full board snapshot: board metadata, lists, cards, labels, members, and task dependencies.',
    scope: 'read',
    inputSchema: schema({ boardId: str('Board id.') }, ['boardId']),
    run: (ctx, actor, args) => getSnapshot(ctx, actor.member, reqStr(args, 'boardId', 80)),
  },
  {
    name: 'search_cards',
    title: 'Search cards',
    description: 'Search cards by text across titles, descriptions, comments, and checklists. Optionally limit to one board.',
    scope: 'read',
    inputSchema: schema(
      {
        query: str('Search text.'),
        boardId: str('Optional board id to search within.'),
        includeArchived: bool('Include archived cards (default false).'),
        limit: int('Maximum results, 1 to 200 (default 50).'),
      },
      ['query'],
    ),
    run: (ctx, actor, args) =>
      searchCards(ctx, actor.member, {
        text: reqStr(args, 'query', 500),
        boardId: optStr(args, 'boardId', 80),
        archived: optBool(args, 'includeArchived') ? 'include' : 'exclude',
        limit: Math.min(Math.max(optInt(args, 'limit') ?? 50, 1), 200),
      }),
  },
  {
    name: 'get_card',
    title: 'Get card',
    description:
      'Get full card details: description, checklists, comments, attachments, assignees, labels, dates, progress, and dependencies.',
    scope: 'read',
    inputSchema: schema({ cardId: str('Card id.') }, ['cardId']),
    run: (ctx, actor, args) => {
      const cardId = reqStr(args, 'cardId', 80)
      const detail = getCardDetail(ctx, actor.member, cardId)
      return { ...detail, dependencies: cardDependencies(ctx, actor, cardId) }
    },
  },
  {
    name: 'list_dependencies',
    title: 'List dependencies',
    description: 'List the Timeline and Gantt task dependencies (FS, SS, FF, SF, with lag days) on a board.',
    scope: 'read',
    inputSchema: schema({ boardId: str('Board id.') }, ['boardId']),
    run: (ctx, actor, args) => ({ dependencies: listDependencies(ctx, actor.member, reqStr(args, 'boardId', 80)) }),
  },
  {
    name: 'list_members',
    title: 'List members',
    description: 'List the people in the workspace, with ids to use as assignees.',
    scope: 'read',
    inputSchema: schema({}),
    run: (ctx) => ({
      members: listMembers(ctx).map((m) => {
        const d = memberDto(m)
        return { id: d.id, username: d.username, displayName: d.displayName, role: d.role }
      }),
    }),
  },
  {
    name: 'create_board',
    title: 'Create board',
    description: 'Create a new board. template "standard" adds the default stage lists; "blank" creates no lists.',
    scope: 'write',
    inputSchema: schema(
      {
        title: str('Board title.'),
        description: str('Optional description.'),
        visibility: { type: 'string', enum: ['private', 'workspace'], description: 'Who can see the board.' },
        template: { type: 'string', enum: ['standard', 'blank'], description: 'Starting lists (default standard).' },
      },
      ['title'],
    ),
    run: (ctx, actor, args) => {
      const visibility = optStr(args, 'visibility', 20)
      if (visibility !== undefined && visibility !== 'private' && visibility !== 'workspace') {
        throw badRequest('visibility must be private or workspace')
      }
      const template = optStr(args, 'template', 20)
      if (template !== undefined && template !== 'standard' && template !== 'blank') throw badRequest('template must be standard or blank')
      return createBoard(ctx, actor, {
        title: reqStr(args, 'title', 200),
        description: optStr(args, 'description', 5000),
        visibility,
        template,
      })
    },
  },
  {
    name: 'create_list',
    title: 'Create list',
    description: 'Add a list (column) to a board.',
    scope: 'write',
    inputSchema: schema({ boardId: str('Board id.'), title: str('List title.'), index: int('Optional zero-based position.') }, [
      'boardId',
      'title',
    ]),
    run: (ctx, actor, args) =>
      createList(ctx, actor, reqStr(args, 'boardId', 80), { title: reqStr(args, 'title', 200), index: optInt(args, 'index') }),
  },
  {
    name: 'create_card',
    title: 'Create card',
    description: 'Create a card in a list, optionally with description, dates, progress, milestone flag, labels, and assignees.',
    scope: 'write',
    inputSchema: schema(
      {
        listId: str('List id to add the card to.'),
        title: str('Card title.'),
        description: str('Optional description (Markdown).'),
        startDate: dateStr('Optional start date or ISO 8601 timestamp (e.g. 2026-12-27 or 2026-12-27T14:30:00Z).'),
        dueDate: dateStr('Optional due date or ISO 8601 timestamp (e.g. 2026-12-27 or 2026-12-27T15:00:00Z).'),
        startAt: dateStr('Alias for startDate (ISO 8601 date or timestamp).'),
        dueAt: dateStr('Alias for dueDate (ISO 8601 date or timestamp).'),
        progress: int('Optional percent complete, 0 to 100.'),
        isMilestone: bool('Mark the card as a milestone.'),
        labels: { type: 'array', items: { type: 'string' }, description: 'Label ids or label names on the board.' },
        assignees: { type: 'array', items: { type: 'string' }, description: 'Member ids to assign. Each person must already have access to the board; assigning does not change board access.' },
        index: int('Optional zero-based position in the list.'),
      },
      ['listId', 'title'],
    ),
    run: (ctx, actor, args) => {
      const listId = reqStr(args, 'listId', 80)
      const list = getListRow(ctx, listId)
      const labels = optStrList(args, 'labels')
      const labelIds = labels ? resolveLabels(ctx, list.board_id, labels) : []
      const progress = optInt(args, 'progress')
      const isMilestone = optBool(args, 'isMilestone')
      const card = createCard(ctx, actor, listId, {
        title: reqStr(args, 'title', 500),
        description: optStr(args, 'description', 50000),
        startAt: optNullableStr(args, 'startDate', 40) !== undefined ? optNullableStr(args, 'startDate', 40) : optNullableStr(args, 'startAt', 40),
        dueAt: optNullableStr(args, 'dueDate', 40) !== undefined ? optNullableStr(args, 'dueDate', 40) : optNullableStr(args, 'dueAt', 40),
        memberIds: optStrList(args, 'assignees'),
        index: optInt(args, 'index'),
        labelIds,
        percentComplete: progress,
        isMilestone,
      })
      return getCardDetail(ctx, actor.member, card.id)
    },
  },
  {
    name: 'update_card',
    title: 'Update card',
    description:
      'Update a card title, description, dates, progress, milestone flag, or archived state. Only the fields given change.',
    scope: 'write',
    inputSchema: schema(
      {
        cardId: str('Card id.'),
        title: str('New title.'),
        description: str('New description (Markdown).'),
        startDate: dateStr('Start date or ISO 8601 timestamp.'),
        dueDate: dateStr('Due date or ISO 8601 timestamp.'),
        startAt: dateStr('Alias for startDate (ISO 8601 date or timestamp).'),
        dueAt: dateStr('Alias for dueDate (ISO 8601 date or timestamp).'),
        progress: int('Percent complete, 0 to 100.'),
        isMilestone: bool('Milestone flag.'),
        archived: bool('Archive (true) or restore (false) the card.'),
      },
      ['cardId'],
    ),
    run: (ctx, actor, args) => {
      const cardId = reqStr(args, 'cardId', 80)
      getCardRow(ctx, cardId)
      const patch = {
        title: optStr(args, 'title', 500),
        description: optStr(args, 'description', 50000),
        startAt: optNullableStr(args, 'startDate', 40) !== undefined ? optNullableStr(args, 'startDate', 40) : optNullableStr(args, 'startAt', 40),
        dueAt: optNullableStr(args, 'dueDate', 40) !== undefined ? optNullableStr(args, 'dueDate', 40) : optNullableStr(args, 'dueAt', 40),
        percentComplete: optInt(args, 'progress'),
        isMilestone: optBool(args, 'isMilestone'),
      }
      const archived = optBool(args, 'archived')
      updateCard(ctx, actor, cardId, patch)
      if (archived !== undefined) setCardArchived(ctx, actor, cardId, archived)
      return getCardDetail(ctx, actor.member, cardId)
    },
  },
  {
    name: 'move_card',
    title: 'Move card',
    description: 'Move a card to another list (or reorder it within its list). Position is zero-based; omit it to move to the bottom.',
    scope: 'write',
    inputSchema: schema(
      { cardId: str('Card id.'), targetListId: str('Destination list id.'), listId: str('Alias for targetListId (backward compatible).'), position: int('Optional zero-based position.') },
      ['cardId', 'targetListId'],
    ),
    run: (ctx, actor, args) => {
      const cardId = reqStr(args, 'cardId', 80)
      // 'listId' is accepted as a backward-compatible alias for 'targetListId'.
      const listId =
        typeof args.targetListId === 'string' && args.targetListId.trim()
          ? reqStr(args, 'targetListId', 80)
          : reqStr(args, 'listId', 80)
      getListRow(ctx, listId)
      const count = ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cards WHERE list_id = ? AND archived_at IS NULL AND id != ?', [
        listId,
        cardId,
      ])!.n
      const position = optInt(args, 'position')
      const index = position === undefined ? count : Math.min(Math.max(position, 0), count)
      return moveCard(ctx, actor, cardId, { listId, index })
    },
  },
  {
    name: 'archive_card',
    title: 'Archive card',
    description: 'Archive a card. Archived cards can be restored later.',
    scope: 'write',
    inputSchema: schema({ cardId: str('Card id.') }, ['cardId']),
    run: (ctx, actor, args) => {
      const cardId = reqStr(args, 'cardId', 80)
      return setCardArchived(ctx, actor, cardId, true)
    },
  },
  {
    name: 'add_comment',
    title: 'Add comment',
    description: 'Add a comment to a card.',
    scope: 'write',
    inputSchema: schema({ cardId: str('Card id.'), body: str('Comment text (Markdown).') }, ['cardId', 'body']),
    run: (ctx, actor, args) => addComment(ctx, actor, reqStr(args, 'cardId', 80), reqStr(args, 'body', 20000), null),
  },
  {
    name: 'add_checklist_item',
    title: 'Add checklist item',
    description:
      'Add an item to a checklist on a card. Without checklistId, the first checklist is used (one is created if the card has none).',
    scope: 'write',
    inputSchema: schema(
      { cardId: str('Card id.'), text: str('Item text.'), checklistId: str('Optional checklist id on the card.') },
      ['cardId', 'text'],
    ),
    run: (ctx, actor, args) => {
      const cardId = reqStr(args, 'cardId', 80)
      const text = reqStr(args, 'text', 1000)
      return addChecklistItemToCard(ctx, actor, cardId, text, optStr(args, 'checklistId', 80))
    },
  },
  {
    name: 'toggle_checklist_item',
    title: 'Toggle checklist item',
    description: 'Check or uncheck a checklist item. Without "checked", the item is toggled.',
    scope: 'write',
    inputSchema: schema({ itemId: str('Checklist item id.'), checked: bool('Set checked state; omit to toggle.') }, ['itemId']),
    run: (ctx, actor, args) => {
      const itemId = reqStr(args, 'itemId', 80)
      const row = ctx.db.get<{ checked: number }>('SELECT checked FROM check_items WHERE id = ?', [itemId])
      if (!row) throw notFound('Checklist item')
      const checked = optBool(args, 'checked') ?? !row.checked
      return updateCheckItem(ctx, actor, itemId, { checked })
    },
  },
  {
    name: 'add_dependency',
    title: 'Add dependency',
    description: 'Link two cards on the same board with a Timeline/Gantt dependency: FS (finish-to-start, default), SS, FF, or SF.',
    scope: 'write',
    inputSchema: schema(
      {
        predecessorCardId: str('Predecessor card id.'),
        successorCardId: str('Successor card id.'),
        depType: { type: 'string', enum: ['FS', 'SS', 'FF', 'SF'], description: 'Dependency type (default FS).' },
        lagDays: int('Optional lag in days (negative for lead).'),
      },
      ['predecessorCardId', 'successorCardId'],
    ),
    run: (ctx, actor, args) => {
      const predecessorCardId = reqStr(args, 'predecessorCardId', 80)
      const successorCardId = reqStr(args, 'successorCardId', 80)
      const depType = optStr(args, 'depType', 10)
      if (depType !== undefined && !['FS', 'SS', 'FF', 'SF'].includes(depType)) throw badRequest('depType must be FS, SS, FF, or SF')
      const board = getCardRow(ctx, predecessorCardId)
      const input = {
        predecessorCardId,
        successorCardId,
        depType: depType as DependencyType | undefined,
        lagDays: optInt(args, 'lagDays'),
      }
      return createDependency(ctx, actor, board.board_id, input)
    },
  },
  {
    name: 'remove_dependency',
    title: 'Remove dependency',
    description: 'Remove a task dependency by its id (see list_dependencies).',
    scope: 'write',
    inputSchema: schema({ dependencyId: str('Dependency id.'), boardId: str('Optional board id; inferred when omitted.') }, [
      'dependencyId',
    ]),
    run: (ctx, actor, args) => {
      const dependencyId = reqStr(args, 'dependencyId', 80)
      const row = ctx.db.get<{ board_id: string }>('SELECT board_id FROM card_dependencies WHERE id = ?', [dependencyId])
      if (!row) throw notFound('Dependency')
      const boardId = optStr(args, 'boardId', 80) ?? row.board_id
      if (boardId !== row.board_id) throw badRequest('That dependency is not on this board')
      return deleteDependency(ctx, actor, boardId, dependencyId)
    },
  },
  {
    name: 'get_critical_path',
    title: 'Get critical path (CPM)',
    description: 'Run deterministic Critical Path Method (CPM) on a board and return critical task ids, total project duration, driving chain, and per-task float/slack.',
    scope: 'read',
    inputSchema: schema({ boardId: str('Board id.') }, ['boardId']),
    run: (ctx, actor, args) => {
      const boardId = reqStr(args, 'boardId', 80)
      const snapshot = getSnapshot(ctx, actor.member, boardId)
      const rows = buildTimelineTree(snapshot.cards)
      const rollups = computeSummaryRollups(rows)
      const cpm = computeCriticalPath(rows, rollups, snapshot.dependencies ?? [])
      const cardById = new Map(snapshot.cards.map((c) => [c.id, c]))
      const tasks = [...cpm.tasks.values()].map((t) => ({
        cardId: t.cardId,
        title: cardById.get(t.cardId)?.title ?? '',
        earlyStart: t.earlyStart,
        earlyFinish: t.earlyFinish,
        lateStart: t.lateStart,
        lateFinish: t.lateFinish,
        totalFloatDays: t.totalFloat,
        isCritical: t.isCritical,
      }))
      return {
        boardId,
        projectStart: cpm.projectStart,
        projectEnd: cpm.projectEnd,
        projectDurationDays: cpm.projectDurationDays,
        criticalTaskIds: [...cpm.criticalTaskIds],
        criticalDependencyIds: [...cpm.criticalDepIds],
        tasks,
      }
    },
  },
  {
    name: 'list_baselines',
    title: 'List baselines',
    description: 'List saved Gantt baseline snapshots for a board.',
    scope: 'read',
    inputSchema: schema({ boardId: str('Board id.') }, ['boardId']),
    run: (ctx, actor, args) => ({
      baselines: listBaselines(ctx, actor, reqStr(args, 'boardId', 80)),
    }),
  },
  {
    name: 'create_baseline',
    title: 'Create baseline',
    description: 'Snapshot the current board schedule as a named Gantt baseline.',
    scope: 'write',
    inputSchema: schema({ boardId: str('Board id.'), name: str('Optional baseline name.') }, ['boardId']),
    run: (ctx, actor, args) => createBaseline(ctx, actor, reqStr(args, 'boardId', 80), optStr(args, 'name', 120)),
  },
  {
    name: 'compare_baseline',
    title: 'Compare baseline',
    description: 'Compare current board card dates against a saved baseline and return per-card slip/variance in days.',
    scope: 'read',
    inputSchema: schema({ boardId: str('Board id.'), baselineId: str('Baseline id (defaults to most recent baseline).') }, ['boardId']),
    run: (ctx, actor, args) => {
      const boardId = reqStr(args, 'boardId', 80)
      const baselines = listBaselines(ctx, actor, boardId)
      if (baselines.length === 0) throw notFound('Baseline')
      const wantedId = optStr(args, 'baselineId', 80)
      const baseline = wantedId ? baselines.find((b) => b.id === wantedId) : baselines[0]
      if (!baseline) throw notFound('Baseline')
      const snapshot = getSnapshot(ctx, actor.member, boardId)
      const cardById = new Map(snapshot.cards.map((c) => [c.id, c]))
      const variances = baseline.entries.map((entry) => {
        const current = cardById.get(entry.cardId)
        const slipDays = current ? computeBaselineSlipDays(entry, { startAt: current.startAt, dueAt: current.dueAt }) : null
        return {
          cardId: entry.cardId,
          title: current?.title ?? entry.title,
          baselineStartAt: entry.startAt,
          baselineDueAt: entry.dueAt,
          currentStartAt: current?.startAt ?? null,
          currentDueAt: current?.dueAt ?? null,
          slipDays,
        }
      })
      const maxSlipDays = variances.reduce((acc, v) => (v.slipDays !== null && v.slipDays > acc ? v.slipDays : acc), 0)
      return {
        boardId,
        baselineId: baseline.id,
        baselineName: baseline.name,
        maxSlipDays,
        slippedCount: variances.filter((v) => v.slipDays !== null && v.slipDays > 0).length,
        variances,
      }
    },
  },
  {
    name: 'propose_schedule_repair',
    title: 'Propose schedule repair',
    description: 'Run deterministic Schedule Repair analysis on a board (returns onTrack: true when there is zero slip, or concrete repair options).',
    scope: 'read',
    inputSchema: schema(
      {
        boardId: str('Board id.'),
        baselineId: str('Optional baseline id to compare against.'),
        prompt: str('Optional repair goal or constraint.'),
      },
      ['boardId'],
    ),
    run: (ctx, actor, args) =>
      proposeScheduleRepair(ctx, actor, reqStr(args, 'boardId', 80), {
        baselineId: optStr(args, 'baselineId', 80),
        prompt: optStr(args, 'prompt', 500),
      }),
  },
  {
    name: 'get_workload',
    title: 'Get workload and capacity',
    description: 'Compute weekly per-assignee task load and capacity overload status for a board.',
    scope: 'read',
    inputSchema: schema(
      {
        boardId: str('Board id.'),
        weeks: int('Number of weeks to include (1-26, default 8).'),
        capacity: int('Weekly capacity threshold per person (default 5).'),
        effortFieldId: str('Optional numeric custom field id to sum instead of card count.'),
        includeCompleted: bool('Include completed cards (default true).'),
      },
      ['boardId'],
    ),
    run: (ctx, actor, args) => {
      const boardId = reqStr(args, 'boardId', 80)
      const snapshot = getSnapshot(ctx, actor.member, boardId)
      const weeks = optInt(args, 'weeks')
      const capacity = optInt(args, 'capacity')
      const grid = buildWorkloadGrid({
        cards: snapshot.cards,
        lists: snapshot.lists,
        members: listMembers(ctx).map(memberDto),
        customFields: snapshot.customFields,
        weekCount: weeks ? Math.max(1, Math.min(26, weeks)) : 8,
        capacityPerWeek: capacity ? Math.max(1, Math.min(1000, capacity)) : 5,
        unit: optStr(args, 'effortFieldId', 80) ?? 'cards',
        includeCompleted: optBool(args, 'includeCompleted') ?? true,
        now: ctx.now(),
      })
      return {
        boardId,
        unit: grid.unit,
        unitLabel: grid.unitLabel,
        capacityPerWeek: grid.capacityPerWeek,
        totalScheduledCards: grid.totalScheduledCards,
        unscheduledCards: grid.unscheduledCards,
        overloadedCells: grid.overloadedCells,
        weeks: grid.weeks,
        rows: grid.rows.map((r) => ({
          memberId: r.memberId,
          displayName: r.displayName,
          memberType: r.memberType ?? 'human',
          isUnassigned: r.isUnassigned,
          totalLoad: r.totalLoad,
          overloadedWeeks: r.overloadedWeeks,
          cells: r.cells.map((c) => ({
            weekStart: c.weekStart,
            weekEnd: c.weekEnd,
            totalLoad: c.totalLoad,
            capacity: c.capacity,
            status: c.status,
            cardCount: c.cards.length,
          })),
        })),
      }
    },
  },
  {
    name: 'list_saved_views',
    title: 'List saved views',
    description: 'List saved filtered views on a board.',
    scope: 'read',
    inputSchema: schema({ boardId: str('Board id.') }, ['boardId']),
    run: (ctx, actor, args) => ({
      views: listSavedViews(ctx, actor, reqStr(args, 'boardId', 80)),
    }),
  },
  {
    name: 'create_saved_view',
    title: 'Create saved view',
    description: 'Create a named saved view on a board.',
    scope: 'write',
    inputSchema: schema(
      {
        boardId: str('Board id.'),
        name: str('Saved view name.'),
        viewType: { type: 'string', enum: ['board', 'timeline', 'gantt', 'table', 'workload'], description: 'View mode (default board).' },
        filter: { type: 'object', description: 'Optional SavedViewFilter object.' },
      },
      ['boardId', 'name'],
    ),
    run: (ctx, actor, args) =>
      createSavedView(ctx, actor, reqStr(args, 'boardId', 80), {
        name: reqStr(args, 'name', 80),
        viewType: optStr(args, 'viewType', 30) ?? 'board',
        filter: args.filter && typeof args.filter === 'object' && !Array.isArray(args.filter) ? (args.filter as SavedViewFilter) : undefined,
      }),
  },
  {
    name: 'list_rules',
    title: 'List automation rules',
    description: 'List deterministic automation rules on a board.',
    scope: 'read',
    inputSchema: schema({ boardId: str('Board id.') }, ['boardId']),
    run: (ctx, actor, args) => ({
      rules: listBoardRules(ctx, actor, reqStr(args, 'boardId', 80)),
    }),
  },
  {
    name: 'create_rule_from_prompt',
    title: 'Create rule from plain English',
    description: 'Parse a plain-English automation prompt into a deterministic rule and optionally save it on a board.',
    scope: 'write',
    inputSchema: schema(
      {
        boardId: str('Board id.'),
        prompt: str('Plain-English rule prompt, e.g. "When a card moves to Done, add the label Shipped".'),
        name: str('Optional rule name.'),
        save: bool('Save the parsed rule to the board (default true).'),
      },
      ['boardId', 'prompt'],
    ),
    run: (ctx, actor, args) => {
      const boardId = reqStr(args, 'boardId', 80)
      const prompt = reqStr(args, 'prompt', 500)
      const parsed = parsePromptToRuleDeterministic(prompt)
      if (optBool(args, 'save') === false) {
        return { saved: false, parsed }
      }
      const rule = createBoardRule(ctx, actor, boardId, {
        name: optStr(args, 'name', 120) ?? parsed.name,
        promptText: prompt,
        triggerType: parsed.triggerType,
        condition: parsed.condition,
        actionType: parsed.actionType,
        action: parsed.action,
      })
      return { saved: true, rule, parsed }
    },
  },
  {
    name: 'get_intake_form',
    title: 'Get public intake form',
    description: 'Get a board public intake form configuration and public URL path (board admin required).',
    scope: 'read',
    inputSchema: schema({ boardId: str('Board id.') }, ['boardId']),
    run: (ctx, actor, args) => getBoardIntakeForm(ctx, actor, reqStr(args, 'boardId', 80)),
  },
  {
    name: 'configure_intake_form',
    title: 'Configure public intake form',
    description: 'Enable, disable, or update a board public intake form (board admin required).',
    scope: 'write',
    inputSchema: schema(
      {
        boardId: str('Board id.'),
        enabled: bool('Enable or disable the public intake form.'),
        targetListId: str('Target list id where submissions create cards.'),
        title: str('Public form heading.'),
        description: str('Public form description.'),
        allowDueDate: bool('Allow submitters to suggest a due date.'),
        slug: str('Optional custom URL slug.'),
      },
      ['boardId'],
    ),
    run: (ctx, actor, args) =>
      upsertBoardIntakeForm(ctx, actor, reqStr(args, 'boardId', 80), {
        enabled: optBool(args, 'enabled'),
        targetListId: optStr(args, 'targetListId', 80),
        title: optStr(args, 'title', 160),
        description: optStr(args, 'description', 1000),
        allowDueDate: optBool(args, 'allowDueDate'),
        slug: optStr(args, 'slug', 80),
      }),
  },
  {
    name: 'list_webhooks',
    title: 'List outbound webhooks',
    description: 'List outbound webhooks and recent delivery status for a board (board admin required).',
    scope: 'read',
    inputSchema: schema({ boardId: str('Board id.') }, ['boardId']),
    run: (ctx, actor, args) => ({
      webhooks: listBoardWebhooks(ctx, actor, reqStr(args, 'boardId', 80)),
    }),
  },
  {
    name: 'create_webhook',
    title: 'Create outbound webhook',
    description: 'Create an SSRF-validated outbound webhook on a board (board admin required).',
    scope: 'write',
    inputSchema: schema(
      {
        boardId: str('Board id.'),
        name: str('Webhook name.'),
        url: str('Public HTTPS webhook URL.'),
        preset: { type: 'string', enum: ['generic', 'slack', 'teams'], description: 'Payload format preset (default generic).' },
        events: { type: 'array', items: { type: 'string' }, description: 'Event types to subscribe to: card.created, card.moved, card.updated, card.completed, card.assigned, card.unassigned, intake.submitted, comment.created, mention.created. Each event must be selected explicitly.' },
        signatureFormat: {
          type: 'string',
          enum: ['woodstack', 'stripe'],
          default: 'woodstack',
          description: 'Signature format. woodstack (default): x-woodstack-signature. stripe: also sends x-woodstack-stripe-signature as t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">.',
        },
        secret: {
          type: 'string',
          minLength: 8,
          maxLength: 200,
          description: 'Optional signing secret, 8 to 200 characters, used exactly as supplied. Empty values and leading or trailing whitespace are rejected. Omit to generate one.',
          writeOnly: true,
        },
        mentionedUserId: {
          type: ['string', 'null'],
          description: 'Optional member id. Filters mention.created, card.assigned, and card.unassigned to this member. Other events are unaffected. The member must be active and able to view the board at creation and at delivery. Set null to clear.',
        },
        assignedUserId: {
          type: ['string', 'null'],
          description: 'Alias for mentionedUserId. Both fields store the same person filter, which applies to card.assigned, card.unassigned, and mention.created. If both are supplied, they must match.',
        },
      },
      ['boardId', 'url'],
    ),
    run: (ctx, actor, args) =>
      createBoardWebhook(ctx, actor, reqStr(args, 'boardId', 80), {
        name: optStr(args, 'name', 100) ?? 'Webhook',
        url: reqStr(args, 'url', 500),
        preset: (optStr(args, 'preset', 20) as WebhookPreset | undefined) ?? 'generic',
        events: (optStrList(args, 'events') as WebhookEventType[] | undefined) ?? ['card.created', 'card.moved', 'card.updated', 'card.completed'],
        ...(args.secret !== undefined ? { secret: args.secret as string } : {}),
        ...(args.signatureFormat !== undefined ? { signatureFormat: args.signatureFormat as 'woodstack' | 'stripe' } : {}),
        ...(args.mentionedUserId !== undefined ? { mentionedUserId: args.mentionedUserId as string | null } : {}),
        ...(args.assignedUserId !== undefined ? { assignedUserId: args.assignedUserId as string | null } : {}),
      }),
  },
  {
    name: 'list_agent_members',
    title: 'List AI agent members',
    description: 'List workspace AI agent members, their roles, capabilities, and owner metadata.',
    scope: 'read',
    inputSchema: schema({ includeDeactivated: bool('Include deactivated agent members (default false).') }),
    run: (ctx, _actor, args) => ({
      agents: listAgentMembers(ctx, { includeDeactivated: optBool(args, 'includeDeactivated') ?? false }).map((a) => ({
        id: a.member.id,
        username: a.member.username,
        displayName: a.member.displayName,
        role: a.member.role,
        status: a.member.status,
        memberType: a.member.memberType,
        agentMeta: a.member.agentMeta,
        owner: a.owner,
        assignedCards: a.assignedCards,
        activeTokenCount: a.tokens.filter((t) => !t.revokedAt).length,
      })),
    }),
  },
  {
    name: 'assign_agent_to_card',
    title: 'Assign member or AI agent to card',
    description: 'Assign an AI agent member (or human member) who already has access to the board. Assigning never grants or changes board access.',
    scope: 'write',
    inputSchema: schema(
      {
        cardId: str('Card id.'),
        memberId: str('Member or agent id to assign.'),
      },
      ['cardId', 'memberId'],
    ),
    run: (ctx, actor, args) => addCardMember(ctx, actor, reqStr(args, 'cardId', 80), reqStr(args, 'memberId', 80)),
  },
  {
    name: 'list_proposals',
    title: 'List agent approval proposals',
    description: 'List pending, approved, rejected, or undone agent approval proposals for a board or the calling agent.',
    scope: 'read',
    inputSchema: schema({
      boardId: str('Optional board id to filter proposals.'),
      status: { type: 'string', enum: ['all', 'pending', 'approved', 'rejected', 'undone', 'expired'], description: 'Filter by status (default all).' },
      agentMemberId: str('Optional agent member id filter.'),
      limit: int('Max proposals to return (default 50, max 200).'),
    }),
    run: (ctx, actor, args) => {
      const proposals = listProposals(ctx, actor, {
        boardId: optStr(args, 'boardId', 80),
        status: (optStr(args, 'status', 20) as any) ?? 'all',
        agentMemberId: optStr(args, 'agentMemberId', 80),
        limit: optInt(args, 'limit') ?? 50,
      })
      return {
        proposals,
        pendingCount: proposals.filter((p) => p.status === 'pending').length,
      }
    },
  },
  {
    name: 'get_proposal',
    title: 'Get approval proposal status',
    description: 'Inspect the live status, before/after diff, decision note, and approving/rejecting human of a specific proposal.',
    scope: 'read',
    inputSchema: schema({ proposalId: str('Proposal id.') }, ['proposalId']),
    run: (ctx, actor, args) => ({
      proposal: getProposal(ctx, actor, reqStr(args, 'proposalId', 80)),
    }),
  },
  {
    name: 'get_approval_policy',
    title: 'Get agent approval policy',
    description: 'Inspect which actions require human approval at the workspace/board level and for the calling agent.',
    scope: 'read',
    inputSchema: schema({ boardId: str('Optional board id to inspect board-specific policy.') }),
    run: (ctx, actor, args) => {
      const boardId = optStr(args, 'boardId', 80)
      const workspacePolicy = getWorkspaceApprovalPolicy(ctx)
      const boardPolicy = boardId ? getBoardApprovalPolicy(ctx, boardId) : null
      const effectiveForCaller = resolveEffectivePolicyForAgent(ctx, actor.member, boardId)
      return {
        workspacePolicy,
        boardPolicy,
        callerMemberType: actor.member.member_type ?? 'human',
        effectiveForCaller,
      }
    },
  },
  {
    name: 'list_audit_log',
    title: 'List audit log entries',
    description: 'Query the unified workspace or board audit trail (filterable by actorType, memberId, actionType, boardId, and search query).',
    scope: 'read',
    inputSchema: schema({
      boardId: str('Optional board id filter.'),
      actorType: { type: 'string', enum: ['all', 'human', 'agent', 'system'], description: 'Filter by actor type (default all).' },
      memberId: str('Optional member or agent id filter (matches actor or approver).'),
      actionType: str('Optional action type filter (e.g. proposal.approved, card_moved).'),
      q: str('Optional search query.'),
      limit: int('Max entries to return (default 50, max 200).'),
      offset: int('Pagination offset (default 0).'),
    }),
    run: (ctx, actor, args) =>
      queryAuditLog(ctx, actor, {
        boardId: optStr(args, 'boardId', 80),
        actorType: (optStr(args, 'actorType', 20) as any) ?? 'all',
        memberId: optStr(args, 'memberId', 80),
        actionType: optStr(args, 'actionType', 80),
        q: optStr(args, 'q', 200),
        limit: optInt(args, 'limit') ?? 50,
        offset: optInt(args, 'offset') ?? 0,
      }),
  },
  {
    name: 'start_card_work',
    title: 'Start active work on card',
    description:
      'Report that you have started actively working on a card so the live Gantt chart and board animate with your name and current action. Non-destructive telemetry (never blocked by approval gates).',
    scope: 'write',
    inputSchema: schema(
      {
        card_id: str('Card id being worked on.'),
        action_text: str('Short description of what you are doing right now (e.g. "Running OAuth 2.1 test suite").'),
        ttl_seconds: int('Optional staleness TTL in seconds (default 300, min 1, max 3600).'),
      },
      ['card_id', 'action_text'],
    ),
    run: (ctx, actor, args) => {
      const cardId = optStr(args, 'card_id', 80) ?? reqStr(args, 'cardId', 80)
      const actionText = optStr(args, 'action_text', 240) ?? reqStr(args, 'actionText', 240)
      const ttlSeconds = optInt(args, 'ttl_seconds') ?? optInt(args, 'ttlSeconds')
      return { activeWork: upsertCardActiveWork(ctx, actor, cardId, { actionText, ttlSeconds }) }
    },
  },
  {
    name: 'update_card_work',
    title: 'Update / heartbeat active work on card',
    description:
      'Update your current action text and refresh the staleness heartbeat for an active-work session on a card. Non-destructive telemetry (never blocked by approval gates).',
    scope: 'write',
    inputSchema: schema(
      {
        card_id: str('Card id being worked on.'),
        action_text: str('Updated description of what you are doing right now.'),
        ttl_seconds: int('Optional staleness TTL in seconds (default 300, min 1, max 3600).'),
      },
      ['card_id', 'action_text'],
    ),
    run: (ctx, actor, args) => {
      const cardId = optStr(args, 'card_id', 80) ?? reqStr(args, 'cardId', 80)
      const actionText = optStr(args, 'action_text', 240) ?? reqStr(args, 'actionText', 240)
      const ttlSeconds = optInt(args, 'ttl_seconds') ?? optInt(args, 'ttlSeconds')
      return { activeWork: upsertCardActiveWork(ctx, actor, cardId, { actionText, ttlSeconds }) }
    },
  },
  {
    name: 'stop_card_work',
    title: 'Stop active work on card',
    description:
      'Clear your active-work presence on a card when finished or paused so the live Gantt bar returns to idle state.',
    scope: 'write',
    inputSchema: schema(
      {
        card_id: str('Card id to stop active work on.'),
      },
      ['card_id'],
    ),
    run: (ctx, actor, args) => {
      const cardId = optStr(args, 'card_id', 80) ?? reqStr(args, 'cardId', 80)
      return stopCardActiveWork(ctx, actor, cardId)
    },
  },
  {
    name: 'bulk_move_cards',
    title: 'Bulk move cards',
    description:
      'Move several cards on a board to one list in a single transaction. Agents pause for human approval when approval gates apply.',
    scope: 'write',
    inputSchema: schema(
      {
        boardId: str('Board id the cards belong to.'),
        cardIds: { type: 'array', items: { type: 'string' }, description: 'Card ids to move (1 to 100 by default).' },
        targetListId: str('Destination list id.'),
        listId: str('Alias for targetListId.'),
        position: int('Optional zero-based position of the first moved card in the destination list.'),
      },
      ['boardId', 'cardIds'],
    ),
    run: (ctx, actor, args) => {
      const boardId = reqStr(args, 'boardId', 80)
      const targetListId =
        typeof args.targetListId === 'string' && args.targetListId.trim() ? reqStr(args, 'targetListId', 80) : reqStr(args, 'listId', 80)
      return bulkMoveCards(ctx, actor, boardId, { cardIds: args.cardIds as string[], targetListId, index: optInt(args, 'position') })
    },
  },
  {
    name: 'bulk_copy_cards',
    title: 'Bulk copy cards',
    description:
      'Copy several cards on a board into one list in a single transaction. Agents pause for human approval when approval gates apply.',
    scope: 'write',
    inputSchema: schema(
      {
        boardId: str('Board id the cards belong to.'),
        cardIds: { type: 'array', items: { type: 'string' }, description: 'Card ids to copy (1 to 100 by default).' },
        targetListId: str('Destination list id.'),
        listId: str('Alias for targetListId.'),
        position: int('Optional zero-based position of the first copied card in the destination list.'),
        keepChecklists: bool('Copy checklists (default true).'),
        keepAttachments: bool('Copy attachments (default true).'),
        keepMembers: bool('Copy assignees (default true).'),
        keepLabels: bool('Copy labels (default true).'),
      },
      ['boardId', 'cardIds'],
    ),
    run: (ctx, actor, args) => {
      const boardId = reqStr(args, 'boardId', 80)
      const targetListId =
        typeof args.targetListId === 'string' && args.targetListId.trim() ? reqStr(args, 'targetListId', 80) : reqStr(args, 'listId', 80)
      return bulkCopyCards(ctx, actor, boardId, {
        cardIds: args.cardIds as string[],
        targetListId,
        index: optInt(args, 'position'),
        keepChecklists: optBool(args, 'keepChecklists'),
        keepAttachments: optBool(args, 'keepAttachments'),
        keepMembers: optBool(args, 'keepMembers'),
        keepLabels: optBool(args, 'keepLabels'),
      })
    },
  },
]

export function toolDescriptors(scopes: ApiScope[] | null) {
  return MCP_TOOLS.filter((t) => !scopes || scopes.includes('write') || t.scope === 'read').map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { title: t.title, readOnlyHint: t.scope === 'read', destructiveHint: false },
  }))
}

export function errorMessage(err: unknown): string {
  if (err instanceof HttpError) return err.message
  console.error(err)
  return 'Something went wrong on the server'
}
