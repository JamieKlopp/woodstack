import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  SSO_PRESETS,
  composePresetIssuer,
  getSsoPreset,
  normalizeOidcPreset,
  parseAllowedDomainsInput,
  type OidcPreset,
  type OktaAuthServerMode,
  type SsoDefaultRole,
} from '../shared/ssoPresets'
import { api } from './api'
import { Field, messageOf } from './ui'

interface AdminSsoConfig {
  ssoFeatureEnabled: boolean
  featureGateActive: boolean
  enabled: boolean
  preset: OidcPreset
  providerPreset: OidcPreset
  displayName: string
  issuer: string
  issuerUrl: string
  tenantHint: string
  oktaAuthServer: OktaAuthServerMode
  clientId: string
  hasClientSecret: boolean
  scopes: string
  allowedDomains: string[]
  jitProvisioning: boolean
  autoProvision: boolean
  defaultRole: SsoDefaultRole
  enforceSso: boolean
  callbackUrl: string
  lastVerifiedAt: string | null
  updatedAt: string | null
  updatedBy: string | null
}

interface DiscoveryTestResult {
  ok: boolean
  issuer?: string
  authorizationEndpoint?: string
  tokenEndpoint?: string
  jwksUri?: string
  supportsS256?: boolean
  scopesSupported?: string[]
  error?: string
}

/** Crisp provider SVG marks used on both Admin preset cards and the Login screen SSO button. */
export function SsoProviderIcon({ preset, size = 18 }: { preset: OidcPreset | 'entra' | string; size?: number }) {
  const norm = normalizeOidcPreset(preset) ?? 'custom'
  if (norm === 'google') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="sso-provider-icon">
        <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65z" />
        <path fill="#34A853" d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3a7.17 7.17 0 0 1-10.67-3.77H1.39v3.09A12 12 0 0 0 12 24z" />
        <path fill="#FBBC05" d="M5.39 14.32a7.21 7.21 0 0 1 0-4.64V6.59H1.39a12 12 0 0 0 0 10.82l4-3.09z" />
        <path fill="#EA4335" d="M12 4.75c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.39 6.59l4 3.09A7.17 7.17 0 0 1 12 4.75z" />
      </svg>
    )
  }
  if (norm === 'microsoft') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="sso-provider-icon">
        <rect x="2" y="2" width="9.5" height="9.5" fill="#F25022" />
        <rect x="12.5" y="2" width="9.5" height="9.5" fill="#7FBA00" />
        <rect x="2" y="12.5" width="9.5" height="9.5" fill="#00A4EF" />
        <rect x="12.5" y="12.5" width="9.5" height="9.5" fill="#FFB900" />
      </svg>
    )
  }
  if (norm === 'okta') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="sso-provider-icon">
        <circle cx="12" cy="12" r="10" fill="none" stroke="#007DC1" strokeWidth="4.2" />
      </svg>
    )
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="sso-provider-icon">
      <rect x="3" y="11" width="18" height="10" rx="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  )
}

export function SsoAdminPanel({ onChanged }: { onChanged?: () => void }) {
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [copiedUri, setCopiedUri] = useState(false)

  // Server metadata
  const [featureGateActive, setFeatureGateActive] = useState(false)
  const [callbackUrl, setCallbackUrl] = useState('')
  const [hasClientSecret, setHasClientSecret] = useState(false)
  const [lastVerifiedAt, setLastVerifiedAt] = useState<string | null>(null)

  // Form state
  const [preset, setPreset] = useState<OidcPreset>('google')
  const [enabled, setEnabled] = useState(false)
  const [displayName, setDisplayName] = useState('Google')
  const [tenantHint, setTenantHint] = useState('')
  const [oktaAuthServer, setOktaAuthServer] = useState<OktaAuthServerMode>('default')
  const [issuerUrl, setIssuerUrl] = useState('https://accounts.google.com')
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [clearSecret, setClearSecret] = useState(false)
  const [scopes, setScopes] = useState('openid email profile')
  const [allowedDomainsText, setAllowedDomainsText] = useState('')
  const [autoProvision, setAutoProvision] = useState(false)
  const [defaultRole, setDefaultRole] = useState<SsoDefaultRole>('member')
  const [enforceSso, setEnforceSso] = useState(false)

  // Live discovery check result
  const [discovery, setDiscovery] = useState<DiscoveryTestResult | null>(null)

  const applyConfig = useCallback((cfg: AdminSsoConfig) => {
    const normPreset = normalizeOidcPreset(cfg.providerPreset ?? cfg.preset) ?? 'custom'
    setFeatureGateActive(Boolean(cfg.featureGateActive ?? cfg.ssoFeatureEnabled))
    setCallbackUrl(cfg.callbackUrl || `${window.location.origin}/api/auth/oidc/callback`)
    setHasClientSecret(Boolean(cfg.hasClientSecret))
    setLastVerifiedAt(cfg.lastVerifiedAt ?? null)
    setPreset(normPreset)
    setEnabled(Boolean(cfg.enabled))
    setDisplayName(cfg.displayName || getSsoPreset(normPreset).defaultDisplayName)
    setTenantHint(cfg.tenantHint ?? '')
    setOktaAuthServer(cfg.oktaAuthServer === 'org' ? 'org' : 'default')
    setIssuerUrl(cfg.issuerUrl || cfg.issuer || getSsoPreset(normPreset).defaultIssuer)
    setClientId(cfg.clientId ?? '')
    setClientSecret('')
    setClearSecret(false)
    setScopes(cfg.scopes || 'openid email profile')
    setAllowedDomainsText(Array.isArray(cfg.allowedDomains) ? cfg.allowedDomains.join(', ') : '')
    setAutoProvision(Boolean(cfg.autoProvision ?? cfg.jitProvisioning))
    setDefaultRole(cfg.defaultRole === 'viewer' ? 'viewer' : 'member')
    setEnforceSso(Boolean(cfg.enforceSso))
  }, [])

  const load = useCallback(async () => {
    try {
      const cfg = await api<AdminSsoConfig>('api/admin/sso')
      applyConfig(cfg)
      setError('')
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setLoading(false)
    }
  }, [applyConfig])

  useEffect(() => {
    void load()
  }, [load])

  const selectPreset = useCallback(
    (nextPreset: OidcPreset) => {
      const def = getSsoPreset(nextPreset)
      const prevDef = getSsoPreset(preset)
      setPreset(nextPreset)
      setDiscovery(null)
      setNotice('')
      // Replace display name if it still matches a preset default or is empty
      if (!displayName.trim() || displayName.trim() === prevDef.defaultDisplayName || displayName.trim() === prevDef.label) {
        setDisplayName(def.defaultDisplayName)
      }
      if (!scopes.trim()) setScopes(def.defaultScopes)
      if (nextPreset === 'google') {
        setIssuerUrl(def.defaultIssuer)
      } else if (nextPreset === 'microsoft') {
        const composed = composePresetIssuer('microsoft', { tenantHint })
        if (composed) setIssuerUrl(composed)
        else if (issuerUrl === prevDef.defaultIssuer) setIssuerUrl('')
      } else if (nextPreset === 'okta') {
        const composed = composePresetIssuer('okta', { oktaDomain: tenantHint, oktaAuthServer })
        if (composed) setIssuerUrl(composed)
        else if (issuerUrl === prevDef.defaultIssuer) setIssuerUrl('')
      } else if (issuerUrl === prevDef.defaultIssuer) {
        setIssuerUrl('')
      }
    },
    [preset, displayName, scopes, tenantHint, oktaAuthServer, issuerUrl],
  )

  const onTenantHintChange = useCallback(
    (val: string) => {
      setTenantHint(val)
      setDiscovery(null)
      if (preset === 'microsoft') {
        const composed = composePresetIssuer('microsoft', { tenantHint: val })
        setIssuerUrl(composed)
      } else if (preset === 'okta') {
        const composed = composePresetIssuer('okta', { oktaDomain: val, oktaAuthServer })
        setIssuerUrl(composed)
      }
    },
    [preset, oktaAuthServer],
  )

  const onOktaServerModeChange = useCallback(
    (mode: OktaAuthServerMode) => {
      setOktaAuthServer(mode)
      setDiscovery(null)
      if (preset === 'okta') {
        const composed = composePresetIssuer('okta', { oktaDomain: tenantHint, oktaAuthServer: mode })
        if (composed) setIssuerUrl(composed)
      }
    },
    [preset, tenantHint],
  )

  const copyCallback = useCallback(async () => {
    const uri = callbackUrl || `${window.location.origin}/api/auth/oidc/callback`
    try {
      await navigator.clipboard.writeText(uri)
      setCopiedUri(true)
      window.setTimeout(() => setCopiedUri(false), 2000)
    } catch {
      /* clipboard blocked in headless context */
    }
  }, [callbackUrl])

  const runDiscoveryTest = useCallback(async () => {
    setTesting(true)
    setError('')
    setNotice('')
    setDiscovery(null)
    try {
      const res = await api<DiscoveryTestResult>('api/admin/sso/test', {
        method: 'POST',
        body: JSON.stringify({
          preset,
          issuerUrl: issuerUrl.trim(),
          tenantHint: tenantHint.trim(),
          oktaAuthServer,
        }),
      })
      setDiscovery(res)
      if (res.ok) setLastVerifiedAt(new Date().toISOString())
    } catch (err) {
      setDiscovery({ ok: false, error: messageOf(err) })
    } finally {
      setTesting(false)
    }
  }, [preset, issuerUrl, tenantHint, oktaAuthServer])

  const save = useCallback(
    async (event: FormEvent) => {
      event.preventDefault()
      setSaving(true)
      setError('')
      setNotice('')
      try {
        const payload: Record<string, unknown> = {
          enabled,
          providerPreset: preset,
          preset,
          displayName: displayName.trim() || getSsoPreset(preset).defaultDisplayName,
          issuerUrl: issuerUrl.trim(),
          issuer: issuerUrl.trim(),
          tenantHint: tenantHint.trim(),
          oktaAuthServer,
          clientId: clientId.trim(),
          scopes: scopes.trim() || 'openid email profile',
          allowedDomains: parseAllowedDomainsInput(allowedDomainsText),
          autoProvision,
          jitProvisioning: autoProvision,
          defaultRole,
          enforceSso: enabled && featureGateActive ? enforceSso : false,
        }
        if (clearSecret) {
          payload.clearClientSecret = true
        } else if (clientSecret.trim()) {
          payload.clientSecret = clientSecret.trim()
        }
        const saved = await api<AdminSsoConfig>('api/admin/sso', {
          method: 'PUT',
          body: JSON.stringify(payload),
        })
        applyConfig(saved)
        setNotice(saved.enabled ? `Saved ${saved.displayName} Single Sign-On settings.` : 'Saved SSO configuration (currently disabled).')
        onChanged?.()
      } catch (err) {
        setError(messageOf(err))
      } finally {
        setSaving(false)
      }
    },
    [
      enabled,
      preset,
      displayName,
      issuerUrl,
      tenantHint,
      oktaAuthServer,
      clientId,
      clientSecret,
      clearSecret,
      scopes,
      allowedDomainsText,
      autoProvision,
      defaultRole,
      enforceSso,
      featureGateActive,
      applyConfig,
      onChanged,
    ],
  )

  const resetSso = useCallback(async () => {
    setClearing(true)
    setError('')
    setNotice('')
    try {
      const fresh = await api<AdminSsoConfig>('api/admin/sso', { method: 'DELETE' })
      applyConfig(fresh)
      setDiscovery(null)
      setConfirmClear(false)
      setNotice('Single Sign-On configuration disabled and cleared.')
      onChanged?.()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setClearing(false)
    }
  }, [applyConfig, onChanged])

  const activePresetDef = getSsoPreset(preset)
  const displayCallbackUrl = callbackUrl || `${window.location.origin}/api/auth/oidc/callback`

  return (
    <section className="adm-sso-panel" aria-label="Single Sign-On (OIDC)">
      <div className="adm-sso-head">
        <div>
          <h2>Single Sign-On (OIDC)</h2>
          <p className="muted">
            Connect Google Workspace, Microsoft Entra ID, Okta, or any OpenID Connect provider with Authorization Code + PKCE (S256).
          </p>
        </div>
        <div className="adm-sso-badges">
          <span className={`adm-badge ${enabled && featureGateActive ? 'status-active' : 'status-suspended'}`}>
            {enabled && featureGateActive ? 'SSO Active' : enabled ? 'Configured (Gate Off)' : 'Disabled'}
          </span>
        </div>
      </div>

      {!loading && !featureGateActive && (
        <div className="adm-sso-gate-notice" role="status">
          <strong>Server SSO flag is currently off:</strong> You can configure presets and run live OIDC discovery checks now.
          Set <code>WOODSTACK_SSO_ENABLED=true</code> in your server environment to show the SSO button on the sign-in screen.
        </div>
      )}

      {error && <p className="banner bad">{error}</p>}
      {notice && (
        <p className="banner adm-notice" role="status">
          {notice}{' '}
          <button type="button" className="text-btn" onClick={() => setNotice('')}>
            Dismiss
          </button>
        </p>
      )}

      {loading ? (
        <p className="muted">Loading Single Sign-On settings…</p>
      ) : (
        <form className="adm-sso-form" onSubmit={save}>
          {/* 1. One-click Provider Preset Cards */}
          <div className="adm-sso-presets" role="radiogroup" aria-label="Identity provider preset">
            {SSO_PRESETS.map((p) => {
              const selected = preset === p.id
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`adm-sso-preset-card${selected ? ' is-selected' : ''}`}
                  onClick={() => selectPreset(p.id)}
                >
                  <div className="adm-sso-preset-top">
                    <SsoProviderIcon preset={p.id} size={20} />
                    <strong>{p.label}</strong>
                  </div>
                  <span className="adm-sso-preset-desc">{p.description}</span>
                </button>
              )
            })}
          </div>

          {/* 2. Copyable Callback / Redirect URI */}
          <div className="adm-sso-callback-box">
            <div>
              <span className="field-label">Authorized Redirect / Callback URI</span>
              <code className="adm-sso-callback-uri">{displayCallbackUrl}</code>
            </div>
            <button type="button" onClick={() => void copyCallback()}>
              {copiedUri ? 'Copied!' : 'Copy URI'}
            </button>
          </div>

          {/* 3. Setup Hints for selected preset */}
          <details className="adm-sso-setup-hints">
            <summary>{activePresetDef.setupTitle}</summary>
            <ol>
              {activePresetDef.setupSteps.map((step, idx) => (
                <li key={idx}>{step}</li>
              ))}
            </ol>
          </details>

          {/* 4. Configuration Fields */}
          <div className="adm-sso-toggles">
            <label className="row adm-sso-toggle-row">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              <span>
                <strong>Enable OIDC Single Sign-On</strong> for this workspace
              </span>
            </label>
          </div>

          <div className="adm-grid">
            <Field label="Button display name">
              <input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={activePresetDef.defaultDisplayName}
                maxLength={80}
              />
            </Field>

            {activePresetDef.tenantField && (
              <Field label={activePresetDef.tenantField.label}>
                <input
                  value={tenantHint}
                  onChange={(e) => onTenantHintChange(e.target.value)}
                  placeholder={activePresetDef.tenantField.placeholder}
                  maxLength={200}
                />
              </Field>
            )}

            {preset === 'okta' && (
              <Field label="Okta authorization server">
                <select value={oktaAuthServer} onChange={(e) => onOktaServerModeChange(e.target.value as OktaAuthServerMode)}>
                  <option value="default">Default custom server (/oauth2/default)</option>
                  <option value="org">Org authorization server (base domain)</option>
                </select>
              </Field>
            )}

            <Field label="Issuer URL (HTTPS)">
              <input
                value={issuerUrl}
                onChange={(e) => {
                  setIssuerUrl(e.target.value)
                  setDiscovery(null)
                }}
                placeholder={activePresetDef.issuerTemplate}
                readOnly={preset === 'google'}
                maxLength={500}
              />
            </Field>

            <Field label="Client ID">
              <input
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="OAuth 2.0 / OIDC Client ID"
                autoComplete="off"
                maxLength={256}
              />
            </Field>

            <Field label="Client Secret">
              <div className="adm-sso-secret-row">
                <input
                  type="password"
                  value={clientSecret}
                  onChange={(e) => {
                    setClientSecret(e.target.value)
                    if (clearSecret) setClearSecret(false)
                  }}
                  placeholder={
                    hasClientSecret && !clearSecret
                      ? 'Saved (leave blank to keep existing)'
                      : 'Optional for public PKCE clients; required for confidential clients'
                  }
                  autoComplete="new-password"
                  maxLength={2048}
                />
                {hasClientSecret && !clearSecret && (
                  <button type="button" className="ghost" onClick={() => setClearSecret(true)}>
                    Clear
                  </button>
                )}
              </div>
              {clearSecret && <span className="muted adm-sso-hint">Saved secret will be removed when you click Save.</span>}
            </Field>

            <Field label="Scopes">
              <input
                value={scopes}
                onChange={(e) => setScopes(e.target.value)}
                placeholder="openid email profile"
                maxLength={300}
              />
            </Field>

            <Field label="Allowed email domains (optional)">
              <input
                value={allowedDomainsText}
                onChange={(e) => setAllowedDomainsText(e.target.value)}
                placeholder="acme.com, subsidiary.com (leave blank to allow any)"
                maxLength={500}
              />
            </Field>

            <Field label="Auto-provision default role">
              <select
                value={defaultRole}
                onChange={(e) => setDefaultRole(e.target.value as SsoDefaultRole)}
                disabled={!autoProvision}
              >
                <option value="member">Member (standard board access)</option>
                <option value="viewer">Viewer (read-only by default)</option>
              </select>
            </Field>
          </div>

          <div className="adm-sso-toggles">
            <label className="row adm-sso-toggle-row">
              <input type="checkbox" checked={autoProvision} onChange={(e) => setAutoProvision(e.target.checked)} />
              <span>
                <strong>Auto-provision new users (JIT)</strong> when a verified SSO email signs in for the first time
              </span>
            </label>

            <label className="row adm-sso-toggle-row">
              <input
                type="checkbox"
                checked={enforceSso}
                disabled={!enabled || !featureGateActive}
                onChange={(e) => setEnforceSso(e.target.checked)}
              />
              <span>
                <strong>Enforce SSO-only sign-in</strong> for non-admin members (Workspace Admins keep break-glass password sign-in)
              </span>
            </label>
          </div>

          {/* 5. Live Discovery Verification Result */}
          {discovery && (
            <div className={`adm-sso-discovery ${discovery.ok ? 'is-ok' : 'is-bad'}`} role="status">
              <div className="adm-sso-discovery-head">
                <strong>{discovery.ok ? '✓ OIDC Discovery verified' : '✕ OIDC Discovery failed'}</strong>
                {discovery.ok && (
                  <span className={`adm-badge ${discovery.supportsS256 ? 'status-active' : 'status-suspended'}`}>
                    PKCE S256: {discovery.supportsS256 ? 'Supported' : 'Not advertised'}
                  </span>
                )}
              </div>
              {discovery.ok ? (
                <dl className="adm-sso-discovery-meta">
                  <dt>Issuer</dt>
                  <dd><code>{discovery.issuer}</code></dd>
                  <dt>Authorization</dt>
                  <dd><code>{discovery.authorizationEndpoint}</code></dd>
                  <dt>Token</dt>
                  <dd><code>{discovery.tokenEndpoint}</code></dd>
                  <dt>JWKS</dt>
                  <dd><code>{discovery.jwksUri}</code></dd>
                </dl>
              ) : (
                <p className="adm-sso-discovery-err">{discovery.error}</p>
              )}
            </div>
          )}

          {/* 6. Actions */}
          <div className="adm-sso-actions">
            <div className="row" style={{ gap: 8 }}>
              <button type="submit" className="primary" disabled={saving}>
                {saving ? 'Saving…' : 'Save SSO settings'}
              </button>
              <button type="button" onClick={() => void runDiscoveryTest()} disabled={testing || !issuerUrl.trim()}>
                {testing ? 'Testing discovery…' : 'Test Discovery'}
              </button>
            </div>

            <div className="row" style={{ gap: 8 }}>
              {lastVerifiedAt && (
                <span className="muted adm-sso-verified-at">
                  Last verified {new Date(lastVerifiedAt).toLocaleString()}
                </span>
              )}
              {!confirmClear ? (
                <button type="button" className="ghost" onClick={() => setConfirmClear(true)} disabled={clearing}>
                  Reset SSO
                </button>
              ) : (
                <>
                  <button type="button" className="danger" onClick={() => void resetSso()} disabled={clearing}>
                    {clearing ? 'Resetting…' : 'Confirm reset'}
                  </button>
                  <button type="button" className="ghost" onClick={() => setConfirmClear(false)} disabled={clearing}>
                    Cancel
                  </button>
                </>
              )}
            </div>
          </div>
        </form>
      )}
    </section>
  )
}
