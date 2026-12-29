import { useCallback, useMemo, useRef, useState } from 'react'
import type { CardSummary, DatedCheck, Label, List, Member } from '../shared/types'
import { dueState, type DueState } from '../shared/due'
import { boardHex, labelHex, onColor } from '../shared/palette'
import {
  addDays,
  atLocalHour,
  buildTimelineAxis,
  dayDiff,
  durationDays,
  formatShortDay,
  isWeekend,
  localDay,
  parseDay,
  rangeDays,
  todayKey,
  type ScheduleRange,
  type ScheduleZoom,
} from '../shared/schedule'
import { Avatar } from './ui'
import { DatePickerField, type DatePatch } from './datePicker'
import { ganttLabelLayout } from './ganttLabels'
import { AssigneeCell, ColumnHeader, useColumnLayout, type ColumnLayoutApi } from './columnControls'
import { GANTT_COLUMNS, gridTemplate, totalColumnsWidth } from './columnLayout'

export type ColorBy = 'label' | 'list' | 'status'

export interface ScheduleEntry {
  key: string
  id: string
  kind: 'card' | 'check'
  cardId: string
  cardNumber: number
  title: string
  subtitle?: string
  listId: string
  listTitle: string
  listColor: string | null
  range: ScheduleRange
  completed: boolean
  dueState: DueState
  memberIds: string[]
  labelIds: string[]
  progress: number | null
  checkCount: number
  checkDone: number
  card?: CardSummary
  check?: DatedCheck
}

export function colorForEntry(
  entry: ScheduleEntry,
  colorBy: ColorBy,
  labels: Map<string, Label>,
): { bg: string; fg: string; accent: string } {
  if (colorBy === 'status') {
    if (entry.completed || entry.dueState === 'complete') return { bg: '#2e7d32', fg: '#ffffff', accent: '#1b5e20' }
    if (entry.dueState === 'overdue') return { bg: '#c62828', fg: '#ffffff', accent: '#8e0000' }
    if (entry.dueState === 'soon') return { bg: '#d97706', fg: '#ffffff', accent: '#92400e' }
    return { bg: '#393939', fg: '#ffffff', accent: '#4f46e5' }
  }
  if (colorBy === 'list') {
    const hex = entry.listColor ? boardHex(entry.listColor) : '#393939'
    return { bg: hex, fg: onColor(hex), accent: hex }
  }
  const firstLabel = entry.labelIds.map((id) => labels.get(id)).find(Boolean)
  if (firstLabel) {
    const hex = labelHex(firstLabel.color)
    return { bg: hex, fg: onColor(hex), accent: hex }
  }
  if (entry.listColor) {
    const hex = boardHex(entry.listColor)
    return { bg: hex, fg: onColor(hex), accent: hex }
  }
  if (entry.kind === 'check') {
    return { bg: '#4b5563', fg: '#ffffff', accent: '#4f46e5' }
  }
  return { bg: '#393939', fg: '#ffffff', accent: '#4f46e5' }
}

export function buildCardEntry(
  card: CardSummary,
  lists: Map<string, List>,
  nowMs: number,
): ScheduleEntry {
  const list = lists.get(card.listId)
  const checkCount = card.counts.checkItems
  const checkDone = card.counts.checkItemsChecked
  const progress = card.dueComplete ? 1 : checkCount > 0 ? checkDone / checkCount : null
  return {
    key: `card:${card.id}`,
    id: card.id,
    kind: 'card',
    cardId: card.id,
    cardNumber: card.number,
    title: card.title,
    listId: card.listId,
    listTitle: list?.title ?? '',
    listColor: list?.color ?? null,
    range: { startAt: card.startAt, dueAt: card.dueAt },
    completed: card.dueComplete,
    dueState: dueState(card.dueAt, card.dueComplete, nowMs),
    memberIds: card.memberIds,
    labelIds: card.labelIds,
    progress,
    checkCount,
    checkDone,
    card,
  }
}

export function buildCheckEntry(
  item: DatedCheck,
  parentCard: CardSummary | undefined,
  lists: Map<string, List>,
  nowMs: number,
): ScheduleEntry {
  const list = parentCard ? lists.get(parentCard.listId) : undefined
  return {
    key: `check:${item.id}`,
    id: item.id,
    kind: 'check',
    cardId: item.cardId,
    cardNumber: item.cardNumber,
    title: item.text,
    subtitle: item.cardTitle,
    listId: parentCard?.listId ?? '',
    listTitle: list?.title ?? '',
    listColor: list?.color ?? null,
    range: { startAt: item.startAt, dueAt: item.dueAt },
    completed: item.checked,
    dueState: dueState(item.dueAt, item.checked, nowMs),
    memberIds: item.assigneeId ? [item.assigneeId] : [],
    labelIds: parentCard?.labelIds ?? [],
    progress: item.checked ? 1 : 0,
    checkCount: 0,
    checkDone: 0,
    check: item,
  }
}

function dayHeaderTick(day: string, zoom: ScheduleZoom): string {
  const date = parseDay(day)
  if (zoom === 'day') {
    const dow = date.toLocaleDateString(undefined, { weekday: 'narrow' })
    return `${dow} ${date.getDate()}`
  }
  if (zoom === 'week') {
    return String(date.getDate())
  }
  return date.getDate() === 1 || date.getDay() === 1 ? String(date.getDate()) : ''
}

interface AxisHeaderProps {
  axis: ReturnType<typeof buildTimelineAxis>
  today: string
  zoom: ScheduleZoom
}

function AxisHeader({ axis, today, zoom }: AxisHeaderProps) {
  const totalWidth = axis.days.length * axis.dayWidth
  return (
    <div className="gantt-axis-head" style={{ width: totalWidth }}>
      <div className="gantt-months">
        {axis.months.map((m) => (
          <div
            key={m.key}
            className="gantt-month-cell"
            style={{ width: m.span * axis.dayWidth }}
          >
            {m.label}
          </div>
        ))}
      </div>
      <div
        className="gantt-days"
        style={{ gridTemplateColumns: `repeat(${axis.days.length}, ${axis.dayWidth}px)` }}
      >
        {axis.days.map((day) => {
          const isToday = day === today
          const wknd = isWeekend(day)
          return (
            <span
              key={day}
              className={`gantt-day-tick${isToday ? ' today' : ''}${wknd ? ' wknd' : ''}`}
              title={day}
            >
              {dayHeaderTick(day, zoom)}
            </span>
          )
        })}
      </div>
    </div>
  )
}

interface BarLaneProps {
  entry: ScheduleEntry
  axis: ReturnType<typeof buildTimelineAxis>
  todayIndex: number
  canEdit: boolean
  colorBy: ColorBy
  labels: Map<string, Label>
  slim?: boolean
  onOpen: (cardId: string) => void
  onMove: (entry: ScheduleEntry, day: string) => void
  onResize: (entry: ScheduleEntry, edge: 'start' | 'due', day: string) => void
  onDropPayload?: (day: string, payload: string) => void
}

function BarLane({
  entry,
  axis,
  todayIndex,
  canEdit,
  colorBy,
  labels,
  slim,
  onOpen,
  onMove,
  onResize,
  onDropPayload,
}: BarLaneProps) {
  const [dragOver, setDragOver] = useState(false)
  const totalWidth = axis.days.length * axis.dayWidth
  const bounds = rangeDays(entry.range)
  const palette = colorForEntry(entry, colorBy, labels)

  let barNode: React.ReactNode = null
  if (bounds) {
    const rawFrom = dayDiff(axis.startDay, bounds.start)
    const rawTo = dayDiff(axis.startDay, bounds.end)
    if (rawTo >= 0 && rawFrom < axis.days.length) {
      const clampedFrom = Math.max(0, rawFrom)
      const clampedTo = Math.min(axis.days.length - 1, rawTo)
      const leftPx = clampedFrom * axis.dayWidth + 2
      const widthPx = Math.max(Math.min(axis.dayWidth, 24), (clampedTo - clampedFrom + 1) * axis.dayWidth - 4)
      const isSingleDay = bounds.start === bounds.end
      const pct = entry.progress !== null ? Math.round(entry.progress * 100) : null
      const tip = `${entry.title} (${formatShortDay(bounds.start)}${isSingleDay ? '' : ` – ${formatShortDay(bounds.end)}`})`
      const labelLayout = ganttLabelLayout(totalWidth, leftPx, widthPx)
      const narrow = labelLayout.placement !== 'inside'
      barNode = (
        <div
          className={`gantt-bar${slim ? ' slim' : ''}${entry.completed ? ' done' : ''}${isSingleDay ? ' milestone' : ''}`}
          title={tip}
          style={{
            left: leftPx,
            width: widthPx,
            background: palette.bg,
            color: palette.fg,
          }}
          draggable={canEdit}
          onDragStart={(event) => {
            event.dataTransfer.setData('text/plain', `bar-move:${entry.key}`)
          }}
          onClick={() => onOpen(entry.cardId)}
        >
          {pct !== null && pct > 0 && (
            <span
              className="gantt-bar-progress"
              style={{ width: `${pct}%` }}
              aria-hidden="true"
            />
          )}
          {canEdit && (
            <span
              className="handle left"
              draggable
              aria-label={`Resize start of ${entry.title}`}
              onClick={(event) => event.stopPropagation()}
              onDragStart={(event) => {
                event.stopPropagation()
                event.dataTransfer.setData('text/plain', `bar-start:${entry.key}`)
              }}
            />
          )}
          {!narrow && (
            <span className="gantt-bar-label">
              {entry.kind === 'check' ? '☑ ' : ''}
              {entry.title}
            </span>
          )}
          {canEdit && (
            <span
              className="handle right"
              draggable
              aria-label={`Resize due date of ${entry.title}`}
              onClick={(event) => event.stopPropagation()}
              onDragStart={(event) => {
                event.stopPropagation()
                event.dataTransfer.setData('text/plain', `bar-due:${entry.key}`)
              }}
            />
          )}
        </div>
      )
    }
  }

  let trailingLabel: React.ReactNode = null
  if (barNode && bounds) {
    const rawFrom = dayDiff(axis.startDay, bounds.start)
    const rawTo = dayDiff(axis.startDay, bounds.end)
    const leftPx = Math.max(0, rawFrom) * axis.dayWidth + 2
    const widthPx = Math.max(
      Math.min(axis.dayWidth, 24),
      (Math.min(axis.days.length - 1, rawTo) - Math.max(0, rawFrom) + 1) * axis.dayWidth - 4,
    )
    const labelLayout = ganttLabelLayout(totalWidth, leftPx, widthPx)
    if (labelLayout.placement !== 'inside' && labelLayout.maxWidth > 0) {
      const title = `${entry.title} (${formatShortDay(bounds.start)}${bounds.start === bounds.end ? '' : ` – ${formatShortDay(bounds.end)}`})`
      trailingLabel = (
        <span
          className={`gantt-trailing-label gantt-lane-trailing${entry.completed ? ' done' : ''}`}
          title={title}
          style={{
            ...(labelLayout.placement === 'leading'
              ? { left: 'auto', right: totalWidth - labelLayout.labelLeft }
              : { left: labelLayout.labelLeft }),
            maxWidth: labelLayout.maxWidth,
          }}
          onClick={() => onOpen(entry.cardId)}
        >
          <span className="gantt-trailing-title">
            {entry.kind === 'check' ? '☑ ' : ''}
            {entry.title}
          </span>
        </span>
      )
    }
  }

  return (
    <div
      className={`gantt-lane${dragOver ? ' over' : ''}`}
      style={{ width: totalWidth }}
      onDragOver={(event) => {
        if (!canEdit) return
        event.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(event) => {
        event.preventDefault()
        setDragOver(false)
        if (!canEdit) return
        const rect = event.currentTarget.getBoundingClientRect()
        const ratio = Math.min(0.999, Math.max(0, (event.clientX - rect.left) / rect.width))
        const day = axis.days[Math.floor(ratio * axis.days.length)]
        if (!day) return
        const payload = event.dataTransfer.getData('text/plain')
        if (payload === `bar-start:${entry.key}`) {
          onResize(entry, 'start', day)
        } else if (payload === `bar-due:${entry.key}`) {
          onResize(entry, 'due', day)
        } else if (payload === `bar-move:${entry.key}`) {
          onMove(entry, day)
        } else if (payload && onDropPayload) {
          onDropPayload(day, payload)
        }
      }}
    >
      <div
        className="gantt-lane-grid"
        style={{ gridTemplateColumns: `repeat(${axis.days.length}, ${axis.dayWidth}px)` }}
        aria-hidden="true"
      >
        {axis.days.map((day) => (
          <span key={day} className={isWeekend(day) ? 'wknd' : undefined} />
        ))}
      </div>
      {todayIndex >= 0 && (
        <span
          className="gantt-today-line"
          style={{ left: todayIndex * axis.dayWidth + Math.floor(axis.dayWidth / 2) }}
          aria-hidden="true"
        />
      )}
      {barNode}
      {trailingLabel}
    </div>
  )
}

export function TimelineBoard(props: {
  entries: ScheduleEntry[]
  anchorDay: string
  zoom: ScheduleZoom
  people: Map<string, Member>
  labels: Map<string, Label>
  colorBy: ColorBy
  canEdit: boolean
  onOpen: (cardId: string) => void
  onMove: (entry: ScheduleEntry, day: string) => void
  onResize: (entry: ScheduleEntry, edge: 'start' | 'due', day: string) => void
  onToggleComplete: (entry: ScheduleEntry) => void
  onDropUnscheduled: (day: string, payload: string) => void
}) {
  const today = todayKey()
  const axis = useMemo(
    () => buildTimelineAxis(addDays(props.anchorDay, -3), props.zoom),
    [props.anchorDay, props.zoom],
  )
  const todayIndex = axis.days.indexOf(today)

  return (
    <div className="gantt-wrap timeline-mode" role="region" aria-label="Timeline view">
      <div className="gantt-scroll">
        <div className="tl-row-grid head">
          <div className="tl-sticky-cell head">Item</div>
          <AxisHeader axis={axis} today={today} zoom={props.zoom} />
        </div>
        {props.entries.map((entry) => {
          const owners = entry.memberIds.map((id) => props.people.get(id)).filter((m): m is Member => !!m)
          return (
            <div className="tl-row-grid" key={entry.key}>
              <div className="tl-sticky-cell">
                <input
                  type="checkbox"
                  className="sched-check"
                  aria-label={`Mark ${entry.title} complete`}
                  checked={entry.completed}
                  disabled={!props.canEdit}
                  onChange={() => props.onToggleComplete(entry)}
                />
                <button
                  type="button"
                  className={`tl-name linkish${entry.completed ? ' done' : ''}`}
                  onClick={() => props.onOpen(entry.cardId)}
                  title={entry.subtitle ? `${entry.title} (${entry.subtitle})` : entry.title}
                >
                  {entry.kind === 'check' && <span className="sched-kind-tag">Task</span>}
                  <span className="tl-title-text">{entry.title}</span>
                </button>
                <span className="tl-avatars">
                  {owners.slice(0, 2).map((person) => (
                    <Avatar key={person.id} person={person} size={20} />
                  ))}
                </span>
              </div>
              <BarLane
                entry={entry}
                axis={axis}
                todayIndex={todayIndex}
                canEdit={props.canEdit}
                colorBy={props.colorBy}
                labels={props.labels}
                slim={entry.kind === 'check'}
                onOpen={props.onOpen}
                onMove={props.onMove}
                onResize={props.onResize}
                onDropPayload={props.onDropUnscheduled}
              />
            </div>
          )
        })}
        {props.entries.length === 0 && (
          <p className="empty">No scheduled cards or tasks match the current filters. Drag a card from Unscheduled or add dates to a card.</p>
        )}
      </div>
    </div>
  )
}

export function GanttBoard(props: {
  boardId: string
  boardMembers?: Member[]
  onSetAssignees?: (cardId: string, nextIds: string[], prevIds: string[]) => Promise<void> | void
  columnsControl?: ColumnLayoutApi
  cards: ScheduleEntry[]
  checks: ScheduleEntry[]
  unscheduledCards: ScheduleEntry[]
  showTasks: boolean
  showUnscheduled: boolean
  anchorDay: string
  zoom: ScheduleZoom
  people: Map<string, Member>
  labels: Map<string, Label>
  colorBy: ColorBy
  canEdit: boolean
  onOpen: (cardId: string) => void
  onMove: (entry: ScheduleEntry, day: string) => void
  onResize: (entry: ScheduleEntry, edge: 'start' | 'due', day: string) => void
  onSetDates: (entry: ScheduleEntry, next: ScheduleRange) => void
  onToggleComplete: (entry: ScheduleEntry) => void
  onDropUnscheduled: (day: string, payload: string) => void
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const ownColumns = useColumnLayout('gantt', props.boardId, GANTT_COLUMNS)
  const columns = props.columnsControl ?? ownColumns
  const ganttColsTemplate = gridTemplate(columns.layout, GANTT_COLUMNS)
  const ganttColsWidth = totalColumnsWidth(columns.layout, GANTT_COLUMNS)
  const ganttScrollRef = useRef<HTMLDivElement | null>(null)
  const measureGantt = useCallback(() => ganttScrollRef.current, [])
  const ganttColsStyle = { gridTemplateColumns: ganttColsTemplate, width: ganttColsWidth, flexBasis: ganttColsWidth }
  const assignableMembers = useMemo(() => {
    if (props.boardMembers && props.boardMembers.length > 0) return props.boardMembers
    return [...props.people.values()].filter((m) => !m.deactivated)
  }, [props.boardMembers, props.people])
  const today = todayKey()
  const axis = useMemo(
    () => buildTimelineAxis(addDays(props.anchorDay, -3), props.zoom),
    [props.anchorDay, props.zoom],
  )
  const todayIndex = axis.days.indexOf(today)

  const checksByCard = useMemo(() => {
    const map = new Map<string, ScheduleEntry[]>()
    for (const check of props.checks) {
      const list = map.get(check.cardId) ?? []
      list.push(check)
      map.set(check.cardId, list)
    }
    return map
  }, [props.checks])

  // Build hierarchical Gantt rows: parent card -> indented child dated tasks
  const rows = useMemo(() => {
    const result: Array<{ entry: ScheduleEntry; isChild: boolean; childCount: number }> = []
    const seenCardIds = new Set<string>()
    const orderedCards = props.showUnscheduled
      ? [...props.cards, ...props.unscheduledCards]
      : [...props.cards]

    for (const cardEntry of orderedCards) {
      seenCardIds.add(cardEntry.cardId)
      const children = props.showTasks ? checksByCard.get(cardEntry.cardId) ?? [] : []
      result.push({ entry: cardEntry, isChild: false, childCount: children.length })
      if (!collapsed[cardEntry.cardId]) {
        for (const child of children) {
          result.push({ entry: child, isChild: true, childCount: 0 })
        }
      }
    }

    // Include dated tasks whose parent card has no dates (and isn't already shown)
    if (props.showTasks) {
      for (const [cardId, children] of checksByCard.entries()) {
        if (seenCardIds.has(cardId)) continue
        const unschedParent = props.unscheduledCards.find((c) => c.cardId === cardId)
        if (unschedParent) {
          seenCardIds.add(cardId)
          result.push({ entry: unschedParent, isChild: false, childCount: children.length })
          if (!collapsed[cardId]) {
            for (const child of children) {
              result.push({ entry: child, isChild: true, childCount: 0 })
            }
          }
        } else {
          for (const child of children) {
            result.push({ entry: child, isChild: false, childCount: 0 })
          }
        }
      }
    }
    return result
  }, [props.cards, props.unscheduledCards, props.showUnscheduled, props.showTasks, checksByCard, collapsed])

  function handleDateInput(entry: ScheduleEntry, field: 'start' | 'due', value: string) {
    if (!props.canEdit) return
    if (field === 'start') {
      const startAt = value ? atLocalHour(value, 9) : null
      let dueAt = entry.range.dueAt
      if (startAt && dueAt && Date.parse(dueAt) < Date.parse(startAt)) {
        dueAt = atLocalHour(value, 17)
      }
      props.onSetDates(entry, { startAt, dueAt })
    } else {
      const dueAt = value ? atLocalHour(value, 17) : null
      let startAt = entry.range.startAt
      if (startAt && dueAt && Date.parse(startAt) > Date.parse(dueAt)) {
        startAt = atLocalHour(value, 9)
      }
      props.onSetDates(entry, { startAt, dueAt })
    }
  }

  return (
    <div className="gantt-wrap gantt-mode" role="region" aria-label="Gantt chart view">
      <div className="gantt-scroll" ref={ganttScrollRef}>
        <div className="gantt-row-grid head">
          <div className="gantt-grid-cols head" style={ganttColsStyle}>
            {GANTT_COLUMNS.map((spec) => (
              <ColumnHeader
                key={spec.id}
                spec={spec}
                layout={columns}
                measureRoot={measureGantt}
                cellSelector={`.gantt-grid-cols:not(.head) > [data-col="${spec.id}"]`}
                className={`gcol-${spec.id}`}
              />
            ))}
          </div>
          <AxisHeader axis={axis} today={today} zoom={props.zoom} />
        </div>
        {rows.map(({ entry, isChild, childCount }) => {
          const startDay = localDay(entry.range.startAt)
          const dueDay = localDay(entry.range.dueAt)
          const dur = durationDays(entry.range)
          const owners = entry.memberIds.map((id) => props.people.get(id)).filter((m): m is Member => !!m)
          const isCollapsed = !!collapsed[entry.cardId]
          return (
            <div className={`gantt-row-grid${isChild ? ' child-row' : ''}`} key={entry.key}>
              <div className="gantt-grid-cols" style={ganttColsStyle}>
                <div className="gcol-title" data-col="title">
                  {!isChild && childCount > 0 ? (
                    <button
                      type="button"
                      className="gantt-caret"
                      aria-label={isCollapsed ? `Expand tasks for ${entry.title}` : `Collapse tasks for ${entry.title}`}
                      onClick={() => setCollapsed((prev) => ({ ...prev, [entry.cardId]: !prev[entry.cardId] }))}
                    >
                      {isCollapsed ? '▸' : '▾'}
                    </button>
                  ) : (
                    <span className="gantt-caret-pad" aria-hidden="true">{isChild ? '↳' : ''}</span>
                  )}
                  <input
                    type="checkbox"
                    className="sched-check"
                    aria-label={`Mark ${entry.title} complete`}
                    checked={entry.completed}
                    disabled={!props.canEdit}
                    onChange={() => props.onToggleComplete(entry)}
                  />
                  <button
                    type="button"
                    className={`tl-name linkish${entry.completed ? ' done' : ''}`}
                    onClick={() => props.onOpen(entry.cardId)}
                    title={entry.title}
                  >
                    <span className="tl-title-text">{entry.title}</span>
                  </button>
                </div>
                <div
                  className={columns.isCollapsed('owner') ? 'gcol-owner col-collapsed-cell' : 'gcol-owner'}
                  data-col="owner"
                >
                  {entry.kind === 'card' && props.onSetAssignees ? (
                    <AssigneeCell
                      cardId={entry.cardId}
                      cardTitle={entry.title}
                      memberIds={entry.memberIds}
                      inactiveMemberIds={entry.card?.inactiveMemberIds ?? (entry.check?.assigneeInactive && entry.check.assigneeId ? [entry.check.assigneeId] : undefined)}
                      members={assignableMembers}
                      people={props.people}
                      canEdit={props.canEdit}
                      onChange={props.onSetAssignees}
                    />
                  ) : owners.length > 0 ? (
                    owners.slice(0, 2).map((person) => <Avatar key={person.id} person={person} size={20} />)
                  ) : (
                    <span className="muted">—</span>
                  )}
                </div>
                <div className={columns.isCollapsed('start') ? 'gcol-date col-collapsed-cell' : 'gcol-date'} data-col="start">
                                    <DatePickerField
                    field="start"
                    group={`gantt-${entry.key}`}
                    startAt={entry.range.startAt}
                    dueAt={entry.range.dueAt}
                    isMilestone={entry.card?.isMilestone}
                    cardTitle={entry.title}
                    canEdit={props.canEdit && !entry.card?.archivedAt}
                    compact
                    showTime={false}
                    includeTitle
                    save={async (body: DatePatch) => {
                      props.onSetDates(entry, {
                        startAt: body.startAt !== undefined ? body.startAt : entry.range.startAt,
                        dueAt: body.dueAt !== undefined ? body.dueAt : entry.range.dueAt,
                      })
                    }}
                  />
                </div>
                <div className={columns.isCollapsed('due') ? 'gcol-date col-collapsed-cell' : 'gcol-date'} data-col="due">
                                    <DatePickerField
                    field="due"
                    group={`gantt-${entry.key}`}
                    startAt={entry.range.startAt}
                    dueAt={entry.range.dueAt}
                    isMilestone={entry.card?.isMilestone}
                    cardTitle={entry.title}
                    canEdit={props.canEdit && !entry.card?.archivedAt}
                    compact
                    showTime={false}
                    includeTitle
                    save={async (body: DatePatch) => {
                      props.onSetDates(entry, {
                        startAt: body.startAt !== undefined ? body.startAt : entry.range.startAt,
                        dueAt: body.dueAt !== undefined ? body.dueAt : entry.range.dueAt,
                      })
                    }}
                  />
                </div>
                <div className={columns.isCollapsed('dur') ? 'gcol-dur col-collapsed-cell' : 'gcol-dur'} data-col="dur">
                  {dur ? `${dur}d` : <span className="muted">—</span>}
                </div>
              </div>
              <BarLane
                entry={entry}
                axis={axis}
                todayIndex={todayIndex}
                canEdit={props.canEdit}
                colorBy={props.colorBy}
                labels={props.labels}
                slim={isChild}
                onOpen={props.onOpen}
                onMove={props.onMove}
                onResize={props.onResize}
                onDropPayload={props.onDropUnscheduled}
              />
            </div>
          )
        })}
        {rows.length === 0 && (
          <p className="empty">No scheduled cards or tasks yet. Toggle "Show unscheduled" or add dates to a card to populate the Gantt chart.</p>
        )}
      </div>
    </div>
  )
}
