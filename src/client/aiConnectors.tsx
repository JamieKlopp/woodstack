import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api } from './api'
import { shareOrigin } from './serverUrl'
import { basePath } from './api'
import { Dialog, messageOf } from './ui'
import { ByoaiProviderPanel } from './byoaiPanel'

interface TokenInfo {
  id: string
  memberId: string
  name: string
  prefix: string
  scopes: ('read' | 'write')[]
  lastUsedAt: string | null
  expiresAt: string | null
  revokedAt: string | null
  createdAt: string
}

function serverBase(): string {
  const origin = shareOrigin() || (typeof location !== 'undefined' ? location.origin : '')
  const base = basePath()
  return (origin + (base === '/' ? '' : base.replace(/\/$/, ''))).replace(/\/$/, '')
}

function fmt(iso: string | null): string {
  if (!iso) return 'Never'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}

function CopyField({ label, value, hint }: { label: string; value: string; hint?: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="ai-copy">
      <div className="ai-copy-head">
        <strong>{label}</strong>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(value).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      {hint && <div className="muted ai-hint">{hint}</div>}
      <pre className="ai-snippet">{value}</pre>
    </div>
  )
}

export function AiConnectorsDialog({ onClose, isAdmin = false }: { onClose: () => void; isAdmin?: boolean }) {
  const [tokens, setTokens] = useState<TokenInfo[]>([])
  const [name, setName] = useState('')
  const [access, setAccess] = useState<'read' | 'write'>('read')
  const [expires, setExpires] = useState('')
  const [created, setCreated] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const base = serverBase()
  const [tab, setTab] = useState<'agents' | 'byoai'>('agents')
  const shown = created ?? 'wp_live_YOUR_TOKEN'

  const load = useCallback(async () => {
    try {
      const res = await api<{ tokens: TokenInfo[] }>('api/tokens')
      setTokens(res.tokens)
    } catch (err) {
      setError(messageOf(err))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const create = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const body: Record<string, unknown> = { name: name.trim() || 'AI agent', scopes: access === 'write' ? ['read', 'write'] : ['read'] }
      if (expires) body.expiresInDays = Number(expires)
      const res = await api<{ token: string }>('api/tokens', { method: 'POST', body: JSON.stringify(body) })
      setCreated(res.token)
      setName('')
      await load()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (id: string) => {
    setError(null)
    try {
      await api('api/tokens/' + encodeURIComponent(id), { method: 'DELETE' })
      await load()
    } catch (err) {
      setError(messageOf(err))
    }
  }

  const remoteConfig = JSON.stringify(
    { mcpServers: { woodstack: { url: base + '/mcp', headers: { Authorization: 'Bearer ' + shown } } } },
    null,
    2,
  )
  const stdioConfig = JSON.stringify(
    {
      mcpServers: {
        woodstack: {
          command: 'npx',
          args: ['-y', 'woodstack-mcp'],
          env: { WAYPOINT_URL: base, WAYPOINT_API_TOKEN: shown },
        },
      },
    },
    null,
    2,
  )

  return (
    <Dialog title="AI Connectors" onClose={onClose} wide>
      {isAdmin && (
        <div className="ai-tabs" role="tablist" aria-label="AI Connectors sections">
          <button type="button" role="tab" aria-selected={tab === 'agents'} className={tab === 'agents' ? 'ai-tab on' : 'ai-tab'} onClick={() => setTab('agents')}>
            AI agents
          </button>
          <button type="button" role="tab" aria-selected={tab === 'byoai'} className={tab === 'byoai' ? 'ai-tab on' : 'ai-tab'} onClick={() => setTab('byoai')}>
            BYOAI Provider
          </button>
        </div>
      )}
      {isAdmin && tab === 'byoai' ? (
        <ByoaiProviderPanel />
      ) : (
      <div className="ai-connectors">
        <p className="muted">
          Connect AI agents such as Grok Bot, Gemini, Meta Muse, Claude, ChatGPT, and Cursor to this Woodstack server. Create a scoped API
          token, then paste one of the connection snippets below into your agent.
        </p>

        <section>
          <h3>API tokens</h3>
          <form className="ai-token-form" onSubmit={(e) => void create(e)}>
            <label className="field">
              <span className="field-label">Token name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Claude Desktop" maxLength={80} />
            </label>
            <label className="field">
              <span className="field-label">Access</span>
              <select value={access} onChange={(e) => setAccess(e.target.value === 'write' ? 'write' : 'read')}>
                <option value="read">Read only</option>
                <option value="write">Read + write</option>
              </select>
            </label>
            <label className="field">
              <span className="field-label">Expires</span>
              <select value={expires} onChange={(e) => setExpires(e.target.value)}>
                <option value="">Never</option>
                <option value="30">In 30 days</option>
                <option value="90">In 90 days</option>
                <option value="365">In 1 year</option>
              </select>
            </label>
            <button type="submit" className="primary" disabled={busy}>
              Create token
            </button>
          </form>
          {error && (
            <p className="ai-error" role="alert">
              {error}
            </p>
          )}
          {created && (
            <div className="ai-created" role="status">
              <p>
                <strong>Copy this token now.</strong> For security, it is shown only once.
              </p>
              <CopyField label="New API token" value={created} />
              <button type="button" onClick={() => setCreated(null)}>
                Done
              </button>
            </div>
          )}
          {tokens.length === 0 ? (
            <p className="muted">No API tokens yet.</p>
          ) : (
            <table className="ai-token-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Token</th>
                  <th>Access</th>
                  <th>Last used</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {tokens.map((t) => {
                  const expired = !!t.expiresAt && Date.parse(t.expiresAt) <= Date.now()
                  const status = t.revokedAt ? 'Revoked' : expired ? 'Expired' : 'Active'
                  return (
                    <tr key={t.id} className={t.revokedAt ? 'ai-revoked' : undefined}>
                      <td>{t.name}</td>
                      <td>
                        <code>{t.prefix}…</code>
                      </td>
                      <td>{t.scopes.includes('write') ? 'Read + write' : 'Read only'}</td>
                      <td>{fmt(t.lastUsedAt)}</td>
                      <td>{status}</td>
                      <td>
                        {!t.revokedAt && (
                          <button type="button" onClick={() => void revoke(t.id)}>
                            Revoke
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </section>

        <section>
          <h3>Connection details</h3>
          {!created && <p className="muted">Replace wp_live_YOUR_TOKEN with a token you created above.</p>}
          <CopyField
            label="Remote MCP URL"
            hint="For Grok Bot, Cursor, Claude, Gemini, and Meta Muse. Send the token as an Authorization: Bearer header."
            value={base + '/mcp'}
          />
          <CopyField label="Authorization header" value={'Authorization: Bearer ' + shown} />
          <CopyField
            label="OpenAPI spec URL"
            hint="For Gemini, Meta Muse, ChatGPT Actions, Zapier, Make, and n8n. Use Bearer authentication with your token."
            value={base + '/api/openapi.json'}
          />
          <CopyField label="Remote MCP config" value={remoteConfig} />
          <CopyField
            label="Stdio MCP config"
            hint="For desktop agents that launch a local MCP server (Claude Desktop, Cursor, Gemini CLI). From a cloned repo, use node /path/to/woodstack/bin/woodstack-mcp.mjs instead of npx."
            value={stdioConfig}
          />
        </section>
      </div>
      )}
    </Dialog>
  )
}
