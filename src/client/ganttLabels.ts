export const GANTT_TRAILING_THRESHOLD = 160
export const GANTT_ULTRA_NARROW_THRESHOLD = 36
export const GANTT_MIN_BAR_WIDTH = 12
export const GANTT_LABEL_GAP = 8

export type GanttLabelLayout = {
  placement: 'inside' | 'trailing' | 'leading'
  compact: 'standard' | 'narrow' | 'ultra'
  barWidth: number
  labelLeft: number
  maxWidth: number
}

/** Pixel-based label placement. Wide bars keep their existing internal label. */
export function ganttLabelLayout(trackWidth: number, left: number, width: number): GanttLabelLayout {
  if (width >= GANTT_TRAILING_THRESHOLD) {
    return { placement: 'inside', compact: 'standard', barWidth: width, labelLeft: left, maxWidth: width }
  }
  const barWidth = Math.max(GANTT_MIN_BAR_WIDTH, width)
  const labelLeft = left + barWidth + GANTT_LABEL_GAP
  const trailingSpace = Math.max(0, trackWidth - labelLeft)
  const leadingSpace = Math.max(0, left - GANTT_LABEL_GAP)
  const compact = width < GANTT_ULTRA_NARROW_THRESHOLD ? 'ultra' : 'narrow'
  // Flip to the left only when a bar ends so close to the track edge that no useful label fits.
  if (trailingSpace < 64 && leadingSpace > trailingSpace) {
    return {
      placement: 'leading',
      compact,
      barWidth,
      labelLeft: left - GANTT_LABEL_GAP,
      maxWidth: leadingSpace,
    }
  }
  return {
    placement: 'trailing',
    compact,
    barWidth,
    labelLeft,
    maxWidth: trailingSpace,
  }
}
