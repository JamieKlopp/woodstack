import { useEffect, useState } from 'react'
import type { Member, SearchResponse } from '../shared/types'
import { api } from './api'
import { boardPath, go, useRoute } from './route'
import { EMPTY_MEMBERS, useStore } from './store'
import { JoyfulBoardWalker, JoyfulEmptyScene } from './joyfulLine'
import { messageOf } from './ui'

export function SearchPage() {
  useRoute()
  const members = useStore((s) => s.session?.members) ?? EMPTY_MEMBERS
  const boards = useStore((s) => s.boards)
  const loadBoards = useStore((s) => s.loadBoards)
  const params = new URLSearchParams(location.search)
  const [q, setQ] = useState(params.get('q') ?? '')
  const [member, setMember] = useState(params.get('member') ?? '')
  const [due, setDue] = useState(params.get('due') ?? '')
  const [list, setList] = useState(params.get('list') ?? '')
  const [board, setBoard] = useState(params.get('board') ?? '')
  const [files, setFiles] = useState(params.get('hasAttachment') === '1')
  const [archived, setArchived] = useState(params.get('archived') ?? 'exclude')
  const [data, setData] = useState<SearchResponse | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    void loadBoards().catch(() => {})
  }, [loadBoards])

  useEffect(() => {
    const query = new URLSearchParams()
    if (q.trim()) query.set('q', q.trim())
    if (member) query.set('member', member)
    if (due) query.set('due', due)
    if (list.trim()) query.set('list', list.trim())
    if (board) query.set('board', board)
    if (files) query.set('hasAttachment', '1')
    if (archived && archived !== 'exclude') query.set('archived', archived)
    const path = `api/search?${query.toString()}`
    const handle = window.setTimeout(() => {
      void api<SearchResponse>(path)
        .then((result) => {
          setData(result)
          setError('')
          const next = `${location.pathname}?${query.toString()}`.replace(/\?$/, '')
          if (next !== location.pathname + location.search) history.replaceState({}, '', next)
        })
        .catch((err) => setError(messageOf(err)))
    }, 180)
    return () => window.clearTimeout(handle)
  }, [q, member, due, list, board, files, archived])

  return (
    <div className="search-page">
      <h1 className="board-title">Search</h1>
      <p className="muted">Look across boards you can see. An empty search shows recent open cards.</p>
      <div className="filters">
        <input aria-label="Search text" placeholder="Words, “a phrase”, or #12" value={q} onChange={(event) => setQ(event.target.value)} autoFocus />
        <PersonSelect members={members} value={member} onChange={setMember} />
        <select aria-label="Due" value={due} onChange={(event) => setDue(event.target.value)}>
          <option value="">Any due date</option>
          <option value="overdue">Overdue</option>
          <option value="soon">Due soon</option>
          <option value="later">Due later</option>
          <option value="complete">Complete</option>
          <option value="none">No due date</option>
        </select>
        <input aria-label="List name" placeholder="List name" value={list} onChange={(event) => setList(event.target.value)} />
        <select aria-label="Board" value={board} onChange={(event) => setBoard(event.target.value)}>
          <option value="">All boards</option>
          {boards.filter((item) => !item.archivedAt).map((item) => (
            <option key={item.id} value={item.id}>{item.title}</option>
          ))}
        </select>
        <label className="check">
          <input type="checkbox" checked={files} onChange={(event) => setFiles(event.target.checked)} />
          Has a file
        </label>
        <select aria-label="Archive" value={archived} onChange={(event) => setArchived(event.target.value)}>
          <option value="exclude">Hide archived</option>
          <option value="include">Include archived</option>
          <option value="only">Archived only</option>
        </select>
      </div>
      {error && <p className="banner bad">{error}</p>}
      {data && (
        <>
          <JoyfulBoardWalker className="jl-walker-section" scale={0.22} height={36} />
          <p className="muted">
            {data.total} {data.total === 1 ? 'card' : 'cards'}
            {data.truncated ? ' · showing the first matches' : ''}
          </p>
        </>
      )}
      {data?.results.map((result) => (
        <a
          key={result.card.id}
          className="result"
          href={boardPath(result.card.boardId, `/c/${result.card.id}`)}
          onClick={(event) => {
            event.preventDefault()
            go(boardPath(result.card.boardId, `/c/${result.card.id}`))
          }}
        >
          <strong>{result.card.title}</strong>
          <span className="muted">
            {result.boardTitle} · {result.listTitle}
            {result.card.archivedAt || result.listArchived || result.boardArchived ? ' · archived' : ''}
            {result.snippet ? ` · ${result.snippet.text}` : ''}
          </span>
        </a>
      ))}
      {data && data.results.length === 0 && (
        <div className="empty jl-empty-box">
          <JoyfulEmptyScene variant="search" />
          <p style={{ margin: 0 }}>No cards match.</p>
        </div>
      )}
    </div>
  )
}

function PersonSelect({ members, value, onChange }: { members: Member[]; value: string; onChange: (id: string) => void }) {
  return (
    <select aria-label="Person" value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">Anyone</option>
      {members.filter((member) => !member.deactivated).map((member) => (
        <option key={member.id} value={member.id}>{member.displayName}</option>
      ))}
    </select>
  )
}
