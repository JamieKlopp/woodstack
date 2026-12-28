import { brandTitle, getBranding } from '../shared/branding'
const appName = () => getBranding().appName
import { boardThemeAttr, customThemeDark, customThemeKind, customThemeStyle, resolveBoardTheme, useRootAccent, useRootCustomTheme } from './customThemeView'
import { isCustomThemeKey } from '../shared/customTheme'
import { useCallback, useEffect, useState } from 'react'
import { themeFallbackCanvas } from '../shared/branding'
import { boardHex, boardTheme, labelHex } from '../shared/palette'
import type { BoardSnapshot, CardDetail, CardSummary, Member } from '../shared/types'
import { asset, href, setEmbedContext } from './api'
import { dueOf, formatWhen } from './format'
import { renderMarkdown } from './markdown'
import { Avatar, Dialog, memberById } from './ui'
import { WaypointLogotype } from './logotype'

interface Payload {
  snapshot: BoardSnapshot
  people: Member[]
}

async function embedGet<T>(boardId: string, token: string, path = ''): Promise<T> {
  const res = await fetch(href(`embed/api/boards/${encodeURIComponent(boardId)}${path}`), {
    headers: { 'x-embed-token': token },
    cache: 'no-store',
    credentials: 'omit',
  })
  const text = await res.text()
  let data: { message?: string } | null = null
  try {
    data = text ? (JSON.parse(text) as { message?: string }) : null
  } catch {
    data = null
  }
  if (!res.ok) throw new Error(data?.message || `The request failed (${res.status})`)
  return data as T
}

/**
 * The read-only board that Miro frames. It never uses cookies or the site login: the token in the page URL is sent
 * as X-Embed-Token, so it still works when the browser blocks third-party cookies inside Miro's iframe.
 */
export function EmbedApp({ boardId, token }: { boardId: string; token: string }) {
  setEmbedContext({ boardId, token })
  const [data, setData] = useState<Payload | null>(null)
  const [error, setError] = useState('')
  const [openId, setOpenId] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setData(await embedGet<Payload>(boardId, token))
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong')
    }
  }, [boardId, token])

  useEffect(() => {
    void load()
    const timer = window.setInterval(() => {
      if (!document.hidden) void load()
    }, 30000)
    return () => window.clearInterval(timer)
  }, [load])

  useEffect(() => {
    document.title = data ? `${brandTitle()} · ${data.snapshot.board.title}` : brandTitle()
  }, [data])

  // Called on every render, including before the embed data loads, so the hook order stays stable.
  useRootCustomTheme(
    data ? resolveBoardTheme(data.snapshot.board.theme, data.snapshot.customThemes, data.snapshot.board.thumbnailThemeTokens, data.snapshot.board.backgroundThemeTokens) : null,
  )
  useRootAccent(
    data ? data.snapshot.board.theme : 'default',
    data ? resolveBoardTheme(data.snapshot.board.theme, data.snapshot.customThemes, data.snapshot.board.thumbnailThemeTokens, data.snapshot.board.backgroundThemeTokens) : null,
  )

  if (!data) {
    return (
      <div className="embed-page">
        <EmbedBar title="" />
        <p className={error ? 'banner bad embed-note' : 'muted embed-note'}>{error || 'Opening the board…'}</p>
      </div>
    )
  }
  const { snapshot, people } = data
  const bg = snapshot.board.background
    const customTheme = resolveBoardTheme(snapshot.board.theme, snapshot.customThemes, snapshot.board.thumbnailThemeTokens, snapshot.board.backgroundThemeTokens)
  const themeKey = boardThemeAttr(snapshot.board.theme, customTheme, boardTheme(snapshot.board.theme))
  const fallback = themeFallbackCanvas(snapshot.board.theme)
  const canvas = bg.color ?? (fallback && !bg.imageUrl ? fallback : null)
  const style: Record<string, string> = { '--board': boardHex(snapshot.board.color) }
  if (canvas) style['--bg-color'] = canvas
  if (bg.imageUrl) style['--bg-image'] = `url("${asset(bg.imageUrl)}")`
  style['--bg-fit'] = bg.fit
  return (
    <div
      className={`${canvas || bg.imageUrl ? 'embed-page board-page has-bg' : 'embed-page board-page'}${themeKey !== 'default' ? ` theme-${themeKey}` : ''}`}
      data-theme={themeKey}
      data-theme-dark={customThemeDark(customTheme)}
      data-theme-kind={customThemeKind(customTheme)}
      style={{ ...style, ...customThemeStyle(customTheme) }}
    >
      <EmbedBar title={snapshot.board.title} />
      {error && <p className="banner bad embed-note">{error}</p>}
      <div className="board-scroll">
        {snapshot.lists.map((list) => {
          const cards = snapshot.cards.filter((card) => card.listId === list.id)
          return (
            <section key={list.id} className={`list stage-${list.stage ?? 'other'}${list.color ? ' has-color' : ''}`} style={list.color ? { ['--list-color' as string]: list.color } : undefined}>
              <header className="list-head">
                <h3>{list.title}</h3>
                <span className="count">{cards.length}</span>
              </header>
              <div className="list-cards">
                {cards.map((card) => (
                  <EmbedCard key={card.id} card={card} people={people} labels={snapshot.labels} onOpen={() => setOpenId(card.id)} />
                ))}
                {cards.length === 0 && <p className="empty">Nothing here yet.</p>}
              </div>
            </section>
          )
        })}
      </div>
      {openId && <EmbedSheet boardId={boardId} token={token} cardId={openId} people={people} onClose={() => setOpenId(null)} />}
    </div>
  )
}

function EmbedBar({ title }: { title: string }) {
  return (
    <header className="topbar embed-bar">
      <a className="brand" href={href('')} target="_blank" rel="noopener noreferrer">
        <WaypointLogotype tone="light" />
      </a>
      <h1 className="embed-title">{title}</h1>
      <span className="chip embed-chip">Read-only view</span>
      <a className="embed-open" href={href('')} target="_blank" rel="noopener noreferrer">
        Open in {appName()}
      </a>
    </header>
  )
}

function EmbedCard({ card, people, labels, onOpen }: { card: CardSummary; people: Member[]; labels: { id: string; name: string; color: string }[]; onOpen: () => void }) {
  const due = dueOf(card.dueAt, card.dueComplete)
  const owners = card.memberIds.map((id) => memberById(people, id)).filter((p): p is Member => !!p)
  return (
    <article className="card" tabIndex={0} onClick={onOpen} onKeyDown={(event) => { if (event.key === 'Enter') onOpen() }}>
      {card.cover ? (
        <img className={card.coverSize === 'compact' ? 'card-cover compact' : 'card-cover'} src={asset(card.cover.url)} alt="" />
      ) : card.coverColor ? (
        <div className={card.coverSize === 'compact' ? 'card-color compact' : 'card-color'} style={{ background: card.coverColor }} />
      ) : null}
      <div className="card-body">
        {card.labelIds.length > 0 && (
          <div className="labels">
            {card.labelIds.map((id) => {
              const label = labels.find((item) => item.id === id)
              return label ? <span key={id} className="label-pip" style={{ background: labelHex(label.color) }} title={label.name || label.color} /> : null
            })}
          </div>
        )}
        <div className="split">
          <h3 className="card-title">{card.title}</h3>
        </div>
        <div className="card-meta">
          {due !== 'none' && <span className={`chip chip-${due}`}>{due === 'complete' ? 'Done' : formatWhen(card.dueAt, false)}</span>}
          {card.hasDescription && <span className="chip">Notes</span>}
          {card.counts.comments > 0 && <span className="chip">{card.counts.comments} comments</span>}
          {card.counts.attachments > 0 && <span className="chip">{card.counts.attachments} files</span>}
          {card.counts.checkItems > 0 && (
            <span className="chip">
              {card.counts.checkItemsChecked}/{card.counts.checkItems}
            </span>
          )}
          <span className="avatar-stack">
            {owners.map((person) => (
              <Avatar key={person.id} person={person} size={22} />
            ))}
          </span>
        </div>
      </div>
    </article>
  )
}

function EmbedSheet({ boardId, token, cardId, people, onClose }: { boardId: string; token: string; cardId: string; people: Member[]; onClose: () => void }) {
  const [card, setCard] = useState<CardDetail | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    embedGet<CardDetail>(boardId, token, `/cards/${encodeURIComponent(cardId)}`)
      .then((value) => live && setCard(value))
      .catch((err) => live && setError(err instanceof Error ? err.message : 'Something went wrong'))
    return () => {
      live = false
    }
  }, [boardId, token, cardId])
  const names = new Set(people.map((p) => p.username.toLowerCase()))
  const due = card ? dueOf(card.dueAt, card.dueComplete) : 'none'
  return (
    <Dialog title={card ? card.title : 'Card'} onClose={onClose} wide>
      {error && <p className="banner bad">{error}</p>}
      {!card && !error && <p className="muted">Opening the card…</p>}
      {card && (
        <div className="embed-sheet">
          <p className="muted">
            In {card.list.title}
            {card.startAt ? ` · Starts ${formatWhen(card.startAt, false)}` : ''}
            {card.dueAt ? ` · Due ${formatWhen(card.dueAt, false)}${due === 'complete' ? ' (done)' : ''}` : ''}
          </p>
          {card.memberIds.length > 0 && (
            <div className="row">
              {card.memberIds.map((id) => memberById(people, id)).filter((p): p is Member => !!p).map((p) => (
                <span key={p.id} className="row"><Avatar person={p} size={22} /> {p.displayName}</span>
              ))}
            </div>
          )}
          {card.description && <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(card.description, names) }} />}
          {card.checklists.map((list) => (
            <div key={list.id} className="side-block">
              <strong>{list.title}</strong>
              <ul className="embed-checks">
                {list.items.map((item) => (
                  <li key={item.id} className={item.checked ? 'is-done' : ''}>
                    <span aria-hidden="true">{item.checked ? '☑' : '☐'}</span> {item.text}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {card.attachments.length > 0 && (
            <div className="side-block">
              <strong>Attachments</strong>
              <div className="embed-files">
                {card.attachments.map((a) =>
                  a.thumbUrl ? (
                    <a key={a.id} href={asset(a.url)} target="_blank" rel="noopener noreferrer" title={a.name}>
                      <img src={asset(a.thumbUrl)} alt={a.name} />
                    </a>
                  ) : (
                    <a key={a.id} href={a.kind === 'link' ? a.url : asset(a.url)} target="_blank" rel="noopener noreferrer">
                      {a.name}
                    </a>
                  ),
                )}
              </div>
            </div>
          )}
          {card.comments.length > 0 && (
            <div className="side-block">
              <strong>Comments</strong>
              {card.comments.map((comment) => (
                <div key={comment.id} className="embed-comment">
                  <div className="muted">
                    {comment.authorName || 'Someone'} · {formatWhen(comment.createdAt, true)}
                  </div>
                  <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(comment.body, names) }} />
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Dialog>
  )
}

export function embedRouteMatch(pathname: string): string | null {
  const m = pathname.match(/\/embed\/board\/([^/]+)\/?$/)
  if (!m) return null
  try {
    return decodeURIComponent(m[1])
  } catch {
    return null
  }
}

