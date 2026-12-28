import { useEffect, useState, type FormEvent } from 'react'
import { loadBrandingClient } from './brandingClient'
import { go } from './route'
import { serverHost } from './serverConnect'
import { getServerUrl, isNativeApp, onServerChange } from './serverUrl'
import { useStore } from './store'
import {
  addWorkspace,
  deriveWorkspaceName,
  getActiveWorkspace,
  getWorkspaces,
  onWorkspacesChange,
  removeWorkspace,
  switchWorkspace,
  workspaceAccentColor,
  workspaceInitials,
  type WorkspaceEntry,
} from './workspaces'

/** Reactive hook returning saved workspaces and the currently active workspace. */
export function useWorkspaces(): { workspaces: WorkspaceEntry[]; active: WorkspaceEntry | null; serverUrl: string } {
  const [state, setState] = useState(() => ({
    workspaces: getWorkspaces(),
    active: getActiveWorkspace(),
    serverUrl: getServerUrl(),
  }))
  useEffect(() => {
    const sync = () =>
      setState({
        workspaces: getWorkspaces(),
        active: getActiveWorkspace(),
        serverUrl: getServerUrl(),
      })
    const offWs = onWorkspacesChange(sync)
    const offSrv = onServerChange(sync)
    return () => {
      offWs()
      offSrv()
    }
  }, [])
  return state
}

/**
 * Cleanly isolates client-side state when switching workspaces:
 * 1. Closes the current SSE stream and clears all cached boards/cards/session state.
 * 2. Navigates back to the root route so no board/card ID from Server A leaks to Server B.
 * 3. Reloads instance branding for Server B (resetting to defaults if unavailable).
 * 4. Triggers session load against Server B (if an active server remains).
 */
export async function finishWorkspaceTransition(): Promise<void> {
  const store = useStore.getState()
  store.resetForWorkspaceSwitch()
  go('')
  await loadBrandingClient({ resetOnError: true })
  if (getServerUrl()) {
    await useStore.getState().loadSession()
  }
}

export function WorkspaceAvatar({
  name,
  accent,
  logoUrl,
  size = 'md',
}: {
  name: string
  accent: string
  logoUrl?: string | null
  size?: 'sm' | 'md'
}) {
  const [imgFailed, setImgFailed] = useState(false)
  useEffect(() => {
    setImgFailed(false)
  }, [logoUrl])

  const cls = size === 'sm' ? 'ws-avatar ws-avatar-sm' : 'ws-avatar'
  if (logoUrl && !imgFailed) {
    return (
      <span className={cls} style={{ background: accent }} aria-hidden="true">
        <img src={logoUrl} alt="" onError={() => setImgFailed(true)} />
      </span>
    )
  }
  return (
    <span className={cls} style={{ background: accent }} aria-hidden="true">
      {workspaceInitials(name)}
    </span>
  )
}

/** Compact topbar trigger showing active workspace avatar, name, and chevron (native apps only). */
export function WorkspaceSwitcherButton({ onOpen }: { onOpen: () => void }) {
  const { active, serverUrl } = useWorkspaces()
  if (!isNativeApp() || !serverUrl) return null
  const name = active?.name ?? deriveWorkspaceName(serverUrl)
  const accent = active?.accent ?? workspaceAccentColor(serverUrl)
  return (
    <button
      type="button"
      className="ws-trigger"
      onClick={onOpen}
      aria-haspopup="dialog"
      aria-label={'Switch workspace: ' + name}
      title={name + ' (' + serverHost(serverUrl) + ')'}
    >
      <WorkspaceAvatar name={name} accent={accent} logoUrl={active?.logoUrl} size="sm" />
      <span className="ws-trigger-name">{name}</span>
      <svg className="ws-trigger-chevron" aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 6l4 4 4-4" />
      </svg>
    </button>
  )
}

/** Slack-style opaque Workspaces modal/drawer for one-tap switching, adding, and removing servers. */
export function WorkspaceSwitcherModal({ onClose }: { onClose: () => void }) {
  const { workspaces, serverUrl } = useWorkspaces()
  const [adding, setAdding] = useState(workspaces.length === 0)
  const [address, setAddress] = useState('')
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [addingBusy, setAddingBusy] = useState(false)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  async function handleSelect(ws: WorkspaceEntry) {
    if (ws.id === serverUrl) {
      onClose()
      return
    }
    setBusyId(ws.id)
    setError('')
    try {
      await switchWorkspace(ws.id)
      onClose()
      await finishWorkspaceTransition()
    } finally {
      setBusyId(null)
    }
  }

  async function handleRemove(ws: WorkspaceEntry) {
    setBusyId(ws.id)
    setError('')
    const wasActive = ws.id === serverUrl
    try {
      const { nextActive } = await removeWorkspace(ws.id)
      if (wasActive) {
        onClose()
        await finishWorkspaceTransition()
        if (!nextActive) {
          useStore.getState().resetForWorkspaceSwitch()
        }
      }
    } finally {
      setBusyId(null)
    }
  }

  async function handleAdd(event: FormEvent) {
    event.preventDefault()
    if (!address.trim()) return
    setAddingBusy(true)
    setError('')
    try {
      const res = await addWorkspace(address, { activate: true })
      if (!res.ok) {
        setError(res.message)
        return
      }
      setAddress('')
      setAdding(false)
      onClose()
      await finishWorkspaceTransition()
    } finally {
      setAddingBusy(false)
    }
  }

  return (
    <div className="backdrop" onMouseDown={onClose}>
      <div className="dialog ws-dialog" role="dialog" aria-modal="true" aria-label="Workspaces" onMouseDown={(event) => event.stopPropagation()}>
        <header className="dialog-head">
          <h2>Workspaces</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        <div className="dialog-body ws-body">
          <p className="muted ws-subtitle">
            Each Woodstack server keeps its own isolated data and sign-in session.
          </p>

          {workspaces.length > 0 && (
            <div className="ws-list" role="list">
              {workspaces.map((ws) => {
                const isActive = ws.id === serverUrl
                const isBusy = busyId === ws.id
                return (
                  <div key={ws.id} className={isActive ? 'ws-row ws-row-active' : 'ws-row'} role="listitem">
                    <button
                      type="button"
                      className="ws-row-main"
                      disabled={isBusy || addingBusy}
                      onClick={() => void handleSelect(ws)}
                      aria-current={isActive ? 'true' : undefined}
                    >
                      <WorkspaceAvatar name={ws.name} accent={ws.accent} logoUrl={ws.logoUrl} />
                      <span className="ws-row-meta">
                        <strong className="ws-row-name">{ws.name}</strong>
                        <span className="ws-row-host">{serverHost(ws.url)}</span>
                      </span>
                      {isActive && (
                        <span className="ws-active-check" aria-label="Active workspace" title="Active workspace">
                          <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
                          </svg>
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      className="icon-btn ws-row-remove"
                      disabled={isBusy || addingBusy}
                      aria-label={'Remove ' + ws.name}
                      title={'Remove ' + ws.name}
                      onClick={() => void handleRemove(ws)}
                    >
                      ×
                    </button>
                  </div>
                )
              })}
            </div>
          )}

          {!adding ? (
            <button type="button" className="ws-add-toggle" onClick={() => setAdding(true)}>
              + Add workspace
            </button>
          ) : (
            <form className="ws-add-form" onSubmit={handleAdd}>
              <label className="field">
                <span className="field-label">Server address</span>
                <input
                  name="workspaceUrl"
                  type="url"
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                  placeholder="https://hq.woodstack.ai"
                  autoFocus
                />
              </label>
              {error && (
                <p className="banner bad" role="alert">
                  {error}
                </p>
              )}
              <div className="ws-add-actions">
                <button type="submit" className="primary" disabled={addingBusy || !address.trim()}>
                  {addingBusy ? 'Checking…' : 'Connect'}
                </button>
                {workspaces.length > 0 && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={addingBusy}
                    onClick={() => {
                      setAdding(false)
                      setError('')
                      setAddress('')
                    }}
                  >
                    Cancel
                  </button>
                )}
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  )
}
