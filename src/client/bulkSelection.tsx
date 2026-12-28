import { useState } from 'react'
import type { List } from '../shared/types'
import { api } from './api'
import { messageOf } from './ui'

const EMPTY_SELECTION: string[] = []

export function useBulkSelection() {
  const [selectedIds, setSelectedIds] = useState<string[]>(EMPTY_SELECTION)
  const toggle = (id: string) =>
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  const clear = () => setSelectedIds(EMPTY_SELECTION)
  return { selectedIds, toggle, clear, isSelected: (id: string) => selectedIds.includes(id) }
}

export function BulkActionBar({
  boardId,
  lists,
  selectedIds,
  onClear,
  onDone,
  onError,
}: {
  boardId: string
  lists: List[]
  selectedIds: string[]
  onClear: () => void
  onDone: (message: string) => void
  onError: (message: string) => void
}) {
  const [target, setTarget] = useState('')
  const [busy, setBusy] = useState(false)
  if (selectedIds.length === 0) return null
  const openLists = lists.filter((l) => !l.archivedAt)

  const run = async (kind: 'bulk-move' | 'bulk-copy') => {
    const listId = target || openLists[0]?.id
    if (!listId) return
    setBusy(true)
    try {
      const res = await api<{ count: number; targetListTitle: string; pending_approval?: boolean }>(
        'api/boards/' + encodeURIComponent(boardId) + '/cards/' + kind,
        { method: 'POST', body: JSON.stringify({ cardIds: selectedIds, targetListId: listId }) },
      )
      if (res.pending_approval) onDone('Sent for approval')
      else onDone((kind === 'bulk-move' ? 'Moved ' : 'Copied ') + res.count + ' card' + (res.count === 1 ? '' : 's') + ' to ' + res.targetListTitle)
      onClear()
    } catch (err) {
      onError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="bulk-action-bar" role="toolbar" aria-label="Bulk card actions">
      <span className="bulk-action-count">{selectedIds.length} selected</span>
      <select aria-label="Destination list" value={target || openLists[0]?.id || ''} onChange={(e) => setTarget(e.target.value)} disabled={busy}>
        {openLists.map((l) => (
          <option key={l.id} value={l.id}>
            {l.title}
          </option>
        ))}
      </select>
      <button type="button" className="btn" disabled={busy} onClick={() => void run('bulk-move')}>
        Move to list…
      </button>
      <button type="button" className="btn" disabled={busy} onClick={() => void run('bulk-copy')}>
        Copy to list…
      </button>
      <button type="button" className="text-btn" disabled={busy} onClick={onClear}>
        Clear selection
      </button>
    </div>
  )
}
