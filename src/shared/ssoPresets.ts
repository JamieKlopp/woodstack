/**
 * Shared OIDC Single Sign-On provider presets & issuer URL helpers.
 * Used by both server (config validation, discovery) and client (Admin SSO UI, Login button).
 */

export type OidcPreset = 'google' | 'microsoft' | 'okta' | 'custom'
export type OidcPresetInput = OidcPreset | 'entra'
export type SsoDefaultRole = 'member' | 'viewer'
export type OktaAuthServerMode = 'default' | 'org'

export interface SsoPresetDefinition {
  id: OidcPreset
  label: string
  shortLabel: string
  defaultDisplayName: string
  buttonLabel: string
  description: string
  defaultIssuer: string
  issuerTemplate: string
  defaultScopes: string
  setupTitle: string
  setupSteps: string[]
  tenantField?: {
    label: string
    placeholder: string
    hint: string
  }
}

export const SSO_PRESETS: readonly SsoPresetDefinition[] = [
  {
    id: 'google',
    label: 'Google',
    shortLabel: 'Google',
    defaultDisplayName: 'Google',
    buttonLabel: 'Sign in with Google',
    description: 'Google Workspace or personal Google accounts via OpenID Connect.',
    defaultIssuer: 'https://accounts.google.com',
    issuerTemplate: 'https://accounts.google.com',
    defaultScopes: 'openid email profile',
    setupTitle: 'Google Cloud Console setup',
    setupSteps: [
      'Open Google Cloud Console → APIs & Services → Credentials → Create OAuth client ID (Web application).',
      'Add the Callback URL below under Authorized redirect URIs.',
      'Copy the Client ID and Client Secret into this form, then click Test Discovery.',
    ],
  },
  {
    id: 'microsoft',
    label: 'Microsoft Entra ID',
    shortLabel: 'Microsoft',
    defaultDisplayName: 'Microsoft',
    buttonLabel: 'Sign in with Microsoft',
    description: 'Microsoft Entra ID (Azure AD) single-tenant or multi-tenant work accounts.',
    defaultIssuer: '',
    issuerTemplate: 'https://login.microsoftonline.com/{tenantId}/v2.0',
    defaultScopes: 'openid email profile',
    setupTitle: 'Microsoft Entra ID setup',
    setupSteps: [
      'Open Entra admin center → App registrations → New registration.',
      'Add a Web platform Redirect URI using the Callback URL below.',
      'Copy the Application (client) ID, create a Client Secret under Certificates & secrets, and enter your Tenant ID (or "common" / "organizations").',
    ],
    tenantField: {
      label: 'Tenant ID or domain',
      placeholder: 'e.g. your-tenant-guid, contoso.com, organizations, or common',
      hint: 'Used to compose https://login.microsoftonline.com/{tenantId}/v2.0',
    },
  },
  {
    id: 'okta',
    label: 'Okta',
    shortLabel: 'Okta',
    defaultDisplayName: 'Okta',
    buttonLabel: 'Sign in with Okta',
    description: 'Okta Workforce Identity via OIDC Web Application.',
    defaultIssuer: '',
    issuerTemplate: 'https://{oktaDomain}/oauth2/default',
    defaultScopes: 'openid email profile',
    setupTitle: 'Okta Admin setup',
    setupSteps: [
      'Open Okta Admin → Applications → Create App Integration → OIDC - OpenID Connect → Web Application.',
      'Add the Callback URL below as a Sign-in redirect URI.',
      'Enter your Okta domain (e.g. acme.okta.com) and paste the Client ID and Client Secret.',
    ],
    tenantField: {
      label: 'Okta domain',
      placeholder: 'e.g. acme.okta.com',
      hint: 'Used to compose https://{oktaDomain}/oauth2/default (or org authorization server)',
    },
  },
  {
    id: 'custom',
    label: 'Custom OIDC',
    shortLabel: 'Single Sign-On',
    defaultDisplayName: 'Single Sign-On',
    buttonLabel: 'Sign in with Single Sign-On',
    description: 'Any standard OpenID Connect provider with Discovery & PKCE S256 (Auth0, Keycloak, OneLogin, etc.).',
    defaultIssuer: '',
    issuerTemplate: 'https://idp.example.com',
    defaultScopes: 'openid email profile',
    setupTitle: 'Custom OIDC provider setup',
    setupSteps: [
      'Create an OIDC Web / Confidential client in your identity provider with Authorization Code + PKCE (S256).',
      'Register the Callback URL below as an allowed Redirect URI.',
      'Enter the provider Issuer URL (base URL serving /.well-known/openid-configuration), Client ID, and Client Secret.',
    ],
  },
] as const

export const SSO_PRESET_MAP: Record<OidcPreset, SsoPresetDefinition> = {
  google: SSO_PRESETS[0],
  microsoft: SSO_PRESETS[1],
  okta: SSO_PRESETS[2],
  custom: SSO_PRESETS[3],
}

export function normalizeOidcPreset(raw: unknown): OidcPreset | null {
  if (typeof raw !== 'string') return null
  const lower = raw.trim().toLowerCase()
  if (lower === 'entra' || lower === 'microsoft') return 'microsoft'
  if (lower === 'google' || lower === 'okta' || lower === 'custom') return lower
  return null
}

export function getSsoPreset(preset: OidcPresetInput | string | null | undefined): SsoPresetDefinition {
  const normalized = normalizeOidcPreset(preset) ?? 'custom'
  return SSO_PRESET_MAP[normalized]
}

export function getSsoButtonLabel(preset: OidcPresetInput | string, displayName?: string | null): string {
  const trimmed = (displayName ?? '').trim()
  if (trimmed) {
    if (/^sign in with /i.test(trimmed)) return trimmed
    return `Sign in with ${trimmed}`
  }
  return getSsoPreset(preset).buttonLabel
}

/** Normalize an Okta domain input like "https://acme.okta.com/oauth2/default" -> "acme.okta.com". */
export function normalizeOktaDomain(raw: string): string {
  let s = raw.trim().toLowerCase()
  s = s.replace(/^https?:\/\//, '')
  s = s.split('/')[0] ?? ''
  s = s.replace(/\.+$/, '')
  return s
}

/** Normalize a Microsoft Entra tenant hint (GUID, domain, "common", "organizations", "consumers"). */
export function normalizeMicrosoftTenant(raw: string): string {
  return raw.trim().replace(/^\/+|\/+$/g, '')
}

/** Compose the canonical HTTPS OIDC Issuer URL for a given preset and helper metadata. */
export function composePresetIssuer(
  preset: OidcPreset,
  opts: {
    tenantHint?: string
    oktaDomain?: string
    oktaAuthServer?: OktaAuthServerMode
    issuer?: string
  } = {},
): string {
  if (preset === 'google') {
    return 'https://accounts.google.com'
  }
  if (preset === 'microsoft') {
    const tenant = normalizeMicrosoftTenant(opts.tenantHint ?? '')
    if (!tenant) return (opts.issuer ?? '').trim().replace(/\/+$/, '')
    return `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/v2.0`
  }
  if (preset === 'okta') {
    const domain = normalizeOktaDomain(opts.oktaDomain ?? opts.tenantHint ?? '')
    if (!domain) return (opts.issuer ?? '').trim().replace(/\/+$/, '')
    return opts.oktaAuthServer === 'org' ? `https://${domain}` : `https://${domain}/oauth2/default`
  }
  return (opts.issuer ?? '').trim().replace(/\/+$/, '')
}

/** Parse comma- or whitespace-separated email domain strings into normalized unique lowercase domains. */
export function parseAllowedDomainsInput(raw: string | readonly string[]): string[] {
  const parts = Array.isArray(raw) ? raw : String(raw).split(/[\s,;]+/)
  const out: string[] = []
  for (const item of parts) {
    if (typeof item !== 'string') continue
    const d = item.trim().toLowerCase().replace(/^@/, '')
    if (d && !out.includes(d)) out.push(d)
  }
  return out
}

/** Map OIDC callback error codes to user-friendly messages on the Login screen. */
export function describeSsoError(code: string | null | undefined): string {
  switch ((code ?? '').trim()) {
    case 'sso_domain_not_allowed':
      return 'Your email domain is not allowed for Single Sign-On in this workspace.'
    case 'sso_email_not_verified':
      return 'Your identity provider account must have a verified email address to sign in.'
    case 'sso_jit_disabled':
      return 'No Woodstack account exists for your email yet. Ask a workspace admin to invite you or enable automatic provisioning.'
    case 'sso_account_suspended':
      return 'Your Woodstack account is suspended or deactivated. Contact a workspace admin.'
    case 'sso_idp_error':
      return 'Your identity provider canceled or rejected the sign-in request.'
    case 'sso_invalid_state':
      return 'Your Single Sign-On session expired. Please try signing in again.'
    case 'sso_disabled':
    case 'sso_not_configured':
      return 'Single Sign-On is not currently enabled for this workspace.'
    case '':
      return ''
    default:
      return 'Single Sign-On could not be completed. Please try again or contact a workspace admin.'
  }
}
