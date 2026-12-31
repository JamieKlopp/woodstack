import { useCallback, useEffect, useState } from 'react'
import type { MyWorkItem, MyWorkResponse } from '../shared/types'
import { boardHex } from '../shared/palette'
import { api } from './api'
import { formatWhen } from './format'
import { boardPath, go } from './route'
import { useStore } from './store'
import { JoyfulBoardWalker, JoyfulEmptyScene } from './joyfulLine'
import { messageOf } from './ui'

export function MyWorkPage() {
  const showToast = useStore((s) => s.showToast)
  const [data, setData] = useState<MyWorkResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await api<MyWorkResponse>('api/my-work')
      setData(res)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const toggleComplete = async (item: MyWorkItem) => {
    setBusyId(item.cardId)
    try {
      await api(`api/cards/${encodeURIComponent(item.cardId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ dueComplete: !item.dueComplete }),
      })
      await load()
    } catch (err) {
      showToast({ text: messageOf(err) })
    } finally {
      setBusyId(null)
    }
  }

  const sections: Array<{ key: keyof Pick<MyWorkResponse, 'overdue' | 'dueSoon' | 'upcoming' | 'noDueDate'>; title: string; tone?: string }> = [
    { key: 'overdue', title: 'Overdue', tone: 'bad' },
    { key: 'dueSoon', title: 'Due Soon (Next 7 Days)', tone: 'warn' },
    { key: 'upcoming', title: 'Upcoming' },
    { key: 'noDueDate', title: 'No Due Date' },
  ]

  return (
    <div className="page my-work-page">
      <header className="page-head">
        <div>
          <h1>My Work</h1>
          <p className="muted">All open tasks assigned to you across accessible boards.</p>
        </div>
        <button type="button" className="ghost" onClick={() => void load()} disabled={loading}>
          Refresh
        </button>
      </header>

      {error && <p className="banner bad">{error}</p>}
      {loading && !data && <p className="muted">Loading your assigned tasks…</p>}

      {data && data.total === 0 && (
        <div className="empty-card jl-empty-box">
          <JoyfulEmptyScene variant="my-work" />
          <p style={{ margin: 0 }}>You have no open cards assigned to you right now.</p>
        </div>
      )}

      {data && data.total > 0 && (
        <div className="my-work-sections">
          <JoyfulBoardWalker className="jl-walker-section" scale={0.23} height={38} />
          {sections.map(({ key, title, tone }) => {
            const items = data[key]
            if (items.length === 0) return null
            return (
              <section key={key} className="my-work-section">
                <h2 className={tone ? `my-work-heading ${tone}` : 'my-work-heading'}>
                  {title} <span className="muted">({items.length})</span>
                </h2>
                <ul className="my-work-list">
                  {items.map((item) => (
                    <li key={item.cardId} className="my-work-row">
                      <label className="my-work-check" title="Toggle due complete">
                        <input
                          type="checkbox"
                          checked={item.dueComplete}
                          disabled={busyId === item.cardId}
                          onChange={() => void toggleComplete(item)}
                        />
                      </label>
                      <button
                        type="button"
                        className={item.dueComplete ? 'linkish my-work-title done' : 'linkish my-work-title'}
                        onClick={() => go(boardPath(item.boardId, `/c/${encodeURIComponent(item.cardId)}`))}
                      >
                        {item.title}
                      </button>
                      <button
                        type="button"
                        className="my-work-board-pill"
                        style={{ borderColor: boardHex(item.boardColor) }}
                        onClick={() => go(boardPath(item.boardId))}
                      >
                        <span className="dot" style={{ background: boardHex(item.boardColor) }} />
                        {item.boardTitle} · {item.listTitle}
                      </button>
                      {item.dueAt && (
                        <span className="my-work-due muted">
                          {formatWhen(item.dueAt, false)}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}
