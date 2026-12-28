import { useEffect, useState, type FormEvent } from 'react'
import { getBranding } from '../shared/branding'
import { WaypointLogotype } from './logotype'
import { clearServerUrl, getServerUrl, isNativeApp, onServerChange, probeServer, setServerUrl } from './serverUrl'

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

/** "Connect to Waypoint Server" form, shown on first launch and from "Switch server". */
export function ServerConnectForm({ onConnected, onCancel }: { onConnected: () => void; onCancel?: () => void }) {
  const current = getServerUrl()
  const [address, setAddress] = useState(current)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError('')
    const result = await probeServer(address)
    if (!result.ok) {
      setError(result.message)
      setBusy(false)
      return
    }
    try {
      await setServerUrl(address)
      onConnected()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That server address is not valid')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="gate-card server-connect" onSubmit={submit}>
      <h1>Connect to {getBranding().appName} Server</h1>
      <p>Enter the address of your self-hosted {getBranding().appName} server. You can change it later from the sign-in screen or the account menu.</p>
      <label className="field">
        <span className="field-label">Server address</span>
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
          autoFocus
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

/** Small "Connected to … · Switch server" line for the sign-in screen. Renders nothing on the web. */
export function ServerSwitchLink({ onSwitch }: { onSwitch: () => void }) {
  const url = useServerUrl()
  if (!isNativeApp() || !url) return null
  return (
    <p className="server-switch">
      Connected to <strong>{serverHost(url)}</strong>
      {' · '}
      <button type="button" className="link-button" onClick={onSwitch}>
        Switch server
      </button>
    </p>
  )
}

export async function forgetServer(): Promise<void> {
  await clearServerUrl()
}
