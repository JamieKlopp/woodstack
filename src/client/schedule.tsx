import { useCallback, useEffect, useMemo, useState } from 'react'
import type { BoardSnapshot, CardSummary, DatedCheck, Label, Member } from '../shared/types'
import { dueState, type DueState } from '../shared/due'
import {
  addDays,
  atLocalHour,
  formatMonthYear,
  formatShortDay,
  isWeekend,
  layoutWeekSpans,
  localDay,
  monthWeeks,
  moveSchedule,
  parseDay,
  rangeDays,
  resizeSchedule,
  todayKey,
  weekGrid,
  type ScheduleRange,
  type ScheduleZoom,
} from '../shared/schedule'
import { api } from './api'
import { DatePickerField, type DatePatch } from './datePicker'
import { buildLocal, defaultClock } from './datePickerLogic'
import { Avatar, messageOf } from './ui'
import { EMPTY_MEMBERS, useStore } from './store'
import { ScheduleTimeline } from './timeline'
import { AiPmBuilderButton, AiPmBuilderWindow } from './aiPmPanel'
import { useTimelineUndo } from './timelineUndo'
import { ColumnsMenu, applyAssigneeDiff, useColumnLayout } from './columnControls'
import { GANTT_COLUMNS } from './columnLayout'
import {
  buildCardEntry,
  buildCheckEntry,
  colorForEntry,
  GanttBoard,
  TimelineBoard,
  type ColorBy,
  type ScheduleEntry,
} from './gantt'

export interface ScheduleFilters {
  q: string
  member: string
  due: '' | DueState
  files: boolean
  labels: string[]
}

export function ScheduleView({
  snapshot,
  mode,
  filters,
  onOpen,
}: {
  snapshot: BoardSnapshot
  mode: 'calendar' | 'timeline' | 'gantt'
  filters: ScheduleFilters
  onOpen: (cardId: string) => void
}) {
  const loadBoard = useStore((s) => s.loadBoard)
  const showToast = useStore((s) => s.showToast)
  const members = useStore((s) => s.session?.members) ?? EMPTY_MEMBERS
  const [calMode, setCalMode] = useState<'month' | 'week'>('month')
  const [zoom, setZoom] = useState<ScheduleZoom>('week')
  const [colorBy, setColorBy] = useState<ColorBy>('label')
  const [showTasks, setShowTasks] = useState(true)
  const [showCompleted, setShowCompleted] = useState(true)
  const [showUnscheduledInGantt, setShowUnscheduledInGantt] = useState(false)
  const [anchorDay, setAnchorDay] = useState(() => todayKey())
  const [quickAddDay, setQuickAddDay] = useState<string | null>(null)
  const [aiBuilderOpen, setAiBuilderOpen] = useState(false)
  const [error, setError] = useState('')

  const refreshBoard = useCallback(() => loadBoard(snapshot.board.id), [loadBoard, snapshot.board.id])
  const handleGanttToast = useCallback((text: string) => showToast({ text }), [showToast])
  const handleGanttUndoError = useCallback((err: unknown) => setError(messageOf(err)), [])

  const ganttUndo = useTimelineUndo(snapshot.board.id, {
    enabled: mode === 'gantt' && snapshot.board.canEdit,
    onAfterReplay: refreshBoard,
    onToast: handleGanttToast,
    onError: handleGanttUndoError,
  })

  const ganttColumns = useColumnLayout('gantt', snapshot.board.id, GANTT_COLUMNS)

  const changeGanttAssignees = async (cardId: string, nextIds: string[], prevIds: string[]) => {
    if (!snapshot.board.canEdit) return
    setError('')
    try {
      await applyAssigneeDiff(api, cardId, prevIds, nextIds)
      await loadBoard(snapshot.board.id)
      ganttUndo.push({
        label: nextIds.length === 0 ? 'Unassign members' : 'Change assignees',
        async undo() {
          await applyAssigneeDiff(api, cardId, nextIds, prevIds)
        },
        async redo() {
          await applyAssigneeDiff(api, cardId, prevIds, nextIds)
        },
      })
    } catch (err) {
      setError(messageOf(err))
      await loadBoard(snapshot.board.id)
    }
  }

  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000)
    return () => window.clearInterval(id)
  }, [])
  const people = useMemo(() => new Map(members.map((member) => [member.id, member])), [members])
  const listsById = useMemo(() => new Map(snapshot.lists.map((list) => [list.id, list])), [snapshot.lists])
  const labelsById = useMemo(() => new Map(snapshot.labels.map((label) => [label.id, label])), [snapshot.labels])
  const cardsById = useMemo(() => new Map(snapshot.cards.map((card) => [card.id, card])), [snapshot.cards])
  const openLists = useMemo(() => snapshot.lists.filter((list) => !list.archivedAt), [snapshot.lists])

  const query = filters.q.trim().toLowerCase()

  const filteredCards = useMemo(() => {
    return snapshot.cards.filter((card) => {
      if (card.archivedAt) return false
      if (query && !card.title.toLowerCase().includes(query) && !String(card.number).includes(query)) return false
      if (filters.member && !card.memberIds.includes(filters.member)) return false
      if (filters.due && dueState(card.dueAt, card.dueComplete, nowMs) !== filters.due) return false
      if (filters.files && card.counts.attachments === 0) return false
      if (filters.labels.length && !filters.labels.every((id) => card.labelIds.includes(id))) return false
      if (!showCompleted && card.dueComplete) return false
      return true
    })
  }, [snapshot.cards, query, filters.member, filters.due, filters.files, filters.labels, showCompleted, nowMs])

  const filteredChecks = useMemo(() => {
    // Checklist items no longer carry their own dates; only card-level start/due dates are scheduled.
    return [] as DatedCheck[]
  }, [])

  const scheduledCardEntries = useMemo(() => {
    return filteredCards
      .filter((card) => card.startAt || card.dueAt)
      .map((card) => buildCardEntry(card, listsById, nowMs))
      .sort((a, b) => {
        const ra = rangeDays(a.range)
        const rb = rangeDays(b.range)
        return (ra?.start ?? '').localeCompare(rb?.start ?? '') || a.cardNumber - b.cardNumber
      })
  }, [filteredCards, listsById, nowMs])

  const unscheduledCardEntries = useMemo(() => {
    return filteredCards
      .filter((card) => !card.startAt && !card.dueAt)
      .map((card) => buildCardEntry(card, listsById, nowMs))
  }, [filteredCards, listsById, nowMs])

  const checkEntries = useMemo(() => {
    return filteredChecks
      .map((item) => buildCheckEntry(item, cardsById.get(item.cardId), listsById, nowMs))
      .sort((a, b) => {
        const ra = rangeDays(a.range)
        const rb = rangeDays(b.range)
        return (ra?.start ?? '').localeCompare(rb?.start ?? '') || a.title.localeCompare(b.title)
      })
  }, [filteredChecks, cardsById, listsById, nowMs])

  const allScheduledEntries = useMemo(() => {
    return [...scheduledCardEntries, ...checkEntries].sort((a, b) => {
      const ra = rangeDays(a.range)
      const rb = rangeDays(b.range)
      return (ra?.start ?? '').localeCompare(rb?.start ?? '') || a.title.localeCompare(b.title)
    })
  }, [scheduledCardEntries, checkEntries])

  const anchorDate = useMemo(() => parseDay(anchorDay), [anchorDay])
  const anchorYear = anchorDate.getFullYear()
  const anchorMonth = anchorDate.getMonth()

  async function saveCardRange(cardId: string, next: ScheduleRange, label = 'Edit card dates') {
    setError('')
    const prevCard = snapshot.cards.find((item) => item.id === cardId)
    const prevRange: ScheduleRange = {
      startAt: prevCard?.startAt ?? null,
      dueAt: prevCard?.dueAt ?? null,
    }
    try {
      await api(`api/cards/${cardId}`, { method: 'PATCH', body: JSON.stringify(next) })
      await loadBoard(snapshot.board.id)
      if (mode === 'gantt' && (prevRange.startAt !== next.startAt || prevRange.dueAt !== next.dueAt)) {
        ganttUndo.push({
          label,
          async undo() {
            await api(`api/cards/${cardId}`, { method: 'PATCH', body: JSON.stringify(prevRange) })
          },
          async redo() {
            await api(`api/cards/${cardId}`, { method: 'PATCH', body: JSON.stringify(next) })
          },
        })
      }
    } catch (err) {
      setError(messageOf(err))
    }
  }

  async function saveCheckRange(checkId: string, next: ScheduleRange, label = 'Edit task dates') {
    setError('')
    const prevItem = snapshot.checks.find((item) => item.id === checkId)
    const prevRange: ScheduleRange = {
      startAt: prevItem?.startAt ?? null,
      dueAt: prevItem?.dueAt ?? null,
    }
    try {
      await api(`api/check-items/${checkId}`, { method: 'PATCH', body: JSON.stringify(next) })
      await loadBoard(snapshot.board.id)
      if (mode === 'gantt' && (prevRange.startAt !== next.startAt || prevRange.dueAt !== next.dueAt)) {
        ganttUndo.push({
          label,
          async undo() {
            await api(`api/check-items/${checkId}`, { method: 'PATCH', body: JSON.stringify(prevRange) })
          },
          async redo() {
            await api(`api/check-items/${checkId}`, { method: 'PATCH', body: JSON.stringify(next) })
          },
        })
      }
    } catch (err) {
      setError(messageOf(err))
    }
  }

  async function saveEntryRange(entry: ScheduleEntry, next: ScheduleRange, label?: string) {
    if (!snapshot.board.canEdit) return
    if (entry.kind === 'card') await saveCardRange(entry.id, next, label)
    else await saveCheckRange(entry.id, next, label)
  }

  async function toggleComplete(entry: ScheduleEntry) {
    if (!snapshot.board.canEdit) return
    setError('')
    const prevCompleted = entry.completed
    const nextCompleted = !entry.completed
    try {
      if (entry.kind === 'card') {
        await api(`api/cards/${entry.id}`, { method: 'PATCH', body: JSON.stringify({ dueComplete: nextCompleted }) })
      } else {
        await api(`api/check-items/${entry.id}`, { method: 'PATCH', body: JSON.stringify({ checked: nextCompleted }) })
      }
      await loadBoard(snapshot.board.id)
      if (mode === 'gantt') {
        ganttUndo.push({
          label: nextCompleted ? 'Mark complete' : 'Mark incomplete',
          async undo() {
            if (entry.kind === 'card') {
              await api(`api/cards/${entry.id}`, { method: 'PATCH', body: JSON.stringify({ dueComplete: prevCompleted }) })
            } else {
              await api(`api/check-items/${entry.id}`, { method: 'PATCH', body: JSON.stringify({ checked: prevCompleted }) })
            }
          },
          async redo() {
            if (entry.kind === 'card') {
              await api(`api/cards/${entry.id}`, { method: 'PATCH', body: JSON.stringify({ dueComplete: nextCompleted }) })
            } else {
              await api(`api/check-items/${entry.id}`, { method: 'PATCH', body: JSON.stringify({ checked: nextCompleted }) })
            }
          },
        })
      }
    } catch (err) {
      setError(messageOf(err))
    }
  }

  function dropOnDay(day: string, payload: string) {
    if (!snapshot.board.canEdit) return
    const [kind, id] = payload.split(':')
    if (kind === 'card') {
      const card = snapshot.cards.find((item) => item.id === id)
      if (!card) return
      void saveCardRange(card.id, moveSchedule({ startAt: card.startAt, dueAt: card.dueAt }, day), 'Schedule card')
    }
    if (kind === 'check') {
      const item = snapshot.checks.find((entry) => entry.id === id)
      if (!item) return
      void saveCheckRange(item.id, moveSchedule({ startAt: item.startAt, dueAt: item.dueAt }, day), 'Schedule task')
    }
  }

  function stepRange(dir: -1 | 1) {
    if (mode === 'calendar') {
      if (calMode === 'month') {
        const next = new Date(anchorYear, anchorMonth + dir, 1)
        const pad = (n: number) => String(n).padStart(2, '0')
        setAnchorDay(`${next.getFullYear()}-${pad(next.getMonth() + 1)}-01`)
      } else {
        setAnchorDay((day) => addDays(day, dir * 7))
      }
    } else {
      const step = zoom === 'day' ? 14 : zoom === 'week' ? 28 : 45
      setAnchorDay((day) => addDays(day, dir * step))
    }
  }

  const rangeHeading = useMemo(() => {
    if (mode === 'calendar') {
      if (calMode === 'month') return formatMonthYear(anchorYear, anchorMonth)
      const days = weekGrid(anchorDay)
      return `${formatShortDay(days[0].day)} – ${formatShortDay(days[6].day)}, ${parseDay(days[6].day).getFullYear()}`
    }
    return formatMonthYear(anchorYear, anchorMonth)
  }, [mode, calMode, anchorYear, anchorMonth, anchorDay])

  const boardMembers = useMemo(() => {
    const allowed = new Set(snapshot.members.map((m) => m.memberId))
    const workspaceVisible = snapshot.board.visibility === 'workspace'
    return members.filter((m) => !m.deactivated && (workspaceVisible || m.role === 'admin' || allowed.size === 0 || allowed.has(m.id)))
  }, [members, snapshot.members, snapshot.board.visibility])

  if (mode === 'timeline') {
    return (
      <ScheduleTimeline
        snapshot={snapshot}
        filteredCards={filteredCards}
        people={people}
        labels={labelsById}
        listsById={listsById}
        openLists={openLists}
        boardMembers={boardMembers}
        onOpenCard={onOpen}
        onRefresh={() => loadBoard(snapshot.board.id)}
      />
    )
  }

  return (
    <div className="cal">
      {error && <p className="banner bad">{error}</p>}
      <div className="cal-toolbar" role="toolbar" aria-label="Schedule controls">
        <div className="cal-toolbar-group">
          <button type="button" className="ghost" onClick={() => stepRange(-1)} aria-label="Previous range">←</button>
          <button type="button" className="ghost" onClick={() => setAnchorDay(todayKey())}>Today</button>
          <button type="button" className="ghost" onClick={() => stepRange(1)} aria-label="Next range">→</button>
          <h2 className="cal-month">{rangeHeading}</h2>
        </div>

        <div className="cal-toolbar-group">
          {mode === 'calendar' ? (
            <div className="seg" role="group" aria-label="Calendar range">
              <button type="button" className={calMode === 'month' ? 'on' : undefined} onClick={() => setCalMode('month')}>Month</button>
              <button type="button" className={calMode === 'week' ? 'on' : undefined} onClick={() => setCalMode('week')}>Week</button>
            </div>
          ) : (
            <div className="seg" role="group" aria-label="Time scale">
              {(['day', 'week', 'month'] as const).map((level) => (
                <button
                  key={level}
                  type="button"
                  className={zoom === level ? 'on' : undefined}
                  onClick={() => setZoom(level)}
                >
                  {level[0].toUpperCase() + level.slice(1)}
                </button>
              ))}
            </div>
          )}

          <label className="cal-toggle">
            <input type="checkbox" checked={showCompleted} onChange={(e) => setShowCompleted(e.target.checked)} />
            Completed
          </label>
          {mode === 'gantt' && (
            <label className="cal-toggle">
              <input type="checkbox" checked={showUnscheduledInGantt} onChange={(e) => setShowUnscheduledInGantt(e.target.checked)} />
              Unscheduled
            </label>
          )}
          <select
            aria-label="Color bars by"
            className="cal-select"
            value={colorBy}
            onChange={(e) => setColorBy(e.target.value as ColorBy)}
          >
            <option value="label">Color: Label</option>
            <option value="list">Color: List</option>
            <option value="status">Color: Status</option>
          </select>

          {snapshot.board.canEdit && openLists.length > 0 && (
            <button type="button" className="primary" onClick={() => setQuickAddDay(todayKey())}>
              + Add card
            </button>
          )}
          {mode === 'gantt' && snapshot.board.canEdit && openLists.length > 0 && (
            <AiPmBuilderButton open={aiBuilderOpen} onClick={() => setAiBuilderOpen((v) => !v)} variant="cal" />
          )}
          {mode === 'gantt' && <ColumnsMenu specs={GANTT_COLUMNS} layout={ganttColumns} variant="cal" />}
          {mode === 'gantt' && snapshot.board.canEdit && (
            <div className="cal-undo-group" role="group" aria-label="Undo and redo">
              <button
                type="button"
                className="ghost cal-undo-btn"
                disabled={!ganttUndo.canUndo || ganttUndo.busy}
                onClick={() => void ganttUndo.undo()}
                title={ganttUndo.undoLabel ? `Undo: ${ganttUndo.undoLabel} (Ctrl+Z)` : 'Nothing to undo (Ctrl+Z)'}
                aria-label={ganttUndo.undoLabel ? `Undo: ${ganttUndo.undoLabel}` : 'Undo'}
                data-testid="gantt-undo-btn"
              >
                ↶ Undo
              </button>
              <button
                type="button"
                className="ghost cal-undo-btn"
                disabled={!ganttUndo.canRedo || ganttUndo.busy}
                onClick={() => void ganttUndo.redo()}
                title={ganttUndo.redoLabel ? `Redo: ${ganttUndo.redoLabel} (Ctrl+Shift+Z)` : 'Nothing to redo (Ctrl+Shift+Z)'}
                aria-label={ganttUndo.redoLabel ? `Redo: ${ganttUndo.redoLabel}` : 'Redo'}
                data-testid="gantt-redo-btn"
              >
                ↷ Redo
              </button>
            </div>
          )}
          <span
            className={snapshot.board.canEdit ? 'sync-pill live' : 'sync-pill ro'}
            title={snapshot.board.canEdit ? 'Changes sync live to everyone viewing this board' : 'Read-only access'}
          >
            {snapshot.board.canEdit ? 'Live sync' : 'Read-only'}
          </span>
        </div>
      </div>

      {mode === 'calendar' && calMode === 'month' && (
        <MonthCalendar
          year={anchorYear}
          month={anchorMonth}
          entries={allScheduledEntries}
          people={people}
          labels={labelsById}
          colorBy={colorBy}
          canEdit={snapshot.board.canEdit}
          onOpen={onOpen}
          onDrop={dropOnDay}
          onQuickAdd={(day) => setQuickAddDay(day)}
          onToggleComplete={(entry) => void toggleComplete(entry)}
          onNudge={(entry, days) => {
            const base = localDay(entry.range.dueAt) || localDay(entry.range.startAt) || todayKey()
            void saveEntryRange(entry, moveSchedule(entry.range, addDays(base, days)))
          }}
        />
      )}

      {mode === 'calendar' && calMode === 'week' && (
        <WeekCalendar
          anchorDay={anchorDay}
          entries={allScheduledEntries}
          people={people}
          labels={labelsById}
          colorBy={colorBy}
          canEdit={snapshot.board.canEdit}
          onOpen={onOpen}
          onDrop={dropOnDay}
          onQuickAdd={(day) => setQuickAddDay(day)}
          onToggleComplete={(entry) => void toggleComplete(entry)}
        />
      )}

      {mode === 'gantt' && (
        <GanttBoard
          boardId={snapshot.board.id}
          boardMembers={boardMembers}
          columnsControl={ganttColumns}
          onSetAssignees={snapshot.board.canEdit ? changeGanttAssignees : undefined}
          cards={scheduledCardEntries}
          checks={checkEntries}
          unscheduledCards={unscheduledCardEntries}
          showTasks={showTasks}
          showUnscheduled={showUnscheduledInGantt}
          anchorDay={anchorDay}
          zoom={zoom}
          people={people}
          labels={labelsById}
          colorBy={colorBy}
          canEdit={snapshot.board.canEdit}
          onOpen={onOpen}
          onMove={(entry, day) => void saveEntryRange(entry, moveSchedule(entry.range, day), 'Move card dates')}
          onResize={(entry, edge, day) => void saveEntryRange(entry, resizeSchedule(entry.range, edge, day), 'Resize card')}
          onSetDates={(entry, next) => void saveEntryRange(entry, next, 'Edit card dates')}
          canEditDates={(entry) => {
            const parent = entry.card ?? snapshot.cards.find((card) => card.id === entry.cardId)
            return !parent?.archivedAt && !listsById.get(entry.listId)?.archivedAt
          }}
          onToggleComplete={(entry) => void toggleComplete(entry)}
          onDropUnscheduled={dropOnDay}
        />
      )}

      <div className="tray" aria-label="Unscheduled cards">
        <strong>Unscheduled ({unscheduledCardEntries.length})</strong>
        {unscheduledCardEntries.length === 0 && <span className="muted">Every open card has a date.</span>}
        {unscheduledCardEntries.map((entry) => (
          <button
            key={entry.id}
            type="button"
            className="tray-chip"
            draggable={snapshot.board.canEdit}
            onDragStart={(event) => event.dataTransfer.setData('text/plain', `card:${entry.id}`)}
            onClick={() => onOpen(entry.cardId)}
            title={snapshot.board.canEdit ? 'Drag onto a date to schedule, or click to open' : entry.title}
          >
            {entry.title}
          </button>
        ))}
      </div>

      {mode === 'gantt' && aiBuilderOpen && snapshot.board.canEdit && (
        <AiPmBuilderWindow
          boardId={snapshot.board.id}
          boardTitle={snapshot.board.title}
          viewLabel="Gantt"
          onClose={() => setAiBuilderOpen(false)}
          onRefresh={() => loadBoard(snapshot.board.id)}
        />
      )}

      {quickAddDay && snapshot.board.canEdit && openLists.length > 0 && (
        <QuickAddDialog
          initialDay={quickAddDay}
          lists={openLists}
          members={boardMembers}
          onClose={() => setQuickAddDay(null)}
          onCreated={async (created) => {
            setQuickAddDay(null)
            await loadBoard(snapshot.board.id)
            if (mode === 'gantt' && created?.id) {
              ganttUndo.push({
                label: 'Add card',
                async undo() {
                  await api(`api/cards/${created.id}/archive`, { method: 'POST' })
                },
                async redo() {
                  await api(`api/cards/${created.id}/restore`, { method: 'POST' })
                },
              })
            }
          }}
        />
      )}
    </div>
  )
}

function MonthCalendar(props: {
  year: number
  month: number
  entries: ScheduleEntry[]
  people: Map<string, Member>
  labels: Map<string, Label>
  colorBy: ColorBy
  canEdit: boolean
  onOpen: (cardId: string) => void
  onDrop: (day: string, payload: string) => void
  onQuickAdd: (day: string) => void
  onToggleComplete: (entry: ScheduleEntry) => void
  onNudge: (entry: ScheduleEntry, days: number) => void
}) {
  const [overDay, setOverDay] = useState<string | null>(null)
  const weeks = useMemo(() => monthWeeks(props.year, props.month), [props.year, props.month])
  const today = todayKey()
  const label = formatMonthYear(props.year, props.month)

  const spanInputs = useMemo(
    () => props.entries.map((entry) => ({ id: entry.key, range: entry.range, item: entry })),
    [props.entries],
  )

  return (
    <div className="cal-month-wrap" role="grid" aria-label={label}>
      <div className="cal-dow-row" role="row">
        {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((name) => (
          <div key={name} className="cal-dow" role="columnheader">{name}</div>
        ))}
      </div>
      {weeks.map((week) => {
        const weekStart = week[0].day
        const weekEnd = week[6].day
        const spans = layoutWeekSpans(spanInputs, weekStart, weekEnd)
        const maxLane = spans.reduce((max, s) => Math.max(max, s.lane), -1)
        const laneCount = maxLane + 1
        return (
          <div key={weekStart} className="cal-week-row" role="row">
            <div className="cal-week-bg">
              {week.map((cell) => {
                const isToday = cell.day === today
                const wknd = isWeekend(cell.day)
                const isOver = overDay === cell.day
                return (
                  <div
                    key={cell.day}
                    role="gridcell"
                    data-day={cell.day}
                    className={`cal-day${cell.inMonth ? '' : ' out'}${wknd ? ' wknd' : ''}${isToday ? ' today' : ''}${isOver ? ' over' : ''}`}
                    onDragOver={(event) => {
                      if (!props.canEdit) return
                      event.preventDefault()
                      if (overDay !== cell.day) setOverDay(cell.day)
                    }}
                    onDragLeave={() => {
                      if (overDay === cell.day) setOverDay(null)
                    }}
                    onDrop={(event) => {
                      event.preventDefault()
                      setOverDay(null)
                      const payload = event.dataTransfer.getData('text/plain')
                      if (payload) props.onDrop(cell.day, payload)
                    }}
                  >
                    <div className="cal-day-head">
                      <span className={`num${isToday ? ' today-badge' : ''}`}>{Number(cell.day.slice(8))}</span>
                      {props.canEdit && (
                        <button
                          type="button"
                          className="cal-add-btn"
                          aria-label={`Add card on ${cell.day}`}
                          onClick={() => props.onQuickAdd(cell.day)}
                        >
                          +
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
            <div
              className="cal-week-spans"
              style={{ minHeight: Math.max(64, laneCount * 28 + 8) }}
            >
              {spans.map((span) => {
                const entry = span.item
                const palette = colorForEntry(entry, props.colorBy, props.labels)
                const owners = entry.memberIds.map((id) => props.people.get(id)).filter((m): m is Member => !!m)
                const titleTip = entry.subtitle
                  ? `${entry.title} (${entry.subtitle}) · ${formatShortDay(span.startDay)}${span.startDay === span.endDay ? '' : ` – ${formatShortDay(span.endDay)}`}`
                  : `${entry.title} · ${formatShortDay(span.startDay)}${span.startDay === span.endDay ? '' : ` – ${formatShortDay(span.endDay)}`}`
                return (
                  <div
                    key={`${span.id}-${weekStart}`}
                    className={`cal-span${entry.kind === 'check' ? ' check' : ''}${entry.completed ? ' done' : ''}${span.continuesLeft ? ' cont-l' : ''}${span.continuesRight ? ' cont-r' : ''}`}
                    style={{
                      gridColumn: `${span.colStart + 1} / span ${span.colSpan}`,
                      gridRow: span.lane + 1,
                      background: palette.bg,
                      color: palette.fg,
                    }}
                    title={titleTip}
                    draggable={props.canEdit}
                    onDragStart={(event) => event.dataTransfer.setData('text/plain', entry.key)}
                    onKeyDown={(event) => {
                      if (!props.canEdit || !event.altKey) return
                      if (event.key === 'ArrowLeft') {
                        event.preventDefault()
                        props.onNudge(entry, -1)
                      }
                      if (event.key === 'ArrowRight') {
                        event.preventDefault()
                        props.onNudge(entry, 1)
                      }
                    }}
                  >
                    {props.canEdit && (
                      <input
                        type="checkbox"
                        className="cal-span-check"
                        aria-label={`Mark ${entry.title} complete`}
                        checked={entry.completed}
                        onClick={(event) => event.stopPropagation()}
                        onChange={() => props.onToggleComplete(entry)}
                      />
                    )}
                    <button
                      type="button"
                      className="cal-span-btn"
                      style={{ color: palette.fg }}
                      onClick={() => props.onOpen(entry.cardId)}
                    >
                      {entry.kind === 'check' && <span className="cal-span-tag">☑</span>}
                      <span className="cal-span-text">{entry.title}</span>
                    </button>
                    {owners.length > 0 && (
                      <span className="cal-span-avatars">
                        {owners.slice(0, 2).map((person) => (
                          <Avatar key={person.id} person={person} size={18} />
                        ))}
                      </span>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function WeekCalendar(props: {
  anchorDay: string
  entries: ScheduleEntry[]
  people: Map<string, Member>
  labels: Map<string, Label>
  colorBy: ColorBy
  canEdit: boolean
  onOpen: (cardId: string) => void
  onDrop: (day: string, payload: string) => void
  onQuickAdd: (day: string) => void
  onToggleComplete: (entry: ScheduleEntry) => void
}) {
  const [overDay, setOverDay] = useState<string | null>(null)
  const days = useMemo(() => weekGrid(props.anchorDay), [props.anchorDay])
  const today = todayKey()
  const weekStart = days[0].day
  const weekEnd = days[6].day

  const multiDay = useMemo(
    () =>
      props.entries
        .filter((entry) => {
          const b = rangeDays(entry.range)
          return b && b.start !== b.end
        })
        .map((entry) => ({ id: entry.key, range: entry.range, item: entry })),
    [props.entries],
  )
  const spans = useMemo(() => layoutWeekSpans(multiDay, weekStart, weekEnd), [multiDay, weekStart, weekEnd])

  return (
    <div className="cal-week-view" role="grid" aria-label="Week calendar">
      <div className="cal-week-headers">
        {days.map((cell) => {
          const d = parseDay(cell.day)
          const isToday = cell.day === today
          return (
            <div key={cell.day} className={`cal-wk-head${isToday ? ' today' : ''}`}>
              <span className="cal-wk-dow">{d.toLocaleDateString(undefined, { weekday: 'short' })}</span>
              <span className={`num${isToday ? ' today-badge' : ''}`}>{d.getDate()}</span>
              {props.canEdit && (
                <button
                  type="button"
                  className="cal-add-btn visible"
                  aria-label={`Add card on ${cell.day}`}
                  onClick={() => props.onQuickAdd(cell.day)}
                >
                  +
                </button>
              )}
            </div>
          )
        })}
      </div>

      {spans.length > 0 && (
        <div className="cal-week-spans-band">
          <div className="cal-week-spans">
            {spans.map((span) => {
              const entry = span.item
              const palette = colorForEntry(entry, props.colorBy, props.labels)
              const owners = entry.memberIds.map((id) => props.people.get(id)).filter((m): m is Member => !!m)
              return (
                <div
                  key={span.id}
                  className={`cal-span${entry.kind === 'check' ? ' check' : ''}${entry.completed ? ' done' : ''}${span.continuesLeft ? ' cont-l' : ''}${span.continuesRight ? ' cont-r' : ''}`}
                  style={{
                    gridColumn: `${span.colStart + 1} / span ${span.colSpan}`,
                    gridRow: span.lane + 1,
                    background: palette.bg,
                    color: palette.fg,
                  }}
                  draggable={props.canEdit}
                  onDragStart={(event) => event.dataTransfer.setData('text/plain', entry.key)}
                >
                  <button type="button" className="cal-span-btn" style={{ color: palette.fg }} onClick={() => props.onOpen(entry.cardId)}>
                    {entry.kind === 'check' && <span className="cal-span-tag">☑</span>}
                    <span className="cal-span-text">{entry.title}</span>
                  </button>
                  {owners.length > 0 && (
                    <span className="cal-span-avatars">
                      {owners.slice(0, 2).map((person) => <Avatar key={person.id} person={person} size={18} />)}
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      <div className="cal-wk-cols">
        {days.map((cell) => {
          const singleDayItems = props.entries.filter((entry) => {
            const b = rangeDays(entry.range)
            return b && b.start === b.end && b.start === cell.day
          })
          const isOver = overDay === cell.day
          const wknd = isWeekend(cell.day)
          return (
            <div
              key={cell.day}
              data-day={cell.day}
              className={`cal-wk-col${wknd ? ' wknd' : ''}${isOver ? ' over' : ''}`}
              onDragOver={(event) => {
                if (!props.canEdit) return
                event.preventDefault()
                if (overDay !== cell.day) setOverDay(cell.day)
              }}
              onDragLeave={() => {
                if (overDay === cell.day) setOverDay(null)
              }}
              onDrop={(event) => {
                event.preventDefault()
                setOverDay(null)
                const payload = event.dataTransfer.getData('text/plain')
                if (payload) props.onDrop(cell.day, payload)
              }}
            >
              {singleDayItems.map((entry) => {
                const palette = colorForEntry(entry, props.colorBy, props.labels)
                const owners = entry.memberIds.map((id) => props.people.get(id)).filter((m): m is Member => !!m)
                return (
                  <div
                    key={entry.key}
                    className={`cal-wk-card${entry.completed ? ' done' : ''}`}
                    style={{ borderLeftColor: palette.bg }}
                    draggable={props.canEdit}
                    onDragStart={(event) => event.dataTransfer.setData('text/plain', entry.key)}
                  >
                    <div className="cal-wk-card-top">
                      {props.canEdit && (
                        <input
                          type="checkbox"
                          className="sched-check"
                          aria-label={`Mark ${entry.title} complete`}
                          checked={entry.completed}
                          onChange={() => props.onToggleComplete(entry)}
                        />
                      )}
                      <button type="button" className="cal-wk-card-title" onClick={() => props.onOpen(entry.cardId)}>
                        {entry.title}
                      </button>
                    </div>
                    <div className="cal-wk-card-meta">
                      {(entry.kind === 'check' || entry.listTitle) && (
                        <span className="sched-kind-tag">{entry.kind === 'check' ? 'Task' : entry.listTitle}</span>
                      )}
                      {entry.checkCount > 0 && (
                        <span className="muted">☑ {entry.checkDone}/{entry.checkCount}</span>
                      )}
                      <span className="cal-wk-card-owners">
                        {owners.slice(0, 2).map((person) => <Avatar key={person.id} person={person} size={18} />)}
                      </span>
                    </div>
                  </div>
                )
              })}
              {singleDayItems.length === 0 && <span className="muted cal-wk-empty">—</span>}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function QuickAddDialog(props: {
  initialDay: string
  lists: BoardSnapshot['lists']
  members: Member[]
  onClose: () => void
  onCreated: (created?: CardSummary) => Promise<void>
}) {
  const [title, setTitle] = useState('')
  const [listId, setListId] = useState(props.lists[0]?.id ?? '')
  const [startDay, setStartDay] = useState<string | null>(props.initialDay ? (() => { const b = buildLocal(props.initialDay, defaultClock('start')); return b.ok ? b.iso : null })() : null)
  const [dueDay, setDueDay] = useState<string | null>(props.initialDay ? (() => { const b = buildLocal(props.initialDay, defaultClock('due')); return b.ok ? b.iso : null })() : null)
  const [assigneeId, setAssigneeId] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!title.trim() || !listId) return
    setSaving(true)
    setError('')
    try {
      const startAt = startDay
      const dueAt = dueDay
      if (startAt && dueAt && new Date(startAt).getTime() > new Date(dueAt).getTime()) {
        setError('The start date is after the due date.')
        setSaving(false)
        return
      }
      const created = await api<CardSummary>(`api/lists/${listId}/cards`, {
        method: 'POST',
        body: JSON.stringify({
          title: title.trim(),
          startAt,
          dueAt,
          memberIds: assigneeId ? [assigneeId] : undefined,
        }),
      })
      await props.onCreated(created)
    } catch (err) {
      setError(messageOf(err))
      setSaving(false)
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={props.onClose}>
      <div className="modal cal-quick-modal" role="dialog" aria-modal="true" aria-label="Add scheduled card" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>Add scheduled card</h3>
          <button type="button" className="icon-btn" aria-label="Close" onClick={props.onClose}>×</button>
        </div>
        {error && <p className="banner bad">{error}</p>}
        <form onSubmit={(e) => void submit(e)} className="cal-quick-form">
          <label>
            Title
            <input
              autoFocus
              required
              placeholder="Card title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label>
            List
            <select value={listId} onChange={(e) => setListId(e.target.value)}>
              {props.lists.map((list) => (
                <option key={list.id} value={list.id}>{list.title}</option>
              ))}
            </select>
          </label>
          <div className="cal-quick-dates">
            <div className="cal-quick-date">
              <span>Start date</span>
              <DatePickerField
                field="start"
                group="calendar-create"
                startAt={startDay}
                dueAt={dueDay}
                cardTitle={title || 'New card'}
                canEdit
                draft
                save={async (body: DatePatch) => {
                  if (body.startAt !== undefined) setStartDay(body.startAt)
                  if (body.dueAt !== undefined) setDueDay(body.dueAt)
                }}
              />
            </div>
            <div className="cal-quick-date">
              <span>Due date</span>
              <DatePickerField
                field="due"
                group="calendar-create"
                startAt={startDay}
                dueAt={dueDay}
                cardTitle={title || 'New card'}
                canEdit
                draft
                save={async (body: DatePatch) => {
                  if (body.startAt !== undefined) setStartDay(body.startAt)
                  if (body.dueAt !== undefined) setDueDay(body.dueAt)
                }}
              />
            </div>
          </div>
          {props.members.length > 0 && (
            <label>
              Assignee
              <select value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)}>
                <option value="">Unassigned</option>
                {props.members.map((member) => (
                  <option key={member.id} value={member.id}>{member.displayName}</option>
                ))}
              </select>
            </label>
          )}
          <div className="cal-quick-actions">
            <button type="button" className="ghost" onClick={props.onClose}>Cancel</button>
            <button type="submit" className="primary" disabled={saving || !title.trim()}>
              {saving ? 'Adding…' : 'Add to calendar'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
