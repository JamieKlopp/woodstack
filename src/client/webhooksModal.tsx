import { useEffect, useState, type FormEvent } from 'react'
import type { BoardWebhook, WebhookDelivery, WebhookEventType, WebhookPreset, WebhookSignatureFormat } from '../shared/types'
import { api } from './api'
import { Dialog, Field, messageOf } from './ui'

interface Props {
  boardId: string
  onClose: () => void
}

const ALL_EVENTS: Array<{ value: WebhookEventType; label: string }> = [
  { value: 'card.created', label: 'Card created' },
  { value: 'card.moved', label: 'Card moved' },
  { value: 'card.updated', label: 'Card updated' },
  { value: 'card.completed', label: 'Card completed' },
  { value: 'intake.submitted', label: 'Intake form submitted' },
  { value: 'comment.created', label: 'Comment posted' },
  { value: 'mention.created', label: '@Mention in comment' },
  { value: 'card.assigned', label: 'Card assigned' },
  { value: 'card.unassigned', label: 'Card unassigned' },
]

function hasPersonFilter(events: WebhookEventType[]): boolean {
  return events.includes('mention.created') || events.includes('card.assigned') || events.includes('card.unassigned')
}

function personFilterLabel(events: WebhookEventType[]): string {
  const mentions = events.includes('mention.created')
  const assignments = events.includes('card.assigned') || events.includes('card.unassigned')
  if (mentions && assignments) return 'Only deliver mentions and assignments for'
  if (assignments) return 'Only deliver assignments for'
  return 'Only deliver mentions of'
}

function personFilterAria(events: WebhookEventType[], name: string): string {
  const assignments = events.includes('card.assigned') || events.includes('card.unassigned')
  if (assignments && events.includes('mention.created')) return 'Mention and assignment filter for ' + name
  if (assignments) return 'Assignment filter for ' + name
  return 'Mention filter for ' + name
}

const PRESETS: Array<{ value: WebhookPreset; label: string }> = [
  { value: 'generic', label: 'Generic JSON' },
  { value: 'slack', label: 'Slack Incoming Webhook' },
  { value: 'teams', label: 'Microsoft Teams' },
]

function SignatureOptions() {
  return (
    <>
      <option value="woodstack">Woodstack (default) — x-woodstack-signature</option>
      <option value="stripe">Stripe-style — x-woodstack-stripe-signature</option>
    </>
  )
}

export function WebhooksModal({ boardId, onClose }: Props) {
  const [signatureFormat, setSignatureFormat] = useState<WebhookSignatureFormat>('woodstack')
  const [mentionedUserId, setMentionedUserId] = useState('')
  const [members, setMembers] = useState<Array<{ id: string; displayName: string }>>([])
  const [webhooks, setWebhooks] = useState<BoardWebhook[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [createdSecret, setCreatedSecret] = useState<string | null>(null)
  const [copiedSecret, setCopiedSecret] = useState(false)

  // New webhook form state
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [preset, setPreset] = useState<WebhookPreset>('generic')
  const [events, setEvents] = useState<WebhookEventType[]>(['card.created', 'card.moved', 'card.completed'])
  const [saving, setSaving] = useState(false)

  // Delivery log viewer
  const [openLogId, setOpenLogId] = useState<string | null>(null)
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([])
  const [loadingLog, setLoadingLog] = useState(false)
  const [testingId, setTestingId] = useState<string | null>(null)

  async function reload() {
    setLoading(true)
    setError('')
    try {
      const res = await api<{ webhooks: BoardWebhook[] }>(`api/boards/${boardId}/webhooks`)
      setWebhooks(res.webhooks ?? [])
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void reload()
  }, [boardId])

  useEffect(() => {
    let alive = true
    setMembers([])
    api<{ members: Array<{ id: string; displayName: string }> }>('api/boards/' + encodeURIComponent(boardId) + '/webhooks/mention-members')
      .then((res) => {
        if (alive) setMembers(res.members ?? [])
      })
      .catch(() => {
        // The member filter is optional; creating a webhook still works without the list.
      })
    return () => {
      alive = false
    }
  }, [boardId])

  function toggleEvent(ev: WebhookEventType) {
    setEvents((prev) => (prev.includes(ev) ? prev.filter((e) => e !== ev) : [...prev, ev]))
  }

  async function createWebhook(e: FormEvent) {
    e.preventDefault()
    setSaving(true)
    setError('')
    setNotice('')
    setCreatedSecret(null)
    setCopiedSecret(false)
    try {
      const res = await api<{ webhook: BoardWebhook; secret: string }>(`api/boards/${boardId}/webhooks`, {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          url: url.trim(),
          preset,
          events,
          signatureFormat,
          ...(mentionedUserId && hasPersonFilter(events) ? { mentionedUserId } : {}),
        }),
      })
      setCreatedSecret(res.secret)
      setName('')
      setUrl('')
      setSignatureFormat('woodstack')
      setMentionedUserId('')
      setNotice(`Webhook "${res.webhook.name}" created. Copy its signing secret below — it will not be shown again.`)
      await reload()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setSaving(false)
    }
  }

  async function patchWebhook(wh: BoardWebhook, patch: { signatureFormat?: WebhookSignatureFormat; mentionedUserId?: string | null }) {
    setError('')
    try {
      await api('api/boards/' + boardId + '/webhooks/' + wh.id, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      })
      await reload()
    } catch (err) {
      setError(messageOf(err))
    }
  }

  async function toggleEnabled(wh: BoardWebhook) {
    setError('')
    try {
      await api(`api/boards/${boardId}/webhooks/${wh.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !wh.enabled }),
      })
      await reload()
    } catch (err) {
      setError(messageOf(err))
    }
  }

  async function removeWebhook(wh: BoardWebhook) {
    setError('')
    try {
      await api(`api/boards/${boardId}/webhooks/${wh.id}`, { method: 'DELETE' })
      if (openLogId === wh.id) setOpenLogId(null)
      setNotice(`Deleted webhook "${wh.name}".`)
      await reload()
    } catch (err) {
      setError(messageOf(err))
    }
  }

  async function sendTest(wh: BoardWebhook) {
    setTestingId(wh.id)
    setError('')
    setNotice('')
    try {
      const res = await api<{ delivery: WebhookDelivery }>(`api/boards/${boardId}/webhooks/${wh.id}/test`, {
        method: 'POST',
      })
      const d = res.delivery
      setNotice(
        d.ok
          ? `Test delivered to "${wh.name}" (HTTP ${d.statusCode}, ${d.durationMs}ms).`
          : `Test failed for "${wh.name}": ${d.error || 'HTTP ' + (d.statusCode ?? 'error')}.`,
      )
      await reload()
      if (openLogId === wh.id) await loadDeliveries(wh.id)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setTestingId(null)
    }
  }

  async function loadDeliveries(webhookId: string) {
    if (openLogId === webhookId) {
      setOpenLogId(null)
      return
    }
    setOpenLogId(webhookId)
    setLoadingLog(true)
    try {
      const res = await api<{ deliveries: WebhookDelivery[] }>(
        `api/boards/${boardId}/webhooks/${webhookId}/deliveries?limit=25`,
      )
      setDeliveries(res.deliveries ?? [])
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setLoadingLog(false)
    }
  }

  return (
    <Dialog title="Outbound Webhooks" onClose={onClose} wide>
      <p className="muted">
        Send HMAC-SHA256 signed JSON notifications to Slack, Microsoft Teams, or any public HTTPS endpoint when board events happen.
      </p>

      {error && <p className="banner bad">{error}</p>}
      {notice && <p className="banner">{notice}</p>}

      {createdSecret && (
        <div className="wh-secret-box">
          <div>
            <strong>Signing secret (shown once):</strong>
            <code className="wh-secret-code">{createdSecret}</code>
          </div>
          <button
            type="button"
            className="ghost"
            onClick={() => {
              void navigator.clipboard?.writeText(createdSecret)
              setCopiedSecret(true)
            }}
          >
            {copiedSecret ? 'Copied' : 'Copy secret'}
          </button>
        </div>
      )}

      <form className="wh-form" onSubmit={createWebhook}>
        <h3>Add webhook</h3>
        <div className="wh-form-grid">
          <Field label="Name">
            <input
              required
              placeholder="e.g. Ops Slack Channel"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label="Preset">
            <select value={preset} onChange={(e) => setPreset(e.target.value as WebhookPreset)}>
              {PRESETS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="Endpoint URL (HTTPS only)">
          <input
            required
            type="url"
            placeholder="https://hooks.slack.com/services/..."
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </Field>
        <Field label="Signature format">
          <select value={signatureFormat} onChange={(e) => setSignatureFormat(e.target.value as WebhookSignatureFormat)}>
            <SignatureOptions />
          </select>
        </Field>
        <p className="muted" style={{ fontSize: 12, marginTop: 4 }}>
          {signatureFormat === 'stripe' ? (
            <>
              Sends <code>x-woodstack-stripe-signature: t=&lt;unix seconds&gt;,v1=&lt;hex HMAC-SHA256&gt;</code> alongside the default{' '}
              <code>x-woodstack-signature</code> header.
            </>
          ) : (
            <>
              Sends <code>x-woodstack-signature: sha256=&lt;hex HMAC-SHA256&gt;</code> with <code>x-woodstack-timestamp</code>.
            </>
          )}
        </p>
        {hasPersonFilter(events) && (
          <Field label={personFilterLabel(events)}>
            <select value={mentionedUserId} onChange={(e) => setMentionedUserId(e.target.value)}>
              <option value="">Anyone</option>
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                </option>
              ))}
            </select>
          </Field>
        )}
        <div className="wh-events">
          <span className="field-label">Events</span>
          <div className="wh-event-checks">
            {ALL_EVENTS.map((ev) => (
              <label key={ev.value} className="check">
                <input
                  type="checkbox"
                  checked={events.includes(ev.value)}
                  onChange={() => toggleEvent(ev.value)}
                />
                {ev.label}
              </label>
            ))}
          </div>
        </div>
        <div className="modal-actions">
          <button type="submit" className="primary" disabled={saving || !name.trim() || !url.trim() || events.length === 0}>
            {saving ? 'Adding…' : 'Add webhook'}
          </button>
        </div>
      </form>

      <div className="wh-list-section">
        <h3>Configured webhooks ({webhooks.length})</h3>
        {loading ? (
          <p className="muted">Loading webhooks…</p>
        ) : webhooks.length === 0 ? (
          <p className="muted">No outbound webhooks configured on this board yet.</p>
        ) : (
          <div className="wh-list">
            {webhooks.map((wh) => (
              <div key={wh.id} className="wh-card">
                <div className="wh-card-top">
                  <div>
                    <strong>{wh.name}</strong>{' '}
                    <span className="wh-badge">{wh.preset}</span>{' '}
                    <span className={wh.enabled ? 'wh-badge wh-on' : 'wh-badge wh-off'}>
                      {wh.enabled ? 'Active' : 'Paused'}
                    </span>
                    <div className="muted wh-url">{wh.url}</div>
                    <div className="muted wh-ev-list">Events: {wh.events.join(', ')}</div>
                    <label className="muted wh-ev-list" style={{ display: 'block', marginTop: 4 }}>
                      Signature format{' '}
                      <select
                        aria-label={'Signature format for ' + wh.name}
                        value={wh.signatureFormat ?? 'woodstack'}
                        onChange={(e) => void patchWebhook(wh, { signatureFormat: e.target.value as WebhookSignatureFormat })}
                      >
                        <SignatureOptions />
                      </select>
                    </label>
                    {(hasPersonFilter(wh.events) || wh.mentionedUserId) && (
                      <label className="muted wh-ev-list" style={{ display: 'block', marginTop: 4 }}>
                        {personFilterLabel(wh.events)}{' '}
                        <select
                          aria-label={personFilterAria(wh.events, wh.name)}
                          value={wh.mentionedUserId ?? ''}
                          onChange={(e) => void patchWebhook(wh, { mentionedUserId: e.target.value || null })}
                        >
                          <option value="">Anyone</option>
                          {wh.mentionedUserId && !members.some((m) => m.id === wh.mentionedUserId) && (
                            <option value={wh.mentionedUserId} disabled>Previously selected member (unavailable)</option>
                          )}
                          {members.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.displayName}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                  <div className="wh-actions">
                    <button
                      type="button"
                      className="ghost"
                      disabled={testingId === wh.id}
                      onClick={() => void sendTest(wh)}
                    >
                      {testingId === wh.id ? 'Sending…' : 'Send test'}
                    </button>
                    <button type="button" className="ghost" onClick={() => void loadDeliveries(wh.id)}>
                      {openLogId === wh.id ? 'Hide log' : 'Deliveries'}
                    </button>
                    <button type="button" className="ghost" onClick={() => void toggleEnabled(wh)}>
                      {wh.enabled ? 'Pause' : 'Resume'}
                    </button>
                    <button type="button" className="danger-btn ghost" onClick={() => void removeWebhook(wh)}>
                      Delete
                    </button>
                  </div>
                </div>
                {wh.lastDelivery && (
                  <div className="wh-last-delivery muted">
                    Last delivery: <strong>{wh.lastDelivery.eventType}</strong> —{' '}
                    <span className={wh.lastDelivery.ok ? 'wh-ok-text' : 'wh-fail-text'}>
                      {wh.lastDelivery.ok ? `OK (${wh.lastDelivery.statusCode})` : `Failed (${wh.lastDelivery.error ?? wh.lastDelivery.statusCode})`}
                    </span>{' '}
                    ({wh.lastDelivery.durationMs}ms)
                  </div>
                )}
                {openLogId === wh.id && (
                  <div className="wh-log">
                    {loadingLog ? (
                      <p className="muted">Loading deliveries…</p>
                    ) : deliveries.length === 0 ? (
                      <p className="muted">No deliveries recorded yet.</p>
                    ) : (
                      <table className="wh-log-table">
                        <thead>
                          <tr>
                            <th>Event</th>
                            <th>Status</th>
                            <th>Duration</th>
                            <th>Time</th>
                          </tr>
                        </thead>
                        <tbody>
                          {deliveries.map((d) => (
                            <tr key={d.id}>
                              <td><code>{d.eventType}</code></td>
                              <td className={d.ok ? 'wh-ok-text' : 'wh-fail-text'}>
                                {d.ok ? `OK (${d.statusCode})` : d.error || `HTTP ${d.statusCode ?? 'err'}`}
                              </td>
                              <td>{d.durationMs}ms</td>
                              <td className="muted">{new Date(d.createdAt).toLocaleString()}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  )
}
