export const CONTROL_TOWER_FADE_HEIGHT = 24

export type AxisInterval = { left: number; right: number }
export type ListRowBounds = { top: number; bottom: number }

/** Fit as many complete rows as possible within the existing height limit. */
export function wholeRowsMaxHeight(
  rows: readonly ListRowBounds[],
  limit: number,
  bottomPadding: number,
): number | undefined {
  if (rows.length === 0) return undefined
  const last = rows[rows.length - 1]
  if (last.bottom <= limit + 0.5) {
    // The whole list fits. Allow the remaining bottom padding rather than scrolling for it.
    return last.bottom + bottomPadding
  }

  let selected = -1
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].bottom <= limit + 0.5) selected = i
    else break
  }
  // Always keep the first row fully readable, even if it is unusually tall.
  if (selected === -1) return rows[0].bottom

  const end = rows[selected].bottom
  const gap = Math.max(0, rows[selected + 1].top - end)
  return end + Math.min(gap / 2, bottomPadding, Math.max(0, limit - end))
}

export function formatShortDayTick(ms: number): string {
  const date = new Date(ms)
  return date.toLocaleDateString('en-US', { weekday: 'short' }) + ' ' + String(date.getDate())
}

export function axisTickBounds(
  index: number,
  count: number,
  pct: number,
  width: number,
  labelWidth: number,
): AxisInterval {
  const x = (width * pct) / 100
  if (index === 0) return { left: x, right: x + labelWidth }
  if (index === count - 1) return { left: x - labelWidth, right: x }
  return { left: x - labelWidth / 2, right: x + labelWidth / 2 }
}

/** Choose evenly spaced ticks whose labels fit without touching each other or NOW. */
export function thinAxisTicks(
  ticks: readonly AxisInterval[],
  width: number,
  obstacles: readonly AxisInterval[] = [],
  gap = 8,
): number[] {
  if (width <= 0 || ticks.length === 0) return []
  const separated = (a: AxisInterval, b: AxisInterval) =>
    a.right + gap <= b.left + 0.01 || b.right + gap <= a.left + 0.01
  const usable = (i: number) =>
    ticks[i].left >= -0.5 &&
    ticks[i].right <= width + 0.5 &&
    obstacles.every((obstacle) => separated(ticks[i], obstacle))

  const compatible = (indices: number[]) => {
    for (let i = 1; i < indices.length; i++) {
      if (!separated(ticks[indices[i - 1]], ticks[indices[i]])) return false
    }
    return true
  }

  let regularResult: number[] = []
  for (let step = 1; step <= ticks.length && regularResult.length === 0; step++) {
    const regular: number[] = []
    for (let i = 0; i < ticks.length; i += step) regular.push(i)

    const last = ticks.length - 1
    const withEnd = [...regular]
    if (withEnd[withEnd.length - 1] !== last) withEnd.push(last)
    const candidates = [withEnd.filter(usable), regular.filter(usable)]

    // Preserve the ending date by dropping the preceding sampled tick if needed.
    if (withEnd.length !== regular.length && regular.length > 1) {
      candidates.push([...regular.slice(0, -1), last].filter(usable))
    }
    const valid = candidates.filter((candidate) => candidate.length > 0 && compatible(candidate))
    if (valid.length > 0) {
      regularResult = valid.reduce((best, candidate) =>
        candidate.length > best.length ? candidate : best,
      )
    }
  }

  // Find the largest non-colliding set, retaining regular spacing when it is equally dense.
  const ids = ticks.map((_, i) => i).filter(usable)
  const best: number[][] = []
  let maximum: number[] = []
  for (let a = 0; a < ids.length; a++) {
    const i = ids[a]
    let previous: number[] = []
    for (let b = 0; b < a; b++) {
      if (best[b].length > previous.length && separated(ticks[ids[b]], ticks[i])) {
        previous = best[b]
      }
    }
    best[a] = [...previous, i]
    if (best[a].length > maximum.length) maximum = best[a]
  }
  if (regularResult.length >= maximum.length && regularResult.length > 0) return regularResult

  // Keep as many regularly spaced labels as possible while filling available gaps.
  const filled = [...regularResult]
  for (let i = 0; i < ticks.length; i++) {
    if (filled.includes(i) || !usable(i)) continue
    if (filled.every((j) => separated(ticks[i], ticks[j]))) {
      filled.push(i)
      filled.sort((x, y) => x - y)
    }
  }
  return filled.length >= maximum.length ? filled : maximum

  // Some endpoints may extend outside a very narrow track; retain any usable label.
  for (let i = 0; i < ticks.length; i++) {
    if (usable(i)) return [i]
  }
  return []
}
