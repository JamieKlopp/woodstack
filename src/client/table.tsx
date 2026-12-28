import { Fragment, useState } from 'react'
import type { BoardSnapshot, CardSummary, CustomFieldDef, CustomFieldValue, Member } from '../shared/types'
import { buildTableGroups, computeCompletePct, summarizeCustomColumn, type TableGroupByKey } from '../shared/tableGrouping'
import { viewPresetLabels } from '../shared/viewPresets'
import { dueOf, formatWhen } from './format'
import { memberById } from './ui'

function renderCustomCell(field: CustomFieldDef, value: CustomFieldValue | undefined) {
  if (value === undefined || value === null || value === '') return ''
  if (field.fieldType === 'checkbox') return value ? '✓' : ''
  if (field.fieldType === 'url' && typeof value === 'string') {
    return (
      <a href={value} target="_blank" rel="noreferrer" className="linkish">
        {value.replace(/^https?:\/\//i, '').slice(0, 32)}
      </a>
    )
  }
  if (Array.isArray(value)) return value.join(', ')
  return String(value)
}

export function TableView({
  snapshot,
  members,
  onOpen,
  filterCard,
  selectable,
  selectedIds,
  onToggleSelect,
}: {
  snapshot: BoardSnapshot
  members: Member[]
  onOpen: (cardId: string) => void
  filterCard?: (card: CardSummary) => boolean
  selectable?: boolean
  selectedIds?: string[]
  onToggleSelect?: (cardId: string) => void
}) {
  const [groupBy, setGroupBy] = useState<TableGroupByKey>('none')
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())

  const lists = new Map(snapshot.lists.map((list) => [list.id, list.title]))
  const labels = new Map(snapshot.labels.map((label) => [label.id, label.name || label.color]))
  const cards = snapshot.cards.filter((card) => !card.archivedAt && (!filterCard || filterCard(card)))
  const customFields = snapshot.customFields ?? []
  const selectFields = customFields.filter((cf) => cf.fieldType === 'select' || cf.fieldType === 'multi_select')
  const preset = viewPresetLabels(snapshot.board.viewPreset)

  const completePct = computeCompletePct(cards)
  const groups = buildTableGroups(
    cards,
    {
      lists: snapshot.lists,
      labels: snapshot.labels,
      members,
      customFields,
    },
    groupBy,
  )
  const isGrouped = groupBy !== 'none'
  const totalCols = 6 + customFields.length + (selectable ? 1 : 0)

  const toggleGroup = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const renderCardRow = (card: CardSummary, rowKey: string) => (
    <tr key={rowKey} className={selectedIds?.includes(card.id) ? 'is-bulk-selected' : undefined}>
      {selectable && (
        <td className="table-select-cell">
          <input
            type="checkbox"
            aria-label={'Select ' + card.title}
            checked={selectedIds?.includes(card.id) ?? false}
            onChange={() => onToggleSelect?.(card.id)}
          />
        </td>
      )}
      <td>
        <button type="button" className="linkish" onClick={() => onOpen(card.id)}>
          {card.title}
        </button>
      </td>
      <td>{lists.get(card.listId) || ''}</td>
      <td>{card.memberIds.map((id) => memberById(members, id)?.displayName).filter(Boolean).join(', ')}</td>
      <td>{card.labelIds.map((id) => labels.get(id)).filter(Boolean).join(', ')}</td>
      <td>{card.startAt ? formatWhen(card.startAt, false) : ''}</td>
      <td>{card.dueAt ? formatWhen(card.dueAt, false) + (dueOf(card.dueAt, card.dueComplete) === 'complete' ? ' · done' : '') : ''}</td>
      {customFields.map((cf) => (
        <td key={cf.id}>{renderCustomCell(cf, card.customValues?.[cf.id])}</td>
      ))}
    </tr>
  )

  return (
    <div className="table-wrap">
      <div className="table-toolbar" role="toolbar" aria-label="Table grouping controls">
        <label className="table-group-control">
          <span>Group by</span>
          <select
            aria-label="Group table rows by"
            value={groupBy}
            onChange={(e) => {
              setGroupBy(e.target.value as TableGroupByKey)
              setCollapsed(new Set())
            }}
          >
            <option value="none">None</option>
            <option value="list">{preset.listSingular}</option>
            <option value="label">Label</option>
            <option value="assignee">Assignee</option>
            {selectFields.map((cf) => (
              <option key={cf.id} value={`field:${cf.id}`}>
                {cf.name}
              </option>
            ))}
          </select>
        </label>
        {isGrouped && groups.length > 0 && (
          <span className="table-group-meta">
            {groups.length} {groups.length === 1 ? 'group' : 'groups'}
          </span>
        )}
      </div>

      <table className="board-table">
        <thead>
          <tr>
            {selectable && <th aria-label="Select cards" />}
            <th>{preset.cardSingular}</th>
            <th>{preset.listSingular}</th>
            <th>People</th>
            <th>Labels</th>
            <th>Start</th>
            <th>Due</th>
            {customFields.map((cf) => (
              <th key={cf.id}>{cf.name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {!isGrouped
            ? cards.map((card) => renderCardRow(card, card.id))
            : groups.map((group) => {
                const isCollapsed = collapsed.has(group.key)
                return (
                  <Fragment key={group.key}>
                    <tr className="table-group-header">
                      <td colSpan={totalCols}>
                        <button
                          type="button"
                          className="table-group-toggle"
                          aria-expanded={!isCollapsed}
                          onClick={() => toggleGroup(group.key)}
                        >
                          <span className="table-group-chevron">{isCollapsed ? '▸' : '▾'}</span>
                          {group.color && (
                            <span
                              className="table-group-pill"
                              style={{ backgroundColor: group.color }}
                              aria-hidden="true"
                            />
                          )}
                          <span className="table-group-name">{group.label}</span>
                          <span className="table-group-count">{group.cards.length}</span>
                        </button>
                      </td>
                    </tr>
                    {!isCollapsed && (
                      <>
                        {group.cards.map((card) => renderCardRow(card, `${group.key}:${card.id}`))}
                        <tr className="table-group-rollup">
                          <td>COUNT {group.cards.length}</td>
                          <td />
                          <td />
                          <td />
                          <td />
                          <td>{group.completePct}% COMPLETE</td>
                          {customFields.map((cf) => (
                            <td key={cf.id}>{summarizeCustomColumn(cf, group.cards)}</td>
                          ))}
                        </tr>
                      </>
                    )}
                  </Fragment>
                )
              })}
        </tbody>
        {cards.length > 0 && (
          <tfoot className="table-rollup-foot">
            <tr>
              <td>COUNT {cards.length}</td>
              <td />
              <td />
              <td />
              <td />
              <td>{completePct}% COMPLETE</td>
              {customFields.map((cf) => (
                <td key={cf.id}>{summarizeCustomColumn(cf, cards)}</td>
              ))}
            </tr>
          </tfoot>
        )}
      </table>
      {cards.length === 0 && <p className="empty">No open {preset.cardPlural.toLowerCase()}.</p>}
    </div>
  )
}
