import { useEffect, useState } from 'react'
import type {
  BoardDefaultView,
  BoardViewPreset,
  ImportJobSummary,
  ImportSourceKind,
  ImportSourceSummary,
  ImportV2Preview,
  ImportV2Result,
  Visibility,
} from '../shared/types'
import { BOARD_DEFAULT_VIEWS, BOARD_VIEW_PRESETS, viewPresetLabels } from '../shared/viewPresets'
import { api } from './api'
import { boardPath, go } from './route'
import { EMPTY_MEMBERS, useStore } from './store'
import { JoyfulBoardWalker, triggerMascotCelebration } from './joyfulLine'
import { messageOf } from './ui'

type HubMode =
  | 'auto_file'
  | 'trello_json'
  | 'trello_api'
  | 'jira_csv'
  | 'clickup_csv'
  | 'smartsheet_file'
  | 'asana_csv'
  | 'monday_file'
  | 'airtable_csv'

const TRELLO_OAUTH_NONCE_KEY = 'woodstack.trello.oauth.nonce'

function createOAuthNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function parseTrelloHashToken(hash: string): string | null {
  const cleaned = hash.replace(/^#/, '')
  if (!cleaned) return null
  const params = new URLSearchParams(cleaned)
  const token = params.get('token')?.trim() ?? ''
  return token.length >= 16 ? token : null
}

interface ImportProvidersInfo {
  trello: {
    oneClickEnabled: boolean
    apiKey: string | null
  }
}

const SOURCE_TABS: Array<{ id: HubMode; label: string; accept?: string; hint: string }> = [
  {
    id: 'auto_file',
    label: 'Auto-detect',
    accept: '.json,.csv,.xlsx,application/json,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    hint: 'Drop any Trello JSON, Jira CSV, ClickUp CSV, Smartsheet CSV/XLSX, Asana CSV, Monday.com CSV/XLSX, or Airtable CSV export — Woodstack detects the source automatically.',
  },
  {
    id: 'trello_api',
    label: 'Connect Trello',
    hint: 'Connect to Trello with a temporary read-only session to import multiple boards along with all uploaded images, attachments, and card covers. Credentials stay in memory only and are never stored.',
  },
  {
    id: 'trello_json',
    label: 'Trello JSON',
    accept: 'application/json,.json',
    hint: 'Upload a Trello board JSON export: lists, cards, checklists, comments, labels, custom fields, and attachment links.',
  },
  {
    id: 'jira_csv',
    label: 'Jira CSV',
    accept: '.csv,text/csv',
    hint: 'Upload a Jira CSV export: statuses, issues, epics/parents, Blocks dependencies, Relates links, repeated labels & comments, priority, and custom fields.',
  },
  {
    id: 'clickup_csv',
    label: 'ClickUp CSV',
    accept: '.csv,text/csv',
    hint: 'Upload a ClickUp List/Table CSV export: statuses, tasks, subtasks, assignees, dates, tags, checklists, dependencies, and custom fields.',
  },
  {
    id: 'smartsheet_file',
    label: 'Smartsheet CSV / XLSX',
    accept: '.csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    hint: 'Upload a Smartsheet Excel (.xlsx) or CSV export: rows, Gantt dates, FS/SS/FF/SF predecessors with lag, % complete, milestones, assignees, and custom columns.',
  },
  {
    id: 'asana_csv',
    label: 'Asana CSV',
    accept: '.csv,text/csv',
    hint: 'Upload an Asana project CSV export: sections, tasks, subtasks, assignees, dates, tags, dependencies, and custom fields.',
  },
  {
    id: 'monday_file',
    label: 'Monday.com CSV / XLSX',
    accept: '.csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    hint: 'Upload a Monday.com CSV or Excel (.xlsx) export: groups, items, subitems, people, dates/timeline, status, dependencies, updates, and custom columns.',
  },
  {
    id: 'airtable_csv',
    label: 'Airtable CSV',
    accept: '.csv,text/csv',
    hint: 'Upload an Airtable table CSV export (project/content tracker preset): status groups, records, owners, dates, tags, notes, and typed custom columns in Table view.',
  },
]

function sourceKindFor(mode: HubMode): ImportSourceKind | '' {
  if (mode === 'auto_file') return ''
  if (mode === 'asana_csv') return 'asana'
  if (mode === 'monday_file') return 'monday'
  if (mode === 'jira_csv') return 'jira'
  if (mode === 'clickup_csv') return 'clickup'
  if (mode === 'smartsheet_file') return 'smartsheet'
  if (mode === 'airtable_csv') return 'airtable'
  return 'trello'
}

export function ImportPage() {
  const members = useStore((s) => s.session?.members) ?? EMPTY_MEMBERS
  const admin = useStore((s) => s.session?.me?.role === 'admin')

  const [tab, setTab] = useState<HubMode>('trello_api')
  const [selectedFile, setSelectedFile] = useState<File | null>(null)

  // Server-advertised 1-click OAuth providers (e.g. WOODSTACK_TRELLO_API_KEY)
  const [providers, setProviders] = useState<ImportProvidersInfo | null>(null)

  // Trello API transient credentials (kept in component memory only; never persisted)
  const [apiKey, setApiKey] = useState('')
  const [apiToken, setApiToken] = useState('')
  const [trelloConnectedViaOAuth, setTrelloConnectedViaOAuth] = useState(false)
  const [trelloBoards, setTrelloBoards] = useState<ImportSourceSummary[]>([])
  const [selectedBoardIds, setSelectedBoardIds] = useState<string[]>([])
  const [downloadAttachments, setDownloadAttachments] = useState(true)
  const [loadingBoards, setLoadingBoards] = useState(false)

  // Preview & commit options
  const [preview, setPreview] = useState<ImportV2Preview | null>(null)
  const [title, setTitle] = useState('')
  const [visibility, setVisibility] = useState<Visibility>('workspace')
  const [viewPreset, setViewPreset] = useState<BoardViewPreset | ''>('')
  const [defaultView, setDefaultView] = useState<BoardDefaultView | ''>('')
  const [memberMap, setMemberMap] = useState<Record<string, string>>({})

  const [error, setError] = useState('')
  const [result, setResult] = useState<ImportV2Result | null>(null)
  const [busy, setBusy] = useState(false)
  const [jobs, setJobs] = useState<ImportJobSummary[]>([])
  const [undoingId, setUndoingId] = useState<string | null>(null)

  async function refreshJobs() {
    try {
      const data = await api<{ jobs: ImportJobSummary[] }>('api/import/jobs')
      setJobs(data.jobs)
    } catch {
      /* ignore */
    }
  }

  useEffect(() => {
    void refreshJobs()
    let alive = true
    void api<ImportProvidersInfo>('api/import/v2/providers')
      .then((info) => {
        if (alive) setProviders(info)
      })
      .catch(() => {
        /* ignore */
      })
    return () => {
      alive = false
    }
  }, [])

  // Handle 1-click Trello authorize redirect (?trello_auth=1&nonce=...#token=...)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    if (params.get('trello_auth') !== '1') return
    const returnedNonce = params.get('nonce') ?? ''
    const returnedToken = parseTrelloHashToken(window.location.hash)
    // Strip token and auth query params from the URL immediately so nothing lingers in browser history.
    window.history.replaceState(null, '', window.location.pathname)
    let expectedNonce = ''
    try {
      expectedNonce = sessionStorage.getItem(TRELLO_OAUTH_NONCE_KEY) ?? ''
      sessionStorage.removeItem(TRELLO_OAUTH_NONCE_KEY)
    } catch {
      /* storage unavailable */
    }
    setTab('trello_api')
    if (!returnedToken) {
      setError('Trello authorization was cancelled or did not return an access token.')
      return
    }
    if (!expectedNonce || returnedNonce !== expectedNonce) {
      setError('Trello authorization state check failed. Click Connect Trello to try again.')
      return
    }
    setApiToken(returnedToken)
    setTrelloConnectedViaOAuth(true)
    void loadTrelloBoardsWith('', returnedToken)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function resetPreview() {
    setPreview(null)
    setResult(null)
    setError('')
  }

  function applyPreview(next: ImportV2Preview) {
    setPreview(next)
    const first = next.boards[0]
    setTitle(first?.boardName ?? '')
    setVisibility(first?.suggestedVisibility ?? 'workspace')
    setViewPreset(first?.viewPreset ?? '')
    setDefaultView(first?.defaultView ?? '')
    const initial: Record<string, string> = {}
    for (const person of next.members) {
      initial[person.sourceId] = person.suggestedMemberId ?? (admin ? 'create' : 'skip')
    }
    setMemberMap(initial)
  }

  async function handleFileSelect(file: File) {
    resetPreview()
    setSelectedFile(file)
    setBusy(true)
    try {
      const form = new FormData()
      const src = sourceKindFor(tab)
      if (src) form.append('source', src)
      form.append('file', file)
      const next = await api<ImportV2Preview>('api/import/v2/preview', { method: 'POST', body: form })
      applyPreview(next)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  function startTrelloOneClick() {
    const configuredKey = providers?.trello.apiKey
    if (!configuredKey) return
    setError('')
    const nonce = createOAuthNonce()
    try {
      sessionStorage.setItem(TRELLO_OAUTH_NONCE_KEY, nonce)
    } catch {
      setError('Browser session storage is required for 1-click Trello authorization.')
      return
    }
    const returnUrl = window.location.origin + window.location.pathname + '?trello_auth=1&nonce=' + encodeURIComponent(nonce)
    const authUrl = new URL('https://trello.com/1/authorize')
    authUrl.searchParams.set('expiration', '1hour')
    authUrl.searchParams.set('name', 'Woodstack Import')
    authUrl.searchParams.set('scope', 'read')
    authUrl.searchParams.set('response_type', 'token')
    authUrl.searchParams.set('key', configuredKey)
    authUrl.searchParams.set('return_url', returnUrl)
    window.location.assign(authUrl.toString())
  }

  function disconnectTrello() {
    setApiToken('')
    setTrelloConnectedViaOAuth(false)
    setTrelloBoards([])
    setSelectedBoardIds([])
    resetPreview()
  }

  async function loadTrelloBoardsWith(keyOverride?: string, tokenOverride?: string) {
    const effectiveKey = keyOverride !== undefined ? keyOverride : apiKey
    const effectiveToken = tokenOverride !== undefined ? tokenOverride : apiToken
    setError('')
    setLoadingBoards(true)
    try {
      const data = await api<{ boards: ImportSourceSummary[] }>('api/import/trello/boards', {
        method: 'POST',
        body: JSON.stringify({ apiKey: effectiveKey || undefined, apiToken: effectiveToken }),
      })
      setTrelloBoards(data.boards)
      setSelectedBoardIds(data.boards.filter((b) => !b.closed).slice(0, 5).map((b) => b.id))
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setLoadingBoards(false)
    }
  }

  async function loadTrelloBoards() {
    await loadTrelloBoardsWith()
  }

  async function previewTrelloApi() {
    if (!selectedBoardIds.length) {
      setError('Select at least one Trello board to preview.')
      return
    }
    resetPreview()
    setBusy(true)
    try {
      const next = await api<ImportV2Preview>('api/import/v2/preview', {
        method: 'POST',
        body: JSON.stringify({
          source: 'trello',
          mode: 'api_token',
          apiKey,
          apiToken,
          boardIds: selectedBoardIds,
        }),
      })
      applyPreview(next)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  async function commit() {
    if (!preview) return
    setBusy(true)
    setError('')
    try {
      const opts = {
        title: preview.boards.length === 1 ? title : undefined,
        visibility,
        viewPreset: viewPreset || null,
        defaultView: defaultView || null,
        members: memberMap,
      }
      let created: ImportV2Result
      if (tab === 'trello_api') {
        created = await api<ImportV2Result>('api/import/v2/commit', {
          method: 'POST',
          body: JSON.stringify({
            source: 'trello',
            mode: 'api_token',
            apiKey,
            apiToken,
            boardIds: selectedBoardIds,
            downloadAttachments,
            ...opts,
          }),
        })
      } else {
        if (!selectedFile) return
        const form = new FormData()
        const src = sourceKindFor(tab) || preview.sourceKind
        if (src) form.append('source', src)
        form.append('file', selectedFile)
        form.append('options', JSON.stringify(opts))
        created = await api<ImportV2Result>('api/import/v2/commit', { method: 'POST', body: form })
      }
      setResult(created)
      triggerMascotCelebration('shipped', 'imported & stuck it!')
      void refreshJobs()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  async function undoJob(jobId: string) {
    setUndoingId(jobId)
    setError('')
    try {
      await api('api/import/jobs/' + encodeURIComponent(jobId) + '/undo', { method: 'POST' })
      if (result?.jobId === jobId) setResult(null)
      await refreshJobs()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setUndoingId(null)
    }
  }

  const activeTab = SOURCE_TABS.find((t) => t.id === tab)!

  return (
    <div className="import-page">
      <h1 className="board-title">Import Hub</h1>
      <p className="muted">
        Migrate boards, tasks, dependencies, checklists, comments, and custom fields from Trello, Jira, ClickUp, Smartsheet, Asana, Monday.com, or Airtable.
      </p>
      <JoyfulBoardWalker className="jl-walker-section" scale={0.23} height={38} />

      <div className="view-switch" role="tablist" aria-label="Import source" style={{ marginBottom: 14, flexWrap: 'wrap' }}>
        {SOURCE_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-current={tab === item.id ? 'page' : undefined}
            onClick={() => {
              setTab(item.id)
              setSelectedFile(null)
              resetPreview()
            }}
          >
            <span>{item.label}</span>
          </button>
        ))}
      </div>

      <p className="muted">{activeTab.hint}</p>
      {!admin && (
        <p className="banner">
          Only a workspace admin can create new member profiles during import. Map imported people to existing members or choose Skip.
        </p>
      )}

      {tab === 'trello_api' ? (
        <div className="stack" style={{ marginTop: 12, maxWidth: 640 }}>
          {providers?.trello.oneClickEnabled ? (
            <div className="row" style={{ gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              {trelloConnectedViaOAuth && apiToken ? (
                <>
                  <span className="banner" style={{ margin: 0 }}>
                    Connected to Trello (1-hour read-only session)
                  </span>
                  <button type="button" className="ghost" disabled={loadingBoards} onClick={() => void loadTrelloBoards()}>
                    {loadingBoards ? 'Refreshing boards…' : 'Refresh boards'}
                  </button>
                  <button type="button" className="ghost" onClick={disconnectTrello}>
                    Disconnect
                  </button>
                </>
              ) : (
                <button type="button" className="primary" onClick={startTrelloOneClick}>
                  Connect Trello (1-click)
                </button>
              )}
            </div>
          ) : (
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              Get a personal API key and token at{' '}
              <a href="https://trello.com/power-ups/admin" target="_blank" rel="noreferrer noopener">
                trello.com/power-ups/admin
              </a>{' '}
              (<strong>Authorization → Trello Auth</strong>). Self-hosted admins can set <code>WOODSTACK_TRELLO_API_KEY</code> to enable 1-click Connect.
            </p>
          )}

          {providers?.trello.oneClickEnabled ? (
            <details style={{ marginTop: 4 }}>
              <summary className="muted" style={{ cursor: 'pointer', fontSize: 13 }}>
                Or use your own Trello API key &amp; token
              </summary>
              <div className="stack" style={{ marginTop: 10 }}>
                <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
                  <label className="field" style={{ flex: 1, minWidth: 200 }}>
                    <span className="field-label">Trello API Key</span>
                    <input value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="32-char API key" autoComplete="off" />
                  </label>
                  <label className="field" style={{ flex: 1, minWidth: 200 }}>
                    <span className="field-label">Trello API Token</span>
                    <input
                      type="password"
                      value={apiToken}
                      onChange={(e) => {
                        setApiToken(e.target.value)
                        setTrelloConnectedViaOAuth(false)
                      }}
                      placeholder="Personal token (never saved)"
                      autoComplete="off"
                    />
                  </label>
                </div>
                <div className="row" style={{ gap: 10 }}>
                  <button type="button" className="ghost" disabled={loadingBoards || !apiToken || (!apiKey && !providers.trello.oneClickEnabled)} onClick={() => void loadTrelloBoards()}>
                    {loadingBoards ? 'Loading boards…' : 'Load Trello boards'}
                  </button>
                </div>
              </div>
            </details>
          ) : (
            <>
              <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
                <label className="field" style={{ flex: 1, minWidth: 200 }}>
                  <span className="field-label">Trello API Key</span>
                  <input value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="32-char API key" autoComplete="off" />
                </label>
                <label className="field" style={{ flex: 1, minWidth: 200 }}>
                  <span className="field-label">Trello API Token</span>
                  <input
                    type="password"
                    value={apiToken}
                    onChange={(e) => setApiToken(e.target.value)}
                    placeholder="Personal token (never saved)"
                    autoComplete="off"
                  />
                </label>
              </div>
              <div className="row" style={{ gap: 10 }}>
                <button type="button" className="ghost" disabled={loadingBoards || !apiKey || !apiToken} onClick={() => void loadTrelloBoards()}>
                  {loadingBoards ? 'Loading boards…' : 'Load Trello boards'}
                </button>
              </div>
            </>
          )}
          {trelloBoards.length > 0 && (
            <div className="stack" style={{ marginTop: 8 }}>
              <span className="field-label">Select boards to import ({selectedBoardIds.length} selected)</span>
              <div className="stack" style={{ maxHeight: 220, overflowY: 'auto', padding: '8px 10px', border: '1px solid var(--line)', borderRadius: 8 }}>
                {trelloBoards.map((b) => {
                  const checked = selectedBoardIds.includes(b.id)
                  return (
                    <label key={b.id} className="row" style={{ gap: 8, alignItems: 'center' }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setSelectedBoardIds((prev) =>
                            e.target.checked ? [...prev, b.id] : prev.filter((id) => id !== b.id),
                          )
                        }
                      />
                      <span>
                        {b.name} {b.closed ? <em className="muted">(archived)</em> : null}
                      </span>
                    </label>
                  )
                })}
              </div>
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={downloadAttachments}
                  onChange={(e) => setDownloadAttachments(e.target.checked)}
                />
                <span>Download uploaded images &amp; attachments into Woodstack storage (restores card covers)</span>
              </label>
              <div>
                <button type="button" className="primary" disabled={busy || selectedBoardIds.length === 0} onClick={() => void previewTrelloApi()}>
                  {busy ? 'Loading preview…' : 'Preview selected boards'}
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="stack" style={{ marginTop: 8, maxWidth: 640 }}>
          {tab === 'trello_json' && (
            <div className="banner" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <span>
                Trello JSON exports don&apos;t include uploaded image files or card covers. Want all images and covers imported automatically?
              </span>
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  setTab('trello_api')
                  setSelectedFile(null)
                  resetPreview()
                }}
              >
                Use Connect Trello →
              </button>
            </div>
          )}
          <label className="ghost" style={{ display: 'inline-block', width: 'fit-content' }}>
            {busy ? 'Analyzing file…' : selectedFile ? 'Choose another file (' + selectedFile.name + ')' : 'Choose ' + activeTab.label + ' file'}
            <input
              hidden
              type="file"
              accept={activeTab.accept}
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (file) void handleFileSelect(file)
              }}
            />
          </label>
        </div>
      )}

      {error && <p className="banner bad" style={{ marginTop: 12 }}>{error}</p>}

      {preview && !result && (
        <div className="stack" style={{ marginTop: 16 }}>
          <p>
            <strong>Preview:</strong> {preview.totals.boards} board{preview.totals.boards === 1 ? '' : 's'}, {preview.totals.lists} lists/sections/groups,{' '}
            {preview.totals.cards} cards/items
            {preview.totals.subtasks > 0 ? ' (' + preview.totals.subtasks + ' subtasks)' : ''}, {preview.totals.checklists} checklists,{' '}
            {preview.totals.comments} comments, {preview.totals.attachments} attachments, {preview.totals.labels} labels
            {preview.totals.dependencies > 0 ? ', ' + preview.totals.dependencies + ' dependencies' : ''}
            {preview.totals.customFields > 0 ? ', ' + preview.totals.customFields + ' custom fields' : ''}.
          </p>

          {preview.boards.map((b, i) => (
            <div key={b.sourceId ?? i} className="muted" style={{ fontSize: 13 }}>
              • <strong>{b.boardName}</strong>: {b.lists} lists, {b.cards} cards
              {b.customFields.length > 0 ? ' · Custom fields: ' + b.customFields.map((f) => f.name + ' (' + f.fieldType + ')').join(', ') : ''}
              {b.previouslyImported ? ' · Previously imported as “' + b.previouslyImported.title + '”' : ''}
            </div>
          ))}

          {preview.unmappedFields.length > 0 && (
            <p className="banner">Unmapped fields: {preview.unmappedFields.join(', ')}</p>
          )}
          {preview.warnings.map((warning, idx) => (
            <p key={idx} className="banner">{warning}</p>
          ))}

          {preview.boards.length === 1 && (
            <label className="field">
              <span className="field-label">Board title</span>
              <input value={title} onChange={(event) => setTitle(event.target.value)} />
            </label>
          )}

          <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <label className="field" style={{ minWidth: 180 }}>
              <span className="field-label">Visibility</span>
              <select value={visibility} onChange={(event) => setVisibility(event.target.value as Visibility)}>
                <option value="workspace">Workspace</option>
                <option value="private">Private</option>
              </select>
            </label>

            <label className="field" style={{ minWidth: 220 }}>
              <span className="field-label">Familiar view preset</span>
              <select value={viewPreset} onChange={(e) => {
                const next = e.target.value as BoardViewPreset | ''
                setViewPreset(next)
                if (next) setDefaultView(viewPresetLabels(next).defaultView)
              }}>
                <option value="">Woodstack Default (Lists & Cards)</option>
                {BOARD_VIEW_PRESETS.map((p) => (
                  <option key={p} value={p}>{viewPresetLabels(p).label}</option>
                ))}
              </select>
            </label>

            <label className="field" style={{ minWidth: 180 }}>
              <span className="field-label">Default landing view</span>
              <select value={defaultView} onChange={(e) => setDefaultView(e.target.value as BoardDefaultView | '')}>
                <option value="">Board (Kanban)</option>
                {BOARD_DEFAULT_VIEWS.map((v) => (
                  <option key={v} value={v}>{v.charAt(0).toUpperCase() + v.slice(1)}</option>
                ))}
              </select>
            </label>
          </div>

          {preview.members.length > 0 && (
            <div className="stack">
              <h3>People</h3>
              {preview.members.map((person) => (
                <div key={person.sourceId} className="split">
                  <span>
                    {person.fullName} <span className="muted">@{person.username}{person.email ? ' · ' + person.email : ''}</span>
                  </span>
                  <select
                    aria-label={'Map ' + person.fullName}
                    value={memberMap[person.sourceId] ?? (admin ? 'create' : 'skip')}
                    onChange={(event) => setMemberMap({ ...memberMap, [person.sourceId]: event.target.value })}
                  >
                    <option value="create" disabled={!admin}>Create new profile{!admin ? ' (admin only)' : ''}</option>
                    <option value="skip">Leave unassigned</option>
                    {members.map((member) => (
                      <option key={member.id} value={member.id}>
                        {member.displayName} (@{member.username})
                      </option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          )}

          <div className="row" style={{ gap: 10 }}>
            <button type="button" className="primary" disabled={busy} onClick={() => void commit()}>
              {busy ? 'Importing…' : 'Import ' + (preview.boards.length === 1 ? 'board' : preview.boards.length + ' boards')}
            </button>
          </div>
        </div>
      )}

      {result && (
        <div className="stack" style={{ marginTop: 16 }}>
          <p className="banner">
            Imported {result.counts.boards} board{result.counts.boards === 1 ? '' : 's'}: {result.counts.lists} lists, {result.counts.cards} cards
            {result.counts.subtasks > 0 ? ' (' + result.counts.subtasks + ' subtasks)' : ''}, {result.counts.comments} comments,{' '}
            {result.counts.attachments} attachments
            {result.counts.dependencies > 0 ? ', ' + result.counts.dependencies + ' dependencies' : ''}
            {result.counts.customFields > 0 ? ', ' + result.counts.customFields + ' custom fields' : ''}.
          </p>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {result.boards.map((b) => (
              <button
                key={b.boardId}
                type="button"
                className="primary"
                onClick={() => go(boardPath(b.boardId, b.defaultView && b.defaultView !== 'board' ? '/' + b.defaultView : ''))}
              >
                Open “{b.title}”
              </button>
            ))}
            <button
              type="button"
              className="ghost"
              disabled={undoingId === result.jobId}
              onClick={() => void undoJob(result.jobId)}
            >
              {undoingId === result.jobId ? 'Undoing…' : 'Undo import'}
            </button>
          </div>
        </div>
      )}

      {jobs.length > 0 && (
        <div className="stack" style={{ marginTop: 28 }}>
          <h3>Recent imports</h3>
          {jobs.slice(0, 10).map((job) => (
            <div key={job.id} className="split" style={{ padding: '8px 0', borderBottom: '1px solid var(--line)' }}>
              <div>
                <strong>{job.boardTitles.length ? job.boardTitles.join(', ') : job.sourceKind + ' import'}</strong>{' '}
                <span className="muted">
                  ({job.sourceKind} · {job.mode} · {job.status})
                </span>
              </div>
              <div className="row" style={{ gap: 8 }}>
                {job.status === 'done' && job.boardIds[0] && (
                  <button type="button" className="text-btn" onClick={() => go(boardPath(job.boardIds[0]))}>
                    Open
                  </button>
                )}
                {job.canUndo && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={undoingId === job.id}
                    onClick={() => void undoJob(job.id)}
                  >
                    {undoingId === job.id ? 'Undoing…' : 'Undo import'}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
