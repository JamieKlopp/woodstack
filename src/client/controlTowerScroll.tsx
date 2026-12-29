import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { CONTROL_TOWER_FADE_HEIGHT, wholeRowsMaxHeight } from './controlTowerLayout'

export function ControlTowerList({
  kind,
  className,
  limit,
  role,
  children,
}: {
  kind: 'div' | 'ul'
  className: string
  limit: number
  role?: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement & HTMLUListElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    const frame = frameRef.current
    if (!el || !frame) return

    const updateFade = () => {
      const remaining = el.scrollHeight - el.clientHeight - el.scrollTop
      frame.dataset.fade = el.scrollHeight > el.clientHeight + 1 && remaining > 1 ? 'true' : 'false'
      const scrollbar = Math.max(0, el.offsetWidth - el.clientWidth)
      frame.style.setProperty('--ct-list-scrollbar', String(scrollbar) + 'px')
    }

    const measure = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width === 0) return
      const rows = Array.from(el.children).map((child) => {
        const box = child.getBoundingClientRect()
        return {
          top: box.top - rect.top + el.scrollTop,
          bottom: box.bottom - rect.top + el.scrollTop,
        }
      })
      const padding = parseFloat(getComputedStyle(el).paddingBottom) || 0
      let height = wholeRowsMaxHeight(rows, limit, padding)
      // Reserve a separate area below the complete rows for the scroll fade.
      if (height !== undefined && rows.length > 0 && rows[rows.length - 1].bottom > limit + 0.5) {
        height += CONTROL_TOWER_FADE_HEIGHT
      }
      const value = height === undefined ? '' : String(height) + 'px'
      if (el.style.maxHeight !== value) el.style.maxHeight = value
      updateFade()
    }

    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    const observeRows = () => {
      if (!resize) return
      resize.disconnect()
      resize.observe(frame)
      for (const child of Array.from(el.children)) resize.observe(child)
    }
    const mutations = new MutationObserver(() => {
      observeRows()
      measure()
    })
    mutations.observe(el, { childList: true })
    observeRows()
    measure()
    el.addEventListener('scroll', updateFade, { passive: true })
    window.addEventListener('resize', measure)

    return () => {
      resize?.disconnect()
      mutations.disconnect()
      el.removeEventListener('scroll', updateFade)
      window.removeEventListener('resize', measure)
    }
  }, [limit])

  const List = kind
  return (
    <div className="ct-list-frame" ref={frameRef} data-fade="false">
      <List className={className} ref={ref} role={role}>
        {children}
      </List>
      <div className="ct-list-fade" aria-hidden="true" />
    </div>
  )
}
