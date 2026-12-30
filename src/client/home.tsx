import { themeTileBar } from '../shared/branding'
import { ACCENT_THEME_KEYS } from '../shared/accents'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'

import { BOARD_COLOR_KEYS, BOARD_COLORS, BOARD_THEMES, boardHex } from '../shared/palette'
import { ThemePicker } from './themePicker'
import type { CustomTheme, ThemeTokens } from '../shared/customTheme'
import type { BoardSummary, Member, RollupResponse, Visibility } from '../shared/types'
import { api, asset, href } from './api'
import { boardPath, go } from './route'
import { setControlTowerActive, useStore } from './store'
import { Avatar, Dialog, memberById, messageOf } from './ui'
import { useHomeView } from './homeView'
import './homeSimple.css'
import { HomeApprovals } from './homeApprovals'

const ControlTower = lazy(() => import('./controlTower').then((m) => ({ default: m.ControlTower })))
const ThemeDesigner = lazy(() => import('./themeDesigner').then((m) => ({ default: m.ThemeDesigner })))

function ControlTowerHome() {
  const session = useStore((s) => s.session)
  const boards = useStore((s) => s.boards)
  const loadBoards = useStore((s) => s.loadBoards)
  const loadControlTower = useStore((s) => s.loadControlTower)
  const showToast = useStore((s) => s.showToast)
  const [creating, setCreating] = useState(false)

  useEffect(() => {
    setControlTowerActive(true)
    void loadBoards().catch(() => {})
    return () => setControlTowerActive(false)
  }, [loadBoards])

  const visible = boards.filter((board) => !board.archivedAt)
  const archived = boards.filter((board) => board.archivedAt).sort((a, b) => a.title.localeCompare(b.title))
  const templates = visible.filter((board) => board.isTemplate)
  const members = session?.members ?? []

  return (
    <>
      <Suspense fallback={<div className="muted" style={{ padding: 24 }}>Loading Control Tower…</div>}>
        <ControlTower
          onNewBoard={() => setCreating(true)}
          templates={templates}
          archived={archived}
          renderTile={(board) => <Tile key={board.id} board={board} members={members} />}
        />
      </Suspense>
      {creating && (
        <NewBoard
          templates={templates}
          onClose={() => setCreating(false)}
          onCreated={async (board) => {
            setCreating(false)
            await Promise.all([loadBoards(), loadControlTower()])
            showToast({ text: `Created “${board.title}”` })
            go(boardPath(board.id))
          }}
        />
      )}
    </>
  )
}

export function HomePage() {
  const view = useHomeView()
  return view === 'control-tower' ? <ControlTowerHome /> : <SimpleHome />
}

function SimpleHome() {
  const session = useStore((s) => s.session)
  const boards = useStore((s) => s.boards)
  const loadBoards = useStore((s) => s.loadBoards)
  const showToast = useStore((s) => s.showToast)
  const [creating, setCreating] = useState(false)
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [rollup, setRollup] = useState<RollupResponse | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [showSkeleton, setShowSkeleton] = useState(false)
  const archivedToggle = useRef<HTMLButtonElement>(null)

  const refreshBoards = useCallback(() => {
    setError('')
    setLoading(true)
    void loadBoards()
      .catch((err) => setError(messageOf(err)))
      .finally(() => setLoading(false))
  }, [loadBoards])

  const refreshRollup = useCallback(() => {
    void api<RollupResponse>('api/rollup')
      .then(setRollup)
      .catch(() => setRollup(null))
  }, [])

  useEffect(() => {
    refreshBoards()
    refreshRollup()
  }, [refreshBoards, refreshRollup])

  useEffect(() => {
    if (!loading) {
      setShowSkeleton(false)
      return
    }
    const timer = window.setTimeout(() => setShowSkeleton(true), 1000)
    return () => window.clearTimeout(timer)
  }, [loading])

  const onApprovalChanged = useCallback(() => {
    void loadBoards().catch((err) => setError(messageOf(err)))
    refreshRollup()
  }, [loadBoards, refreshRollup])

  const visible = boards.filter((board) => !board.archivedAt)
  const archived = boards.filter((board) => board.archivedAt).sort((a, b) => a.title.localeCompare(b.title))
  const templates = visible.filter((board) => board.isTemplate)
  const programs = visible.filter((board) => !board.isTemplate).sort((a, b) => Number(b.starred) - Number(a.starred) || a.title.localeCompare(b.title))
  const members = session?.members ?? []

  return (
    <div className="home simple-home" aria-busy={loading}>
      <header className="home-head">
        <div>
          <h1>{session?.workspace.name ?? 'Workspace'}</h1>
          <p>Your boards, templates, and work across every stage.</p>
        </div>
        <div className="home-head-actions">
          <a
            className="home-btn home-secondary"
            href={href('?view=control-tower')}
            onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
              event.preventDefault()
              go('?view=control-tower')
            }}
          >
            Control Tower
          </a>
          <button type="button" className="primary home-btn home-primary" onClick={() => setCreating(true)}>
            New board
          </button>
        </div>
      </header>

      {error && (
        <div className="banner bad home-error" role="alert">
          <span>{error}</span>
          <button type="button" className="home-btn home-secondary" onClick={refreshBoards}>Retry</button>
        </div>
      )}

      <HomeApprovals onChanged={onApprovalChanged} />

      <section className="home-section" aria-labelledby="home-boards-title">
        <h2 id="home-boards-title" className="section-title" tabIndex={-1}>
          Boards {!loading && <span className="home-section-count">{programs.length}</span>}
        </h2>
        {loading && boards.length === 0 ? (
          showSkeleton ? (
            <div className="board-grid" role="status" aria-label="Loading boards">
              {[0, 1, 2, 3].map((i) => <div className="home-skeleton" key={i} />)}
            </div>
          ) : null
        ) : (
          <>
            {programs.length === 0 && !error && !loading && (
              <div className="empty home-empty">
                <p>No boards yet. Create one, or start from a template.</p>
                <button type="button" className="home-btn home-secondary" onClick={() => setCreating(true)}>New board</button>
              </div>
            )}
            {programs.length > 0 && (
              <div className="board-grid">
                {programs.map((board) => (
                  <Tile key={board.id} board={board} members={members} simple />
                ))}
              </div>
            )}
          </>
        )}
      </section>

      {templates.length > 0 && (
        <section className="home-section" aria-labelledby="home-templates-title">
          <h2 id="home-templates-title" className="section-title">
            Templates <span className="home-section-count">{templates.length}</span>
          </h2>
          <div className="board-grid">
            {templates.map((board) => (
              <Tile key={board.id} board={board} members={members} simple />
            ))}
          </div>
        </section>
      )}

      {rollup && (
        <section className="home-section" aria-labelledby="home-pipeline-title">
          <h2 id="home-pipeline-title" className="section-title">Across the pipeline</h2>
          <div className="pipeline">
            {rollup.columns.map((column) => (
              <section key={column.stage} className={column.total === 0 ? 'pipe-col is-empty' : 'pipe-col'}>
                <h3>
                  {column.title} <span className="home-section-count">{column.total}</span>
                </h3>
                {column.cards.slice(0, 5).map((item) => (
                  <a key={item.card.id} className="pipe-card" href={boardPath(item.card.boardId, '/c/' + item.card.id)} onClick={(event) => {
                    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
                    event.preventDefault()
                    go(boardPath(item.card.boardId, '/c/' + item.card.id))
                  }}>
                    <strong>{item.card.title}</strong>
                    <small>{item.boardTitle}</small>
                  </a>
                ))}
                {column.total > Math.min(5, column.cards.length) && (
                  <p className="home-pipe-note">+{column.total - Math.min(5, column.cards.length)} more</p>
                )}
                {column.total === 0 && <p className="home-pipe-note">Nothing in this stage.</p>}
              </section>
            ))}
          </div>
        </section>
      )}
      <section
        className="archived-boards"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && archivedOpen) {
            setArchivedOpen(false)
            archivedToggle.current?.focus()
          }
        }}
      >
        <button
          type="button"
          ref={archivedToggle}
          className="archived-boards-toggle"
          aria-expanded={archivedOpen}
          aria-controls="archived-boards-panel"
          onClick={() => setArchivedOpen((value) => !value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && archivedOpen) setArchivedOpen(false)
          }}
        >
          <span className={archivedOpen ? 'archived-caret open' : 'archived-caret'} aria-hidden="true">▸</span>
          Archived boards ({archived.length})
        </button>
        {archivedOpen && (
          <div id="archived-boards-panel" className="archived-boards-panel">
            {archived.length === 0 ? (
              <p className="muted archived-empty">No archived boards.</p>
            ) : (
              <ul className="archived-list">
                {archived.map((board) => (
                  <ArchivedRow key={board.id} board={board} />
                ))}
              </ul>
            )}
          </div>
        )}
      </section>
      {creating && (
        <NewBoard
          templates={templates}
          onClose={() => setCreating(false)}
          onCreated={async (board) => {
            setCreating(false)
            await loadBoards()
            showToast({ text: `Created “${board.title}”` })
            go(boardPath(board.id))
          }}
        />
      )}
    </div>
  )
}

function tilePreview(theme: string, customThemes: CustomTheme[], thumbnailTokens?: ThemeTokens | null, backgroundTokens?: ThemeTokens | null): { bg: string; list: string; accent: string } | null {
  const built = BOARD_THEMES[theme]
  if (built) return built.preview
  if (theme === 'thumbnail') return thumbnailTokens ? { bg: thumbnailTokens.bg, list: thumbnailTokens.list, accent: thumbnailTokens.accent } : null
  if (theme === 'background') return backgroundTokens ? { bg: backgroundTokens.bg, list: backgroundTokens.list, accent: backgroundTokens.accent } : null
  const custom = customThemes.find((t) => t.key === theme)
  return custom ? { bg: custom.tokens.bg, list: custom.tokens.list, accent: custom.tokens.accent } : null
}

function Tile({ board, members, simple = false }: { board: BoardSummary; members: Member[]; simple?: boolean }) {
  const cardCount = board.stats.lists.reduce((sum, list) => sum + list.count, 0)
  const customThemes = useStore((s) => s.customThemes)
  const people = board.memberIds.map((id) => memberById(members, id)).filter((person) => person != null).slice(0, 4)
  return (
    <a
      className={simple && board.isTemplate ? "board-tile is-template" : "board-tile"}
      href={boardPath(board.id)}
      style={{ ['--board' as string]: boardHex(board.color) }}
      onClick={(event) => {
        event.preventDefault()
        go(boardPath(board.id))
      }}
    >
      <div
        className="tile-bar"
        style={
          themeTileBar(board.theme)
            ? { background: themeTileBar(board.theme)! }
            : simple && board.theme && (ACCENT_THEME_KEYS as string[]).includes(board.theme)
            ? { background: BOARD_THEMES[board.theme].preview.accent }
            : board.theme && board.theme !== 'default' && tilePreview(board.theme, customThemes, board.thumbnailThemeTokens, board.backgroundThemeTokens)
            ? {
                background: `linear-gradient(90deg, ${tilePreview(board.theme, customThemes, board.thumbnailThemeTokens, board.backgroundThemeTokens)!.bg} 0 40%, ${tilePreview(board.theme, customThemes, board.thumbnailThemeTokens, board.backgroundThemeTokens)!.list} 40% 70%, ${tilePreview(board.theme, customThemes, board.thumbnailThemeTokens, board.backgroundThemeTokens)!.accent} 70% 100%)`,
              }
            : undefined
        }
      />
      <TileThumb board={board} />
      <div className="tile-body">
        <h2>
          {board.starred ? '★ ' : ''}
          {board.title}
          {simple && board.isTemplate && <span className="home-template-tag">Template</span>}
        </h2>
        {simple && (
          <>
            <p className="home-tile-meta">
              <span>
                {board.visibility === 'private' ? 'Private' : 'Workspace'}
                {' · '}
                {board.isTemplate
                  ? String(cardCount) + (cardCount === 1 ? ' card' : ' cards')
                  : String(board.stats.open) + ' open'}
              </span>
              {!board.isTemplate && board.stats.overdue > 0 && (
                <span className="home-overdue">{board.stats.overdue} overdue</span>
              )}
            </p>
            {!board.isTemplate && (
              <>
                <div className="meter" aria-hidden="true">
                  {board.stats.lists.filter((list) => list.count > 0).map((list) => (
                    <span key={list.id} className={list.stage === 'done' ? 'is-done' : undefined} style={{ flex: list.count }} />
                  ))}
                </div>
                {people.length > 0 && (
                  <div className="avatar-stack">
                    {people.map((person) => <Avatar key={person.id} person={person} size={24} />)}
                  </div>
                )}
              </>
            )}
          </>
        )}
        {!simple && (
          <>
        <p className="muted" style={{ margin: 0 }}>
          {board.visibility === 'private' ? 'Private' : 'Workspace'}
          {board.isTemplate ? ' · template' : ''}
          {board.archivedAt ? ' · archived' : ` · ${board.stats.open} open`}
          {board.stats.overdue > 0 ? ` · ${board.stats.overdue} overdue` : ''}
        </p>
        <div className="meter" aria-hidden="true">
          {board.stats.lists.map((list) => (
            <span key={list.id} className={`stage-${list.stage ?? 'other'}`} style={{ flex: Math.max(list.count, 0.2), background: 'var(--stage)' }} />
          ))}
        </div>
        <div className="avatar-stack">
          {people.map((person) => (
            <Avatar key={person.id} person={person} size={24} />
          ))}
        </div>
          </>
        )}
      </div>
    </a>
  )
}

/** One archived board in the Home page "Archived boards" dropdown: open it, restore it, or (admins) delete it. */
function ArchivedRow({ board }: { board: BoardSummary }) {
  const loadBoards = useStore((s) => s.loadBoards)
  const showToast = useStore((s) => s.showToast)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await action()
      await loadBoards()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className="archived-row">
      <a
        className="archived-row-main"
        href={boardPath(board.id)}
        onClick={(event) => {
          event.preventDefault()
          go(boardPath(board.id))
        }}
      >
        <span className="archived-swatch" style={{ background: boardHex(board.color) }} aria-hidden="true" />
        <span className="archived-row-text">
          <strong>{board.title}</strong>
          <small className="muted">
            {board.visibility === 'private' ? 'Private' : 'Workspace'}
            {board.isTemplate ? ' · template' : ''}
            {board.archivedAt ? ' · archived ' + new Date(board.archivedAt).toLocaleDateString() : ''}
          </small>
        </span>
      </a>
      <div className="archived-row-actions">
        {confirming ? (
          <>
            <span className="archived-confirm">Delete “{board.title}” and everything on it forever?</span>
            <button
              type="button"
              className="danger-btn"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await api('api/boards/' + board.id, { method: 'DELETE' })
                  showToast({ text: 'Deleted “' + board.title + '”' })
                })
              }
            >
              Yes, delete it forever
            </button>
            <button type="button" className="ghost" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button type="button" className="ghost" onClick={() => go(boardPath(board.id))}>
              Open
            </button>
            {board.canAdmin && (
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await api('api/boards/' + board.id + '/restore', { method: 'POST' })
                    showToast({ text: 'Restored “' + board.title + '”' })
                  })
                }
              >
                Restore
              </button>
            )}
            {board.canAdmin && (
              <button type="button" className="danger-btn" disabled={busy} onClick={() => setConfirming(true)}>
                Delete…
              </button>
            )}
          </>
        )}
      </div>
      {error && <p className="banner bad archived-row-error">{error}</p>}
    </li>
  )
}

function NewBoard({
  templates,
  onClose,
  onCreated,
}: {
  templates: BoardSummary[]
  onClose: () => void
  onCreated: (board: BoardSummary) => void
}) {
  const [title, setTitle] = useState('')
  const [template, setTemplate] = useState('standard')
  const [sidelined, setSidelined] = useState(false)
  const [visibility, setVisibility] = useState<Visibility>('workspace')
  const [color, setColor] = useState('teal')
  const [theme, setTheme] = useState('default')
  const [designing, setDesigning] = useState(false)
  const customThemes = useStore((s) => s.customThemes)
  const loadBoards = useStore((s) => s.loadBoards)
  const [miroUrl, setMiroUrl] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit() {
    setBusy(true)
    setError('')
    try {
      const board = await api<BoardSummary>('api/boards', {
        method: 'POST',
        body: JSON.stringify({
          title,
          template,
          includeSidelined: sidelined,
          visibility,
          color,
          theme,
          miroUrl: miroUrl.trim() || null,
        }),
      })
      onCreated(board)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog title="New board" onClose={onClose}>
      <label className="field">
        <span className="field-label">Title</span>
        <input value={title} autoFocus onChange={(event) => setTitle(event.target.value)} placeholder="Program name" />
      </label>
      <label className="field">
        <span className="field-label">Start from</span>
        <select value={template} onChange={(event) => setTemplate(event.target.value)}>
          <option value="standard">Stage lists</option>
          <option value="blank">Empty board</option>
          {templates.map((item) => (
            <option key={item.id} value={item.id}>
              Copy “{item.title}”
            </option>
          ))}
        </select>
      </label>
      {template === 'standard' && (
        <label className="check">
          <input type="checkbox" checked={sidelined} onChange={(event) => setSidelined(event.target.checked)} />
          Include a Sidelined list
        </label>
      )}
      <label className="field">
        <span className="field-label">Who can see it</span>
        <select value={visibility} onChange={(event) => setVisibility(event.target.value as Visibility)}>
          <option value="workspace">Everyone in the workspace</option>
          <option value="private">Only people added to the board</option>
        </select>
      </label>
      <div className="field">
        <span className="field-label">Theme</span>
        <ThemePicker
          value={theme}
          onPick={(key) => setTheme(key)}
          label="Board theme"
          customThemes={customThemes}
          onDesign={() => setDesigning(true)}
        />
        {designing && (
          <Suspense fallback={null}>
            <ThemeDesigner
              editing={null}
              startFrom={theme}
              canApply
              onClose={() => setDesigning(false)}
              onSaved={async (saved, apply) => {
                await loadBoards()
                if (apply) setTheme(saved.key)
              }}
            />
          </Suspense>
        )}
        <span className="muted">
          Chosen theme: {BOARD_THEMES[theme]?.name ?? (theme === 'thumbnail' ? 'Match thumbnail' : theme === 'background' ? 'Match background' : customThemes.find((t) => t.key === theme)?.name) ?? BOARD_THEMES.default.name}. You can change it later in Board settings.
        </span>
      </div>
      <div className="field">
        <span className="field-label">Accent</span>
        <div className="colors">
          {BOARD_COLOR_KEYS.map((key) => (
            <button
              key={key}
              type="button"
              className={key === color ? 'swatch on' : 'swatch'}
              style={{ background: BOARD_COLORS[key].hex }}
              aria-label={BOARD_COLORS[key].name}
              onClick={() => setColor(key)}
            />
          ))}
        </div>
      </div>
      <label className="field">
        <span className="field-label">Miro board link, optional</span>
        <input value={miroUrl} onChange={(event) => setMiroUrl(event.target.value)} placeholder="https://miro.com/app/board/…" />
      </label>
      {error && <p className="banner bad">{error}</p>}
      <div className="row">
        <button type="button" className="primary" disabled={busy || !title.trim()} onClick={() => void submit()}>
          Create board
        </button>
        <button type="button" className="ghost" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Dialog>
  )
}

/** True for a linked external thumbnail (https://... or http://...), which is loaded directly rather than through the app. */
function isExternalThumb(url: string | null | undefined): boolean {
  return !!url && /^https?:\/\//i.test(url)
}

/** Home tile photo: the board thumbnail (uploaded or linked) if set, otherwise the board's cover image. */
function TileThumb({ board }: { board: BoardSummary }) {
  const [thumbFailed, setThumbFailed] = useState(false)
  useEffect(() => setThumbFailed(false), [board.thumbnailUrl])
  if (board.thumbnailUrl && !thumbFailed) {
    const external = isExternalThumb(board.thumbnailUrl)
    return (
      <img
        className="tile-cover tile-thumb"
        src={asset(board.thumbnailUrl)}
        alt=""
        draggable={false}
        referrerPolicy={external ? 'no-referrer' : undefined}
        onError={() => setThumbFailed(true)}
      />
    )
  }
  return board.coverUrl ? <img className="tile-cover" src={asset(board.coverUrl)} alt="" draggable={false} /> : null
}
