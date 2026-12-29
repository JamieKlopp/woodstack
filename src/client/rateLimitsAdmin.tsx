import { useCallback, useEffect, useState } from 'react'
import { api } from './api'
import { messageOf } from './ui'

interface RateLimitConfigView {
  enabled: boolean
  tokenPerMinute: number
  tokenBurst: number
  tokenWritesPerMinute: number
  tokenWriteBurst: number
  sessionPerMinute: number
  workspacePerMinute: number
  workspaceWritesPerMinute: number
  bulkMaxCards: number
  ssePerToken: number
  ssePerWorkspace: number
  webhooksPerBoard: number
}

interface RateLimitSettings {
  enabled: boolean
  defaults: RateLimitConfigView
  overrides: Partial<RateLimitConfigView>
  effective: RateLimitConfigView
  updatedAt: string | null
}

const FIELDS: { key: keyof Omit<RateLimitConfigView, 'enabled'>; label: string }[] = [
  { key: 'tokenPerMinute', label: 'Per agent token: requests per minute' },
  { key: 'tokenBurst', label: 'Per agent token: burst' },
  { key: 'tokenWritesPerMinute', label: 'Per agent token: writes per minute' },
  { key: 'tokenWriteBurst', label: 'Per agent token: write burst' },
  { key: 'sessionPerMinute', label: 'Per human session: requests per minute' },
  { key: 'workspacePerMinute', label: 'Workspace (all agents): requests per minute' },
  { key: 'workspaceWritesPerMinute', label: 'Workspace (all agents): writes per minute' },
  { key: 'bulkMaxCards', label: 'Bulk move/copy: max cards per call' },
  { key: 'ssePerToken', label: 'Live streams: max open per token or session' },
  { key: 'ssePerWorkspace', label: 'Live streams: max open per workspace' },
  { key: 'webhooksPerBoard', label: 'Webhooks: max per board' },
]

/** Admin Console section for per-workspace API/MCP rate limit overrides. */
export function RateLimitsPanel() {
  const [settings, setSettings] = useState<RateLimitSettings | null>(null)
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)

  const apply = useCallback((s: RateLimitSettings) => {
    setSettings(s)
    const d: Record<string, string> = {}
    for (const f of FIELDS) {
      const v = s.overrides[f.key]
      d[f.key] = typeof v === 'number' ? String(v) : ''
    }
    setDraft(d)
  }, [])

  useEffect(() => {
    let alive = true
    api<RateLimitSettings>('api/admin/rate-limits')
      .then((s) => {
        if (alive) apply(s)
      })
      .catch((err) => {
        if (alive) setError(messageOf(err))
      })
    return () => {
      alive = false
    }
  }, [apply])

  const save = async (clear: boolean) => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const overrides: Record<string, number | null> = {}
      for (const f of FIELDS) {
        const raw = (draft[f.key] ?? '').trim()
        if (clear || raw === '') overrides[f.key] = null
        else {
          const n = Number(raw)
          if (!Number.isFinite(n) || n <= 0) throw new Error(f.label + ' must be a positive number')
          overrides[f.key] = Math.floor(n)
        }
      }
      const s = await api<RateLimitSettings>('api/admin/rate-limits', { method: 'PUT', body: JSON.stringify({ overrides }) })
      apply(s)
      setNotice(clear ? 'Rate limits reset to the server defaults.' : 'Rate limits saved. Changes apply immediately.')
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="adm-section adm-rate-limits">
      <h2>API &amp; Agent Rate Limits</h2>
      <p className="muted">
        Throughput limits for the REST API and MCP server. The number of AI agents is unlimited; only how fast they can call is limited.
        Leave a field blank to use the server default. Changes apply without a restart.
      </p>
      {settings && !settings.enabled && <p className="banner">Rate limits are turned off on this server (WOODSTACK_RATE_LIMITS=off).</p>}
      {error && <p className="banner bad">{error}</p>}
      {notice && (
        <p className="banner adm-notice" role="status">
          {notice}
        </p>
      )}
      {settings && (
        <>
          <div className="adm-table-wrap">
            <table className="adm-table">
              <thead>
                <tr>
                  <th>Limit</th>
                  <th>Server default</th>
                  <th>Workspace override</th>
                  <th>Effective</th>
                </tr>
              </thead>
              <tbody>
                {FIELDS.map((f) => (
                  <tr key={f.key}>
                    <td>{f.label}</td>
                    <td>{settings.defaults[f.key]}</td>
                    <td>
                      <input
                        type="number"
                        min={1}
                        aria-label={f.label}
                        placeholder={String(settings.defaults[f.key])}
                        value={draft[f.key] ?? ''}
                        disabled={busy}
                        onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                      />
                    </td>
                    <td>{settings.effective[f.key]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="primary" disabled={busy} onClick={() => void save(false)}>
              Save rate limits
            </button>
            <button type="button" disabled={busy} onClick={() => void save(true)}>
              Reset to defaults
            </button>
          </div>
        </>
      )}
    </section>
  )
}
