import { useLayoutEffect, useState } from 'react'
import { axisTickBounds, thinAxisTicks } from './controlTowerLayout'

export function ControlTowerAxisTicks({
  track,
  width,
  ticks,
  nowPct,
}: {
  track: HTMLDivElement | null
  width: number
  ticks: Array<{ pct: number; label: string; title?: string }>
  nowPct: number
}) {
  const [visible, setVisible] = useState<number[]>([])

  useLayoutEffect(() => {
    if (!track || width <= 0) return
    const measure = () => {
      const probe = document.createElement('span')
      probe.className = 'ct-gantt-tick ct-mono'
      probe.style.visibility = 'hidden'
      probe.setAttribute('aria-hidden', 'true')
      track.appendChild(probe)
      try {
        const bounds = ticks.map((tick, i) => {
          probe.className =
            'ct-gantt-tick ct-mono' +
            (i === 0 ? ' is-first' : i === ticks.length - 1 ? ' is-last' : '')
          probe.textContent = tick.label
          return axisTickBounds(i, ticks.length, tick.pct, width, probe.getBoundingClientRect().width)
        })
        const now = track.querySelector('.ct-now-badge')
        const nowWidth = now ? now.getBoundingClientRect().width : 0
        const nowX = (width * nowPct) / 100
        const obstacles = nowWidth > 0
          ? [{ left: nowX - nowWidth / 2, right: nowX + nowWidth / 2 }]
          : []
        const next = thinAxisTicks(bounds, width, obstacles)
        setVisible((previous) =>
          previous.length === next.length && previous.every((value, i) => value === next[i])
            ? previous
            : next,
        )
      } finally {
        probe.remove()
      }
    }
    measure()
    document.fonts?.addEventListener('loadingdone', measure)
    return () => document.fonts?.removeEventListener('loadingdone', measure)
  }, [track, width, ticks, nowPct])

  return (
    <>
      {ticks.map((t, i) =>
        visible.includes(i) ? (
          <span
            key={i}
            className={
              'ct-gantt-tick ct-mono' +
              (i === 0 ? ' is-first' : i === ticks.length - 1 ? ' is-last' : '')
            }
            style={{ left: String(t.pct) + '%' }}
            title={t.title}
          >
            {t.label}
          </span>
        ) : null,
      )}
      <span className="ct-now-badge ct-mono" style={{ left: String(nowPct) + '%' }}>
        NOW
      </span>
    </>
  )
}
