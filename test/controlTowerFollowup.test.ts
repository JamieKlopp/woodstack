import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { GANTT_TRAILING_THRESHOLD, ganttLabelLayout } from '../src/client/ganttLabels'
import { formatAuditSummary, formatOverdue } from '../src/client/controlTowerFormat'

describe('Control Tower Gantt label placement', () => {
  it('keeps labels inside bars that are 160px or wider', () => {
    expect(GANTT_TRAILING_THRESHOLD).toBe(160)
    expect(ganttLabelLayout(800, 100, 160).placement).toBe('inside')
    expect(ganttLabelLayout(800, 100, 420).placement).toBe('inside')
  })

  it('places labels 8px after narrower bars and limits them to the remaining track', () => {
    const layout = ganttLabelLayout(800, 100, 159.5)
    expect(layout).toMatchObject({ placement: 'trailing', compact: 'narrow', barWidth: 159.5, labelLeft: 267.5 })
    expect(layout.maxWidth).toBe(532.5)
    expect(ganttLabelLayout(800, 100, 36).compact).toBe('narrow')
  })

  it('keeps ultra-narrow bars at least 12px wide and still starts the label after the bar', () => {
    expect(ganttLabelLayout(800, 20, 4)).toMatchObject({
      placement: 'trailing',
      compact: 'ultra',
      barWidth: 12,
      labelLeft: 40,
      maxWidth: 760,
    })
  })

  it('changes placement when the same percentage bar crosses the threshold after a resize', () => {
    expect(ganttLabelLayout(1000, 0, 1000 * 0.2).placement).toBe('inside')
    expect(ganttLabelLayout(600, 0, 600 * 0.2).placement).toBe('trailing')
  })

  it('uses the leading side only when too little room remains after a bar at the right edge', () => {
    expect(ganttLabelLayout(800, 600, 100)).toMatchObject({ placement: 'trailing', maxWidth: 92 })
    expect(ganttLabelLayout(800, 740, 60)).toMatchObject({ placement: 'leading', labelLeft: 732, maxWidth: 732 })
  })
})

describe('Control Tower overdue and audit copy', () => {
  const now = Date.parse('2026-12-28T20:00:00Z')
  const ago = (ms: number) => new Date(now - ms).toISOString()

  it('formats overdue durations without awkward relative phrases', () => {
    expect(formatOverdue(ago(0), { now })).toBe('Overdue · just now')
    expect(formatOverdue(ago(59_000), { now })).toBe('Overdue · just now')
    expect(formatOverdue(ago(60_000), { now })).toBe('Overdue · 1m')
    expect(formatOverdue(ago(3 * 60_000), { now })).toBe('Overdue · 3m')
    expect(formatOverdue(ago(2 * 3_600_000), { now })).toBe('Overdue · 2h')
    expect(formatOverdue(ago(2 * 86_400_000), { now })).toBe('Overdue · 2d')
    expect(formatOverdue(null, { now })).toBe('Overdue')
  })

  it('removes only a repeated leading actor from audit summaries', () => {
    expect(formatAuditSummary('Avery Chen: card start ("Plan offsite")', 'Avery Chen')).toBe('Changed start date ("Plan offsite")')
    expect(formatAuditSummary('Avery Chen: card due ("Plan offsite")', 'Avery Chen')).toBe('Changed due date ("Plan offsite")')
    expect(formatAuditSummary('Build Runner created "Check controls"', 'Build Runner')).toBe('Created "Check controls"')
    expect(formatAuditSummary('Schedule Bot proposed: Update pricing', 'Schedule Bot')).toBe('Proposed: Update pricing')
    expect(formatAuditSummary('Avery Chen: Avery Chen updated "Card"', 'Avery Chen')).toBe('Updated "Card"')
    expect(formatAuditSummary('Avery Chenjo created "Card"', 'Avery Chen')).toBe('Avery Chenjo created "Card"')
    expect(formatAuditSummary('Assigned to Avery Chen', 'Avery Chen')).toBe('Assigned to Avery Chen')
    expect(formatAuditSummary('Avery Chen board review', 'Avery Chen')).toBe('Avery Chen board review')
  })

  it('routes Control Tower bar fills and borders through the shared accent', () => {
    const ct = readFileSync(new URL('../src/client/controlTower.tsx', import.meta.url), 'utf8')
    const css = readFileSync(new URL('../src/client/styles.css', import.meta.url), 'utf8')
    expect(ct).not.toContain('--ct-bar-accent')
    expect(css).toMatch(/\.ct-bar-working\s*\{[^}]*color-mix\(in srgb, var\(--ws-accent\)/)
  })
})
