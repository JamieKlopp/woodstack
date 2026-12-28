import { useEffect, useState, type FormEvent } from 'react'
import { getBranding } from '../shared/branding'
import { WaypointLogotype } from './logotype'
import { clearServerUrl, getServerUrl, isNativeApp, onServerChange } from './serverUrl'
import { addWorkspace, removeWorkspace, switchWorkspace, type WorkspaceEntry } from './workspaces'
import { finishWorkspaceTransition, useWorkspaces, WorkspaceAvatar } from './workspaceSwitcher'

/** Re-renders when the configured server changes (native apps only). */
export function useServerUrl(): string {
  const [value, setValue] = useState(getServerUrl)
  useEffect(() => onServerChange(() => setValue(getServerUrl())), [])
  return value
}

export function serverHost(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.host + (parsed.pathname === '/' ? '' : parsed.pathname)
  } catch {
    return url
  }
}

/** "Connect to Woodstack Server" form, shown on first launch and when adding/switching servers. */
export function ServerConnectForm({ onConnected, onCancel }: { onConnected: () => void; onCancel?: () => void }) {
  const { workspaces, serverUrl } = useWorkspaces()
  const [address, setAddress] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const result = await addWorkspace(address, { activate: true })
      if (!result.ok) {
        setError(result.message)
        return
      }
      onConnected()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That server address is not valid')
    } finally {
      setBusy(false)
    }
  }

  async function pickSaved(ws: WorkspaceEntry) {
    setBusy(true)
    setError('')
    try {
      await switchWorkspace(ws.id)
      onConnected()
    } finally {
      setBusy(false)
    }
  }

  async function handleRemove(ws: WorkspaceEntry) {
    setBusy(true)
    setError('')
    try {
      await removeWorkspace(ws.id)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="gate-card server-connect" onSubmit={submit}>
      <h1>Connect to {getBranding().appName} Server</h1>
      <p>
        Enter the address of your {getBranding().appName} Cloud or self-hosted server. You can switch between multiple
        workspaces anytime.
      </p>

      {workspaces.length > 0 && (
        <div className="ws-saved-block">
          <span className="field-label">Saved workspaces</span>
          <div className="ws-list" role="list">
            {workspaces.map((ws) => {
              const isActive = ws.id === serverUrl
              return (
                <div key={ws.id} className={isActive ? 'ws-row ws-row-active' : 'ws-row'} role="listitem">
                  <button type="button" className="ws-row-main" disabled={busy} onClick={() => void pickSaved(ws)}>
                    <WorkspaceAvatar name={ws.name} accent={ws.accent} logoUrl={ws.logoUrl} size="sm" />
                    <span className="ws-row-meta">
                      <strong className="ws-row-name">{ws.name}</strong>
                      <span className="ws-row-host">{serverHost(ws.url)}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn ws-row-remove"
                    disabled={busy}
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
        </div>
      )}

      <label className="field">
        <span className="field-label">{workspaces.length > 0 ? 'Add another server' : 'Server address'}</span>
        <input
          name="server"
          type="url"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          placeholder="https://hq.woodstack.ai"
          autoFocus={workspaces.length === 0}
        />
      </label>
      {error && (
        <p className="banner bad" role="alert">
          {error}
        </p>
      )}
      <button className="primary" type="submit" disabled={busy || !address.trim()}>
        {busy ? 'Checking…' : 'Connect'}
      </button>
      {onCancel && (
        <button className="ghost server-connect-cancel" type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      )}
    </form>
  )
}

export function ServerConnectScreen({ onConnected, onCancel }: { onConnected: () => void; onCancel?: () => void }) {
  return (
    <div className="gate">
      <WaypointLogotype variant="stacked" tone="light" className="gate-logotype" />
      <ServerConnectForm onConnected={onConnected} onCancel={onCancel} />
    </div>
  )
}

/**
 * Active workspace bar + quick one-tap saved workspace chips for the sign-in screen.
 * Renders nothing on the web.
 */
export function ServerSwitchLink({ onSwitch }: { onSwitch: () => void }) {
  const { workspaces, active, serverUrl } = useWorkspaces()
  const [busyId, setBusyId] = useState<string | null>(null)
  if (!isNativeApp() || !serverUrl) return null

  const others = workspaces.filter((ws) => ws.id !== serverUrl)

  async function quickSwitch(ws: WorkspaceEntry) {
    setBusyId(ws.id)
    try {
      await switchWorkspace(ws.id)
      await finishWorkspaceTransition()
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="server-switch-wrap">
      <p className="server-switch">
        Connected to <strong>{active?.name ?? serverHost(serverUrl)}</strong>
        {active?.name && active.name !== serverHost(serverUrl) ? <span className="muted"> ({serverHost(serverUrl)})</span> : null}
        {' · '}
        <button type="button" className="link-button" onClick={onSwitch}>
          Switch workspace
        </button>
      </p>
      {others.length > 0 && (
        <div className="ws-saved-chips" aria-label="Other saved workspaces">
          {others.map((ws) => (
            <button
              key={ws.id}
              type="button"
              className="ws-chip"
              disabled={busyId !== null}
              onClick={() => void quickSwitch(ws)}
              title={'Switch to ' + ws.name + ' (' + serverHost(ws.url) + ')'}
            >
              <WorkspaceAvatar name={ws.name} accent={ws.accent} logoUrl={ws.logoUrl} size="sm" />
              <span>{ws.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export async function forgetServer(): Promise<void> {
  await clearServerUrl()
}
