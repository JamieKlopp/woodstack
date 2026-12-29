import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  axisTickBounds,
  formatShortDayTick,
  thinAxisTicks,
  CONTROL_TOWER_FADE_HEIGHT,
  wholeRowsMaxHeight,
} from '../src/client/controlTowerLayout'

describe('Control Tower axis label thinning', () => {
  const dayTicks = (width: number, labelWidth = 38) =>
    Array.from({ length: 8 }, (_, i) => axisTickBounds(i, 8, (i / 7) * 100, width, labelWidth))

  it('uses short day labels', () => {
    expect(formatShortDayTick(new Date(2026, 11, 28, 12).getTime())).toBe('Mon 28')
    expect(formatShortDayTick(new Date(2027, 0, 1, 12).getTime())).toBe('Fri 1')
  })

  it('keeps every label when the axis is wide enough', () => {
    expect(thinAxisTicks(dayTicks(1200), 1200)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })

  it('thins labels as the available width decreases', () => {
    const wide = thinAxisTicks(dayTicks(900), 900)
    const medium = thinAxisTicks(dayTicks(300), 300)
    const narrow = thinAxisTicks(dayTicks(180), 180)
    expect(medium.length).toBeLessThan(wide.length)
    expect(narrow.length).toBeLessThan(medium.length)
    expect(medium[0]).toBe(0)
    expect(thinAxisTicks(dayTicks(0), 0)).toEqual([])
    expect(thinAxisTicks(dayTicks(20), 20)).toEqual([])
  })

  it('never overlaps labels or the NOW badge across axis widths', () => {
    for (let width = 1; width <= 1600; width += 7) {
      const ticks = dayTicks(width, width % 2 === 0 ? 36 : 70)
      const now = { left: width * 0.38 - 14, right: width * 0.38 + 14 }
      const selected = thinAxisTicks(ticks, width, [now])
      for (let j = 0; j < selected.length; j++) {
        const tick = ticks[selected[j]]
        expect(tick.left).toBeGreaterThanOrEqual(-0.5)
        expect(tick.right).toBeLessThanOrEqual(width + 0.5)
        expect(tick.right + 8 <= now.left + 0.01 || now.right + 8 <= tick.left + 0.01).toBe(true)
        if (j > 0) {
          expect(tick.left - ticks[selected[j - 1]].right).toBeGreaterThanOrEqual(7.99)
        }
      }
    }
  })
})

describe('Control Tower whole-row lists', () => {
  const rows = (heights: number[]) => {
    let top = 6
    return heights.map((height) => {
      const row = { top, bottom: top + height }
      top = row.bottom + 6
      return row
    })
  }

  it('ends between rows for uniform and variable row heights', () => {
    for (const list of [rows([50, 50, 50, 50, 50, 50]), rows([28, 45, 62, 45, 28, 28])]) {
      const height = wholeRowsMaxHeight(list, 190, 10)!
      expect(height).toBeLessThanOrEqual(190)
      expect(list.some((row) => row.top < height && row.bottom > height)).toBe(false)
    }
  })

  it('shows all content when it fits and keeps an oversized first row intact', () => {
    const small = rows([50, 50])
    expect(wholeRowsMaxHeight(small, 190, 10)).toBe(small[1].bottom + 10)
    const large = rows([420, 200])
    expect(wholeRowsMaxHeight(large, 360, 10)).toBe(large[0].bottom)
    expect(wholeRowsMaxHeight([], 190, 10)).toBeUndefined()
  })
})

describe('Control Tower list fade spacing', () => {
  it('keeps the fade within the bottom padding of every fading scroll container', () => {
    const css = readFileSync(new URL('../src/client/styles.css', import.meta.url), 'utf8')
    const listRule = css.match(
      /\.ct-root \.ct-list-frame > :is\(([^)]+)\)\s*\{([^}]*)\}/,
    )
    const fadeRule = css.match(/\.ct-root \.ct-list-fade\s*\{([^}]*)\}/)
    expect(listRule).not.toBeNull()
    expect(fadeRule).not.toBeNull()
    for (const name of ['.ct-gate-list', '.ct-exc-list', '.ct-tape-list', '.ct-gantt-rows']) {
      expect(listRule![1]).toContain(name)
    }
    const padding = Number(listRule![2].match(/(?:^|[;\s])padding-bottom:\s*([0-9.]+)px/)?.[1])
    const fade = Number(fadeRule![1].match(/(?:^|[;\s])height:\s*([0-9.]+)px/)?.[1])
    expect(padding).toBe(24)
    expect(fade).toBe(CONTROL_TOWER_FADE_HEIGHT)
    expect(fade).toBeLessThanOrEqual(padding)
  })
})
