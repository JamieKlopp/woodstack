import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Member } from '../shared/types'
import { Avatar } from './ui'
import { useStore } from './store'
import {
  autoFitWidth,
  defaultLayout,
  loadColumnLayout,
  measureNaturalWidths,
  resetColumnLayout,
  saveColumnLayout,
  setColumnCollapsed,
  setColumnWidth,
  specById,
  type ColumnLayout,
  type ColumnSpec,
  type ColumnView,
} from './columnLayout'

export function useColumnLayout(view: ColumnView, boardId: string, specs: readonly ColumnSpec[]) {
  const memberId = useStore((s) => s.session?.me?.id ?? null)
  const [layout, setLayout] = useState<ColumnLayout>(() => loadColumnLayout(view, memberId, boardId, specs))
  const loadedKey = useRef(`${memberId ?? ''}:${boardId}`)

  useEffect(() => {
    const key = `${memberId ?? ''}:${boardId}`
    if (loadedKey.current !== key) {
      loadedKey.current = key
      setLayout(loadColumnLayout(view, memberId, boardId, specs))
    }
  }, [view, memberId, boardId, specs])

  const persist = useCallback(
    (next: ColumnLayout) => {
      saveColumnLayout(view, memberId, boardId, next)
      return next
    },
    [view, memberId, boardId],
  )

  const resize = useCallback(
    (id: string, width: number) => {
      const spec = specById(specs, id)
      if (!spec) return
      setLayout((prev) => persist(setColumnWidth(prev, spec, width)))
    },
    [specs, persist],
  )

  const setCollapsed = useCallback(
    (id: string, collapsed: boolean) => {
      const spec = specById(specs, id)
      if (!spec) return
      setLayout((prev) => persist(setColumnCollapsed(prev, spec, collapsed)))
    },
    [specs, persist],
  )

  const reset = useCallback(() => {
    resetColumnLayout(view, memberId, boardId)
    setLayout(defaultLayout(specs))
  }, [view, memberId, boardId, specs])

  const isCollapsed = useCallback((id: string) => layout.collapsed.includes(id), [layout])

  return { layout, resize, setCollapsed, reset, isCollapsed }
}

export type ColumnLayoutApi = ReturnType<typeof useColumnLayout>

/** Spreadsheet-style drag handle on the right edge of a header cell. */
export function ColumnResizeHandle({
  spec,
  width,
  onResize,
  measureRoot,
  cellSelector,
}: {
  spec: ColumnSpec
  width: number
  onResize: (id: string, width: number) => void
  measureRoot: () => ParentNode | null
  cellSelector: string
}) {
  const [active, setActive] = useState(false)
  const widthRef = useRef(width)
  widthRef.current = width

  const onPointerDown = (e: React.PointerEvent<HTMLSpanElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    const startWidth = widthRef.current
    const handle = e.currentTarget
    try {
      handle.setPointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
    setActive(true)
    document.body.classList.add('col-resizing')
    let latest = startWidth
    const move = (ev: PointerEvent) => {
      latest = startWidth + (ev.clientX - startX)
      onResize(spec.id, latest)
    }
    const up = () => {
      setActive(false)
      document.body.classList.remove('col-resizing')
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      handle.removeEventListener('pointercancel', up)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
    handle.addEventListener('pointercancel', up)
  }

  const autoFit = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const root = measureRoot()
    if (!root) return
    const cells = Array.from(root.querySelectorAll<HTMLElement>(cellSelector))
    onResize(spec.id, autoFitWidth(measureNaturalWidths(cells), spec))
  }

  return (
    <span
      className={active ? 'col-resize-handle active' : 'col-resize-handle'}
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize ${spec.label} column (double-click to auto-fit)`}
      title="Drag to resize · double-click to auto-fit"
      data-col-resize={spec.id}
      onPointerDown={onPointerDown}
      onDoubleClick={autoFit}
      onClick={(e) => e.stopPropagation()}
    />
  )
}

/** Header cell content: label, collapse button, resize handle — or a slim expand strip when collapsed. */
export function ColumnHeader({
  spec,
  layout,
  measureRoot,
  cellSelector,
  className,
  children,
}: {
  spec: ColumnSpec
  layout: ColumnLayoutApi

  measureRoot: () => ParentNode | null
  cellSelector: string
  className: string
  children?: ReactNode
}) {
  const collapsed = layout.isCollapsed(spec.id)
  if (collapsed) {
    return (
      <div className={`${className} col-collapsed-cell col-head-cell`} data-col={spec.id}>
        <button
          type="button"
          className="col-expand-strip"
          title={`Show ${spec.label} column`}
          aria-label={`Expand ${spec.label} column`}
          data-col-expand={spec.id}
          onClick={() => layout.setCollapsed(spec.id, false)}
        >
          <span aria-hidden="true">›</span>
        </button>
      </div>
    )
  }
  const width = layout.layout.widths[spec.id] ?? spec.defaultWidth
  return (
    <div className={`${className} col-head-cell`} data-col={spec.id}>
      <span className="col-head-label">{children ?? spec.label}</span>
      {spec.collapsible && (
        <button
          type="button"
          className="col-collapse-btn"
          title={`Hide ${spec.label} column`}
          aria-label={`Collapse ${spec.label} column`}
          data-col-collapse={spec.id}
          onClick={(e) => {
            e.stopPropagation()
            layout.setCollapsed(spec.id, true)
          }}
        >
          ‹
        </button>
      )}
      <ColumnResizeHandle
        spec={spec}
        width={width}
        onResize={layout.resize}
        measureRoot={measureRoot}
        cellSelector={cellSelector}
      />
    </div>
  )
}

/** Toolbar "Columns" menu: show/hide columns and reset widths. */
export function ColumnsMenu({
  specs,
  layout,
  variant = 'pm',
}: {
  specs: readonly ColumnSpec[]
  layout: ColumnLayoutApi
  variant?: 'pm' | 'cal'
}) {
  const [open, setOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const popRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState({ left: 0, top: 0 })

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return
    const r = btnRef.current.getBoundingClientRect()
    setPos({ left: Math.max(8, Math.min(window.innerWidth - 228, r.left)), top: r.bottom + 4 })
  }, [open])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (popRef.current?.contains(t) || btnRef.current?.contains(t)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const hidden = layout.layout.collapsed.length
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`${variant === 'pm' ? 'pm-btn' : 'ghost'} columns-menu-btn${hidden ? ' has-hidden' : ''}`}
        aria-haspopup="true"
        aria-expanded={open}
        data-testid="columns-menu-btn"
        onClick={() => setOpen((v) => !v)}
        title="Show, hide, or reset columns"
      >
        ▦ Columns{hidden ? ` (${hidden} hidden)` : ''}
      </button>
      {open &&
        createPortal(
          <div
            ref={popRef}
            className="columns-menu-pop"
            role="menu"
            aria-label="Columns"
            style={{ left: pos.left, top: pos.top }}
          >
            {specs.map((s) => {
              const collapsed = layout.isCollapsed(s.id)
              return (
                <label key={s.id} className={s.collapsible ? 'columns-menu-item' : 'columns-menu-item locked'}>
                  <input
                    type="checkbox"
                    checked={!collapsed}
                    disabled={!s.collapsible}
                    data-col-toggle={s.id}
                    onChange={(e) => layout.setCollapsed(s.id, !e.target.checked)}
                  />
                  <span>{s.label}</span>
                </label>
              )
            })}
            <div className="columns-menu-sep" />
            <button
              type="button"
              className="columns-menu-reset"
              data-testid="columns-reset-btn"
              onClick={() => {
                layout.reset()
                setOpen(false)
              }}
            >
              Reset columns
            </button>
          </div>,
          document.body,
        )}
    </>
  )
}

/** Inline assignee cell with a portal-mounted member dropdown. */
export function AssigneeCell({
  cardId,
  cardTitle,
  memberIds,
  inactiveMemberIds,
  members,
  people,
  canEdit,
  onChange,
  className,
}: {
  cardId: string
  cardTitle: string
  memberIds: string[]
  inactiveMemberIds?: string[]
  members: Member[]
  people: Map<string, Member>
  canEdit: boolean
  onChange: (cardId: string, nextIds: string[], prevIds: string[]) => Promise<void> | void
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const popRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState({ left: 0, top: 0 })
  const assigned = memberIds.map((id) => people.get(id)).filter((m): m is Member => !!m)

  const place = useCallback(() => {
    const el = btnRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const width = 240
    const estHeight = Math.min(360, 60 + members.length * 34)
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, r.left))
    const below = r.bottom + 4
    const top = below + estHeight > window.innerHeight - 8 ? Math.max(8, r.top - estHeight - 4) : below
    setPos({ left, top })
  }, [members.length])

  useLayoutEffect(() => {
    if (open) place()
  }, [open, place])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (popRef.current?.contains(t) || btnRef.current?.contains(t)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    const onScroll = () => place()
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onScroll)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onScroll)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open, place])

  const toggle = (id: string) => {
    const prev = [...memberIds]
    const next = prev.includes(id) ? prev.filter((m) => m !== id) : [...prev, id]
    void onChange(cardId, next, prev)
  }

  const label =
    assigned.length === 0
      ? ''
      : assigned.length === 1
        ? assigned[0].displayName
        : assigned.map((m) => m.displayName).join(', ')

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`assignee-cell-btn${assigned.length === 0 ? ' empty' : ''}${className ? ` ${className}` : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Assignees for ${cardTitle}: ${label || 'Unassigned'}`}
        title={label || 'Unassigned'}
        data-assignee-cell={cardId}
        disabled={!canEdit}
        onClick={(e) => {
          e.stopPropagation()
          if (canEdit) setOpen((v) => !v)
        }}
      >
        {assigned.length === 0 ? (
          <span className="assignee-placeholder">{canEdit ? 'Unassigned' : '—'}</span>
        ) : (
          <>
            <span className="assignee-avatars">
              {assigned.slice(0, 3).map((m) => (
                <Avatar key={m.id} person={m} size={20} />
              ))}
              {assigned.length > 3 && <span className="pm-more-who">+{assigned.length - 3}</span>}
            </span>
            <span className="assignee-names">{label}{inactiveMemberIds?.some((id) => memberIds.includes(id)) ? ' (no access)' : ''}</span>
          </>
        )}
      </button>
      {open &&
        createPortal(
          <div
            ref={popRef}
            className="assignee-pop"
            role="listbox"
            aria-multiselectable="true"
            aria-label={`Assign members to ${cardTitle}`}
            data-assignee-pop={cardId}
            style={{ left: pos.left, top: pos.top }}
          >
            <div className="assignee-pop-title">Assign to</div>
            <button
              type="button"
              role="option"
              aria-selected={memberIds.length === 0}
              className="assignee-pop-item"
              data-assignee-option="none"
              onClick={() => {
                if (memberIds.length > 0) void onChange(cardId, [], [...memberIds])
              }}
            >
              <span className="assignee-pop-none" aria-hidden="true">
                ∅
              </span>
              <span className="assignee-pop-name">Unassigned</span>
              {memberIds.length === 0 && <span className="assignee-pop-check">✓</span>}
            </button>
            {members.map((m) => {
              const on = memberIds.includes(m.id)
              return (
                <button
                  key={m.id}
                  type="button"
                  role="option"
                  aria-selected={on}
                  className={on ? 'assignee-pop-item on' : 'assignee-pop-item'}
                  data-assignee-option={m.id}
                  onClick={() => toggle(m.id)}
                >
                  <Avatar person={m} size={22} />
                  <span className="assignee-pop-name">{m.displayName}</span>
                  {on && <span className="assignee-pop-check">✓</span>}
                </button>
              )
            })}
            {members.length === 0 && <div className="assignee-pop-empty">No members on this board.</div>}
          </div>,
          document.body,
        )}
    </>
  )
}

/** Apply an assignee diff through the existing card-member API. */
export async function applyAssigneeDiff(
  apiFn: (path: string, init?: RequestInit) => Promise<unknown>,
  cardId: string,
  from: readonly string[],
  to: readonly string[],
): Promise<void> {
  for (const id of to) {
    if (!from.includes(id)) {
      await apiFn(`api/cards/${cardId}/members`, { method: 'POST', body: JSON.stringify({ memberId: id }) })
    }
  }
  for (const id of from) {
    if (!to.includes(id)) {
      await apiFn(`api/cards/${cardId}/members/${id}`, { method: 'DELETE' })
    }
  }
}
