import type { Ctx } from '../context'
import { nowIso } from '../context'
import { ACCENTS, accentForTheme } from '../../shared/accents'
import type {
  ActiveWorkSession,
  AgentFleetStatus,
  AgentOperationalState,
  AuditLogEntry,
  BoardSectorSummary,
  CommsFrequency,
  CommsInputMode,
  CommsIntentClass,
  CommsTransmission,
  ControlTowerException,
  ControlTowerSnapshot,
  ControlTowerWorkStrip,
} from '../../shared/types'
import { listProposals } from './approvals'
import { queryAuditLog } from './auditLog'
import { listVisibleBoards } from './boards'
import type { Actor, MemberRow } from './rows'

const DONE_LIST_RE = /\b(done|complete|completed|shipped|closed|finished|resolved)\b/i
const BLOCKED_LIST_RE = /\b(blocked|blocker|on hold|waiting|stuck)\b/i

function boardPrefix(title: string): string {
  const words = title
    .replace(/[^a-zA-Z0-9\s]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (words.length === 0) return 'WS'
  if (words.length === 1) return words[0].slice(0, 3).toUpperCase()
  return words
    .slice(0, 3)
    .map((w) => w[0])
    .join('')
    .toUpperCase()
}

export function formatCardKey(boardTitle: string, cardNumber: number): string {
  return `${boardPrefix(boardTitle)}-${cardNumber}`
}

interface ActiveWorkJoinedRow {
  id: string
  board_id: string
  card_id: string
  actor_member_id: string
  actor_name: string
  actor_type: 'human' | 'agent'
  action_text: string
  started_at: string
  last_heartbeat_at: string
  expires_at: string
  card_number: number
  card_title: string
  card_start_at: string | null
  card_due_at: string | null
  list_title: string
  board_title: string
  board_theme: string
}

interface CardSectorRow {
  id: string
  board_id: string
  number: number
  title: string
  start_at: string | null
  due_at: string | null
  due_complete: number
  updated_at: string
  list_title: string
}

interface WebhookFailRow {
  id: string
  board_id: string
  event_type: string
  status_code: number | null
  error: string | null
  created_at: string
}

interface CommsRow {
  id: string
  workspace_id: string
  sender_member_id: string
  sender_name: string
  sender_type: 'human' | 'agent'
  direction: 'tx' | 'rx'
  frequency_kind: 'directed' | 'sector' | 'all'
  target_agent_id: string | null
  board_id: string | null
  card_id: string | null
  comment_id: string | null
  input_mode: CommsInputMode
  transcript: string
  intent_class: CommsIntentClass
  proposal_id: string | null
  parent_transmission_id: string | null
  created_at: string
}

export function commsRowToDto(row: CommsRow): CommsTransmission {
  let frequency: CommsFrequency
  if (row.frequency_kind === 'directed' && row.target_agent_id) {
    frequency = {
      kind: 'directed',
      agentMemberId: row.target_agent_id,
      ...(row.card_id ? { cardId: row.card_id } : {}),
    }
  } else if (row.frequency_kind === 'sector' && row.board_id) {
    frequency = { kind: 'sector', boardId: row.board_id }
  } else {
    frequency = { kind: 'all' }
  }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    senderMemberId: row.sender_member_id,
    senderName: row.sender_name,
    senderType: row.sender_type,
    direction: row.direction,
    frequency,
    boardId: row.board_id,
    cardId: row.card_id,
    commentId: row.comment_id,
    inputMode: row.input_mode,
    transcript: row.transcript,
    intentClass: row.intent_class,
    proposalId: row.proposal_id,
    parentTransmissionId: row.parent_transmission_id,
    createdAt: row.created_at,
  }
}

function parseAgentRoleLabel(agentMetaJson: string | null): string {
  if (!agentMetaJson) return 'Agent'
  try {
    const meta = JSON.parse(agentMetaJson) as {
      provider?: string
      capabilities?: string[]
      description?: string
    }
    if (Array.isArray(meta.capabilities) && meta.capabilities.length > 0) {
      return String(meta.capabilities[0]).slice(0, 24)
    }
    if (meta.provider) return String(meta.provider).slice(0, 24)
  } catch {
    // ignore invalid JSON
  }
  return 'MCP'
}

export function getControlTowerSnapshot(ctx: Ctx, viewer: MemberRow): ControlTowerSnapshot {
  const now = nowIso(ctx)
  const nowMs = Date.parse(now)
  const dueSoonCutoffIso = new Date(nowMs + 4 * 60 * 60 * 1000).toISOString()
  const last24hIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString()
  const actor: Actor = { member: viewer, clientId: null }

  // Purge expired active work sessions first
  ctx.db.run('DELETE FROM card_active_work WHERE workspace_id = ? AND expires_at <= ?', [ctx.workspaceId, now])

  // Visible non-archived, non-template boards
  const allVisible = listVisibleBoards(ctx, viewer, { archived: 'exclude' })
  const operationalBoards = allVisible.filter((b) => !b.isTemplate)
  const boardMap = new Map(operationalBoards.map((b) => [b.id, b]))
  const visibleBoardIds = operationalBoards.map((b) => b.id)

  // Pending approval gates across all visible boards
  const pendingGates = listProposals(ctx, actor, { status: 'pending', limit: 50 }).filter(
    (p) => !p.boardId || boardMap.has(p.boardId) || viewer.role === 'admin',
  )
  const pendingGateByCard = new Map<string, string>()
  const pendingGateByAgent = new Map<string, { id: string; boardId: string; cardId: string | null; cardTitle: string | null; summary: string }>()
  for (const g of pendingGates) {
    if (g.cardId && !pendingGateByCard.has(g.cardId)) pendingGateByCard.set(g.cardId, g.id)
    if (!pendingGateByAgent.has(g.agentMemberId)) {
      pendingGateByAgent.set(g.agentMemberId, {
        id: g.id,
        boardId: g.boardId ?? '',
        cardId: g.cardId,
        cardTitle: g.cardTitle,
        summary: g.summary,
      })
    }
  }

  // Query all active work sessions on visible boards
  const activeWorkRows: ActiveWorkJoinedRow[] = visibleBoardIds.length
    ? ctx.db.all<ActiveWorkJoinedRow>(
        `SELECT aw.*,
                c.number AS card_number,
                c.title AS card_title,
                c.start_at AS card_start_at,
                c.due_at AS card_due_at,
                l.title AS list_title,
                b.title AS board_title,
                b.theme AS board_theme
         FROM card_active_work aw
         JOIN cards c ON c.id = aw.card_id AND c.archived_at IS NULL
         JOIN lists l ON l.id = c.list_id AND l.archived_at IS NULL
         JOIN boards b ON b.id = aw.board_id AND b.archived_at IS NULL
         WHERE aw.workspace_id = ?
           AND aw.expires_at > ?
           AND aw.board_id IN (${visibleBoardIds.map(() => '?').join(',')})
         ORDER BY aw.last_heartbeat_at DESC`,
        [ctx.workspaceId, now, ...visibleBoardIds],
      )
    : []

  const activeWorkStrips: ControlTowerWorkStrip[] = []
  const includedCardIds = new Set<string>()
  const activeSessionByAgent = new Map<string, ActiveWorkJoinedRow>()

  for (const row of activeWorkRows) {
    if (!activeSessionByAgent.has(row.actor_member_id)) {
      activeSessionByAgent.set(row.actor_member_id, row)
    }
    const accentKey = accentForTheme(row.board_theme)
    const accentHex = ACCENTS[accentKey].light.accent
    const gateId = pendingGateByCard.get(row.card_id)
    const isBlocked = BLOCKED_LIST_RE.test(row.list_title)
    const session: ActiveWorkSession = {
      id: row.id,
      boardId: row.board_id,
      cardId: row.card_id,
      actorMemberId: row.actor_member_id,
      actorName: row.actor_name,
      actorType: row.actor_type,
      actionText: row.action_text,
      startedAt: row.started_at,
      lastHeartbeatAt: row.last_heartbeat_at,
      expiresAt: row.expires_at,
    }
    activeWorkStrips.push({
      session,
      boardId: row.board_id,
      boardTitle: row.board_title,
      boardAccentKey: accentKey,
      boardAccentHex: accentHex,
      cardId: row.card_id,
      cardNumber: row.card_number,
      cardKey: formatCardKey(row.board_title, row.card_number),
      cardTitle: row.card_title,
      listTitle: row.list_title,
      startAt: row.card_start_at ?? row.started_at,
      dueAt: row.card_due_at ?? row.expires_at,
      status: gateId ? 'waiting_gate' : isBlocked ? 'blocked' : 'working',
      ...(gateId ? { gateId } : {}),
      actorMemberId: row.actor_member_id,
      actorName: row.actor_name,
      actorType: row.actor_type,
      actionText: row.action_text,
    })
    includedCardIds.add(row.card_id)
  }

  // Also surface cards that have a pending approval gate even if active_work expired
  for (const gate of pendingGates) {
    if (!gate.cardId || includedCardIds.has(gate.cardId)) continue
    const board = gate.boardId ? boardMap.get(gate.boardId) : undefined
    if (!board) continue
    const cardRow = ctx.db.get<{ number: number; title: string; start_at: string | null; due_at: string | null; list_title: string }>(
      `SELECT c.number, c.title, c.start_at, c.due_at, l.title AS list_title
       FROM cards c JOIN lists l ON l.id = c.list_id
       WHERE c.id = ? AND c.archived_at IS NULL`,
      [gate.cardId],
    )
    if (!cardRow) continue
    const accentKey = accentForTheme(board.theme)
    activeWorkStrips.push({
      session: null,
      boardId: board.id,
      boardTitle: board.title,
      boardAccentKey: accentKey,
      boardAccentHex: ACCENTS[accentKey].light.accent,
      cardId: gate.cardId,
      cardNumber: cardRow.number,
      cardKey: formatCardKey(board.title, cardRow.number),
      cardTitle: cardRow.title,
      listTitle: cardRow.list_title,
      startAt: cardRow.start_at ?? gate.createdAt,
      dueAt: cardRow.due_at ?? null,
      status: 'waiting_gate',
      gateId: gate.id,
      actorMemberId: gate.agentMemberId,
      actorName: gate.agentName,
      actorType: 'agent',
      actionText: `Waiting approval: ${gate.summary}`,
    })
    includedCardIds.add(gate.cardId)
  }

  // Query non-archived cards across visible boards for sectors, exceptions, shipped count, and scheduled strips
  const allCards: CardSectorRow[] = visibleBoardIds.length
    ? ctx.db.all<CardSectorRow>(
        `SELECT c.id, c.board_id, c.number, c.title, c.start_at, c.due_at, c.due_complete, c.updated_at,
                l.title AS list_title
         FROM cards c
         JOIN lists l ON l.id = c.list_id AND l.archived_at IS NULL
         WHERE c.board_id IN (${visibleBoardIds.map(() => '?').join(',')})
           AND c.archived_at IS NULL`,
        visibleBoardIds,
      )
    : []

  // Member types for human vs agent crew counts
  const memberTypes = new Map<string, 'human' | 'agent'>()
  const allWorkspaceMembers = ctx.db.all<MemberRow>(
    'SELECT * FROM members WHERE workspace_id = ?',
    [ctx.workspaceId],
  )
  for (const m of allWorkspaceMembers) {
    memberTypes.set(m.id, m.member_type === 'agent' ? 'agent' : 'human')
  }

  const cardsByBoard = new Map<string, CardSectorRow[]>()
  const exceptions: ControlTowerException[] = []
  let shippedTodayCount = 0

  for (const card of allCards) {
    const arr = cardsByBoard.get(card.board_id) ?? []
    arr.push(card)
    cardsByBoard.set(card.board_id, arr)

    const board = boardMap.get(card.board_id)
    if (!board) continue
    const accentKey = accentForTheme(board.theme)
    const accentHex = ACCENTS[accentKey].light.accent
    const isDone = card.due_complete === 1 || DONE_LIST_RE.test(card.list_title)
    const isBlocked = BLOCKED_LIST_RE.test(card.list_title)
    const cardKey = formatCardKey(board.title, card.number)

    if (isDone && card.updated_at >= last24hIso) {
      shippedTodayCount++
    }

    if (!isDone) {
      if (isBlocked) {
        exceptions.push({
          id: `exc_blk_${card.id}`,
          kind: 'blocked',
          severity: 'critical',
          boardId: board.id,
          boardTitle: board.title,
          boardAccentHex: accentHex,
          cardId: card.id,
          cardKey,
          title: card.title,
          detail: `Blocked in ${card.list_title}`,
          timestampIso: card.updated_at,
        })
      } else if (card.due_at && card.due_at < now) {
        exceptions.push({
          id: `exc_ovd_${card.id}`,
          kind: 'overdue',
          severity: 'critical',
          boardId: board.id,
          boardTitle: board.title,
          boardAccentHex: accentHex,
          cardId: card.id,
          cardKey,
          title: card.title,
          detail: `Overdue since ${card.due_at.slice(0, 10)}`,
          timestampIso: card.due_at,
        })
      } else if (card.due_at && card.due_at >= now && card.due_at <= dueSoonCutoffIso) {
        exceptions.push({
          id: `exc_soon_${card.id}`,
          kind: 'due_soon',
          severity: 'warning',
          boardId: board.id,
          boardTitle: board.title,
          boardAccentHex: accentHex,
          cardId: card.id,
          cardKey,
          title: card.title,
          detail: `Due within 4h (${card.due_at.slice(11, 16) || card.due_at.slice(0, 10)})`,
          timestampIso: card.due_at,
        })
      }

      // Include up to 16 scheduled/blocked cards in airspace if we have room
      if (!includedCardIds.has(card.id) && activeWorkStrips.length < 18 && (card.start_at || card.due_at || isBlocked)) {
        activeWorkStrips.push({
          session: null,
          boardId: board.id,
          boardTitle: board.title,
          boardAccentKey: accentKey,
          boardAccentHex: accentHex,
          cardId: card.id,
          cardNumber: card.number,
          cardKey,
          cardTitle: card.title,
          listTitle: card.list_title,
          startAt: card.start_at,
          dueAt: card.due_at,
          status: isBlocked ? 'blocked' : 'queued',
          actorMemberId: null,
          actorName: null,
          actorType: 'human',
          actionText: isBlocked ? `Blocked in ${card.list_title}` : card.list_title,
        })
        includedCardIds.add(card.id)
      }
    }
  }

  // Recent failed webhook deliveries on visible boards (last 24h)
  if (visibleBoardIds.length) {
    const failedHooks = ctx.db.all<WebhookFailRow>(
      `SELECT id, board_id, event_type, status_code, error, created_at
       FROM webhook_deliveries
       WHERE ok = 0 AND created_at >= ?
         AND board_id IN (${visibleBoardIds.map(() => '?').join(',')})
       ORDER BY created_at DESC
       LIMIT 6`,
      [last24hIso, ...visibleBoardIds],
    )
    for (const wh of failedHooks) {
      const board = boardMap.get(wh.board_id)
      if (!board) continue
      const accentKey = accentForTheme(board.theme)
      exceptions.push({
        id: `exc_wh_${wh.id}`,
        kind: 'webhook_failed',
        severity: 'warning',
        boardId: board.id,
        boardTitle: board.title,
        boardAccentHex: ACCENTS[accentKey].light.accent,
        cardId: null,
        cardKey: null,
        title: `Webhook ${wh.event_type} failed`,
        detail: wh.error || (wh.status_code ? `HTTP ${wh.status_code}` : 'Delivery error'),
        timestampIso: wh.created_at,
      })
    }
  }

  // Sort exceptions: critical first, then most recent/earliest due
  exceptions.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'critical' ? -1 : 1
    return a.timestampIso.localeCompare(b.timestampIso)
  })

  // Board sectors
  const sectors: BoardSectorSummary[] = operationalBoards
    .slice()
    .sort((a, b) => Number(b.starred) - Number(a.starred) || a.title.localeCompare(b.title))
    .map((board) => {
      const cards = cardsByBoard.get(board.id) ?? []
      let wip = 0
      let blocked = 0
      let done = 0
      let nextTarget: string | null = null
      for (const c of cards) {
        const isDone = c.due_complete === 1 || DONE_LIST_RE.test(c.list_title)
        const isBlocked = BLOCKED_LIST_RE.test(c.list_title)
        if (isDone) {
          done++
        } else {
          wip++
          if (isBlocked) blocked++
          if (c.due_at && (!nextTarget || c.due_at < nextTarget)) {
            nextTarget = c.due_at
          }
        }
      }
      let humanCount = 0
      let agentCount = 0
      for (const mid of board.memberIds) {
        if (memberTypes.get(mid) === 'agent') agentCount++
        else humanCount++
      }
      const total = cards.length
      const progressPct = total > 0 ? Math.round((done / total) * 100) : 0
      const accentKey = accentForTheme(board.theme)
      return {
        id: board.id,
        title: board.title,
        color: board.color,
        theme: board.theme,
        accentKey,
        accent: ACCENTS[accentKey].light.accent,
        starred: board.starred,
        humanCount,
        agentCount,
        wip,
        blocked,
        done,
        total,
        progressPct,
        nextTarget,
      }
    })

  // MCP Agent Fleet
  const agentMembers = allWorkspaceMembers
    .filter((m) => m.member_type === 'agent')
    .sort((a, b) => a.display_name.localeCompare(b.display_name))

  const oauthAgentIds = new Set(
    ctx.db
      .all<{ member_id: string }>(
        'SELECT DISTINCT member_id FROM oauth_tokens WHERE workspace_id = ? AND revoked_at IS NULL',
        [ctx.workspaceId],
      )
      .map((r) => r.member_id),
  )

  const agentFleet: AgentFleetStatus[] = agentMembers.map((m) => {
    const paused = m.status === 'suspended' || !!m.deactivated_at
    const active = activeSessionByAgent.get(m.id)
    const gate = pendingGateByAgent.get(m.id)
    let state: AgentOperationalState = 'idle'
    if (paused) state = 'paused'
    else if (gate) state = 'waiting_gate'
    else if (active) state = 'working'

    let activeCardKey: string | null = null
    let activeCardId: string | null = null
    let activeCardTitle: string | null = null
    let activeBoardId: string | null = null
    let activeActionText: string | null = null

    if (active) {
      activeCardKey = formatCardKey(active.board_title, active.card_number)
      activeCardId = active.card_id
      activeCardTitle = active.card_title
      activeBoardId = active.board_id
      activeActionText = active.action_text
    } else if (gate) {
      activeCardId = gate.cardId
      activeCardTitle = gate.cardTitle
      activeBoardId = gate.boardId
      activeActionText = gate.summary
      if (gate.cardId) {
        const b = boardMap.get(gate.boardId)
        const cNum = ctx.db.get<{ number: number }>('SELECT number FROM cards WHERE id = ?', [gate.cardId])?.number
        if (b && cNum) activeCardKey = formatCardKey(b.title, cNum)
      }
    }

    return {
      memberId: m.id,
      displayName: m.display_name,
      username: m.username,
      roleLabel: parseAgentRoleLabel(m.agent_meta_json ?? null),
      connectedVia: oauthAgentIds.has(m.id) ? 'mcp_oauth' : 'api_key',
      state,
      paused,
      activeCardId,
      activeCardKey,
      activeCardTitle,
      activeBoardId,
      activeActionText,
      pendingProposalId: gate?.id ?? null,
      lastHeartbeatIso: active?.last_heartbeat_at ?? m.updated_at ?? now,
    }
  })

  // Live @mention & Audit Tape (latest 25 entries)
  const auditResult = queryAuditLog(ctx, actor, { limit: 25, offset: 0 })
  const auditTape: AuditLogEntry[] = auditResult.entries

  // Recent Comms Transmissions (latest 25)
  const commsRows = ctx.db.all<CommsRow>(
    `SELECT * FROM comms_transmissions
     WHERE workspace_id = ?
     ORDER BY created_at DESC
     LIMIT 25`,
    [ctx.workspaceId],
  )
  const recentComms = commsRows
    .filter((r) => !r.board_id || boardMap.has(r.board_id) || viewer.role === 'admin')
    .map(commsRowToDto)

  const activeMcpCount = agentFleet.filter((a) => !a.paused).length
  const totalWip = sectors.reduce((sum, s) => sum + s.wip, 0)

  return {
    serverTimeIso: now,
    telemetry: {
      activeMcpCount,
      shippedTodayCount,
      pendingGatesCount: pendingGates.length,
      anomalyCount: exceptions.length,
      activeWorkCount: activeWorkRows.length,
      totalWip,
    },
    shippedTodayCount,
    activeWork: activeWorkStrips,
    pendingGates,
    exceptions: exceptions.slice(0, 20),
    sectors,
    agentFleet,
    auditTape,
    recentComms,
  }
}
