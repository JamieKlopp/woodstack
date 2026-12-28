/**
 * Spreadsheet-style column layout (widths + collapsed state) for the Timeline grid
 * and the Gantt left table. Pure helpers live here so they can be unit tested.
 */

export interface ColumnSpec {
  id: string
  label: string
  defaultWidth: number
  minWidth: number
  maxWidth: number
  /** Task Name / Card column stays visible. */
  collapsible: boolean
}

export interface ColumnLayout {
  widths: Record<string, number>
  collapsed: string[]
}

export type ColumnView = 'timeline' | 'gantt'

export const COLLAPSED_COLUMN_WIDTH = 22

export const TIMELINE_COLUMNS: ColumnSpec[] = [
  { id: 'num', label: '#', defaultWidth: 34, minWidth: 28, maxWidth: 80, collapsible: false },
  { id: 'name', label: 'Task Name', defaultWidth: 216, minWidth: 120, maxWidth: 560, collapsible: false },
  { id: 'list', label: 'List', defaultWidth: 98, minWidth: 60, maxWidth: 320, collapsible: true },
  { id: 'who', label: 'Assignee', defaultWidth: 96, minWidth: 56, maxWidth: 320, collapsible: true },
  { id: 'start', label: 'Start', defaultWidth: 128, minWidth: 88, maxWidth: 320, collapsible: true },
  { id: 'end', label: 'End', defaultWidth: 128, minWidth: 88, maxWidth: 320, collapsible: true },
  { id: 'dur', label: 'Dur', defaultWidth: 52, minWidth: 40, maxWidth: 320, collapsible: true },
  { id: 'pct', label: '%', defaultWidth: 62, minWidth: 44, maxWidth: 320, collapsible: true },
  { id: 'pred', label: 'Predecessors', defaultWidth: 104, minWidth: 60, maxWidth: 320, collapsible: true },
]

export const GANTT_COLUMNS: ColumnSpec[] = [
  { id: 'title', label: 'Card / Task', defaultWidth: 200, minWidth: 120, maxWidth: 560, collapsible: false },
  { id: 'owner', label: 'Assignee', defaultWidth: 96, minWidth: 52, maxWidth: 320, collapsible: true },
  { id: 'start', label: 'Start', defaultWidth: 108, minWidth: 72, maxWidth: 320, collapsible: true },
  { id: 'due', label: 'Due', defaultWidth: 108, minWidth: 72, maxWidth: 320, collapsible: true },
  { id: 'dur', label: 'Dur', defaultWidth: 46, minWidth: 40, maxWidth: 320, collapsible: true },
]

export function specById(specs: readonly ColumnSpec[], id: string): ColumnSpec | undefined {
  return specs.find((s) => s.id === id)
}

export function clampColumnWidth(width: number, spec: Pick<ColumnSpec, 'minWidth' | 'maxWidth' | 'defaultWidth'>): number {
  if (!Number.isFinite(width)) return spec.defaultWidth
  return Math.round(Math.max(spec.minWidth, Math.min(spec.maxWidth, width)))
}

export function defaultLayout(specs: readonly ColumnSpec[]): ColumnLayout {
  const widths: Record<string, number> = {}
  for (const s of specs) widths[s.id] = s.defaultWidth
  return { widths, collapsed: [] }
}

/** Normalise arbitrary stored data against the column specs. */
export function sanitizeLayout(raw: unknown, specs: readonly ColumnSpec[]): ColumnLayout {
  const layout = defaultLayout(specs)
  if (!raw || typeof raw !== 'object') return layout
  const obj = raw as { widths?: unknown; collapsed?: unknown }
  if (obj.widths && typeof obj.widths === 'object') {
    for (const s of specs) {
      const v = (obj.widths as Record<string, unknown>)[s.id]
      if (typeof v === 'number' && Number.isFinite(v)) layout.widths[s.id] = clampColumnWidth(v, s)
    }
  }
  if (Array.isArray(obj.collapsed)) {
    const allowed = new Set(specs.filter((s) => s.collapsible).map((s) => s.id))
    layout.collapsed = [...new Set(obj.collapsed.filter((c): c is string => typeof c === 'string' && allowed.has(c)))]
  }
  return layout
}

export function columnStorageKeys(view: ColumnView, memberId: string | null | undefined, boardId: string): string[] {
  const who = memberId || 'anon'
  return [`rw.${view}.colWidths.${who}.${boardId}`, `rw.${view}.colWidths.${who}`]
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function safeStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage) return storage
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

/** Load per user+board layout, falling back to the per-user layout, then defaults. */
export function loadColumnLayout(
  view: ColumnView,
  memberId: string | null | undefined,
  boardId: string,
  specs: readonly ColumnSpec[],
  storage?: StorageLike | null,
): ColumnLayout {
  const store = safeStorage(storage)
  if (!store) return defaultLayout(specs)
  for (const key of columnStorageKeys(view, memberId, boardId)) {
    try {
      const raw = store.getItem(key)
      if (raw) return sanitizeLayout(JSON.parse(raw), specs)
    } catch {
      /* ignore corrupt entries */
    }
  }
  return defaultLayout(specs)
}

export function saveColumnLayout(
  view: ColumnView,
  memberId: string | null | undefined,
  boardId: string,
  layout: ColumnLayout,
  storage?: StorageLike | null,
): void {
  const store = safeStorage(storage)
  if (!store) return
  try {
    store.setItem(columnStorageKeys(view, memberId, boardId)[0], JSON.stringify(layout))
  } catch {
    /* storage full / disabled */
  }
}

export function resetColumnLayout(
  view: ColumnView,
  memberId: string | null | undefined,
  boardId: string,
  storage?: StorageLike | null,
): void {
  const store = safeStorage(storage)
  if (!store) return
  try {
    for (const key of columnStorageKeys(view, memberId, boardId)) store.removeItem(key)
  } catch {
    /* ignore */
  }
}

export function effectiveColumnWidth(layout: ColumnLayout, spec: ColumnSpec): number {
  if (layout.collapsed.includes(spec.id)) return COLLAPSED_COLUMN_WIDTH
  return clampColumnWidth(layout.widths[spec.id] ?? spec.defaultWidth, spec)
}

export function gridTemplate(layout: ColumnLayout, specs: readonly ColumnSpec[]): string {
  return specs.map((s) => `${effectiveColumnWidth(layout, s)}px`).join(' ')
}

export function totalColumnsWidth(layout: ColumnLayout, specs: readonly ColumnSpec[]): number {
  return specs.reduce((sum, s) => sum + effectiveColumnWidth(layout, s), 0)
}

export function setColumnWidth(layout: ColumnLayout, spec: ColumnSpec, width: number): ColumnLayout {
  return { ...layout, widths: { ...layout.widths, [spec.id]: clampColumnWidth(width, spec) } }
}

export function setColumnCollapsed(layout: ColumnLayout, spec: ColumnSpec, collapsed: boolean): ColumnLayout {
  if (!spec.collapsible) return layout
  const has = layout.collapsed.includes(spec.id)
  if (collapsed === has) return layout
  return {
    ...layout,
    collapsed: collapsed ? [...layout.collapsed, spec.id] : layout.collapsed.filter((c) => c !== spec.id),
  }
}

/**
 * Auto-fit: widest measured content width (plus cell padding) clamped to min/max.
 * `measured` holds scrollWidth-style content widths of the visible cells.
 */
export function autoFitWidth(measured: readonly number[], spec: ColumnSpec, padding = 14): number {
  let widest = 0
  for (const m of measured) {
    if (Number.isFinite(m) && m > widest) widest = m
  }
  if (widest <= 0) return clampColumnWidth(spec.defaultWidth, spec)
  return clampColumnWidth(Math.ceil(widest + padding), spec)
}

/** Measure the natural content width of each element (temporarily letting it size to content). */
export function measureNaturalWidths(elements: Iterable<HTMLElement>): number[] {
  const out: number[] = []
  for (const el of elements) {
    const prevWidth = el.style.width
    const prevFlex = el.style.flex
    const prevOverflow = el.style.overflow
    el.style.width = 'max-content'
    el.style.flex = '0 0 auto'
    el.style.overflow = 'visible'
    // Include inner overflowing children (inputs report their own scrollWidth).
    let w = el.scrollWidth
    for (const child of Array.from(el.children) as HTMLElement[]) {
      const cw = child.scrollWidth + (child.offsetLeft - el.offsetLeft)
      if (cw > w) w = cw
      for (const grand of Array.from(child.children) as HTMLElement[]) {
        const gw = grand.scrollWidth + (grand.offsetLeft - el.offsetLeft)
        if (gw > w) w = gw
      }
    }
    el.style.width = prevWidth
    el.style.flex = prevFlex
    el.style.overflow = prevOverflow
    out.push(w)
  }
  return out
}
