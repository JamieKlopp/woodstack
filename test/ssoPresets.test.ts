import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto'
import type { JsonWebKey } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  SSO_PRESETS,
  composePresetIssuer,
  describeSsoError,
  getSsoButtonLabel,
  normalizeOidcPreset,
  parseAllowedDomainsInput,
} from '../src/shared/ssoPresets'
import { createApp } from '../src/server/http/app'
import type { FetchLike } from '../src/server/services/oidcSso'
import { makeApp, api, asUser } from './helpers'

const CLIENT_ID = 'woodstack-preset-client'
const CLIENT_SECRET = 'super-secret-preset-oidc-value-xyz'

function b64urlJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
}

function makeRsaKeypair(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as JsonWebKey), kid, use: 'sig', alg: 'RS256' }
  return { kid, jwk, privateKey }
}

function signRs256Jwt(privateKey: KeyObject, header: Record<string, unknown>, payload: Record<string, unknown>): string {
  const h = b64urlJson(header)
  const p = b64urlJson(payload)
  const signer = createSign('RSA-SHA256')
  signer.update(`${h}.${p}`)
  signer.end()
  return `${h}.${p}.${signer.sign(privateKey).toString('base64url')}`
}

function makeMockOidcFetch(opts: {
  issuer: string
  jwk?: JsonWebKey
  nextIdToken?: () => string
  supportsS256?: boolean
  discoveryStatus?: number
  missingFields?: boolean
}): FetchLike {
  const authEndpoint = `${opts.issuer}/oauth2/v2/authorize`
  const tokenEndpoint = `${opts.issuer}/oauth2/v2/token`
  const jwksUri = `${opts.issuer}/oauth2/v2/jwks`

  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url === `${opts.issuer}/.well-known/openid-configuration`) {
      if (opts.discoveryStatus && opts.discoveryStatus !== 200) {
        return new Response('upstream error', { status: opts.discoveryStatus })
      }
      if (opts.missingFields) {
        return new Response(JSON.stringify({ issuer: opts.issuer }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(
        JSON.stringify({
          issuer: opts.issuer,
          authorization_endpoint: authEndpoint,
          token_endpoint: tokenEndpoint,
          jwks_uri: jwksUri,
          code_challenge_methods_supported: opts.supportsS256 === false ? ['plain'] : ['S256'],
          scopes_supported: ['openid', 'email', 'profile'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url === tokenEndpoint) {
      return new Response(
        JSON.stringify({
          access_token: 'mock-access-token',
          token_type: 'Bearer',
          id_token: opts.nextIdToken ? opts.nextIdToken() : '',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url === jwksUri) {
      return new Response(JSON.stringify({ keys: opts.jwk ? [opts.jwk] : [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('not found', { status: 404 })
  }) as FetchLike
}

describe('OIDC Provider Presets Catalog', () => {
  it('defines Google, Microsoft Entra ID, Okta, and Custom OIDC presets with issuer composition', () => {
    expect(SSO_PRESETS.map((p) => p.id)).toEqual(['google', 'microsoft', 'okta', 'custom'])

    // Google
    expect(composePresetIssuer('google')).toBe('https://accounts.google.com')
    expect(getSsoButtonLabel('google')).toBe('Sign in with Google')

    // Microsoft Entra ID (tenant GUID, domain, common, organizations, legacy "entra" alias)
    expect(normalizeOidcPreset('entra')).toBe('microsoft')
    expect(normalizeOidcPreset('microsoft')).toBe('microsoft')
    expect(composePresetIssuer('microsoft', { tenantHint: 'common' })).toBe(
      'https://login.microsoftonline.com/common/v2.0',
    )
    expect(composePresetIssuer('microsoft', { tenantHint: '11111111-2222-3333-4444-555555555555' })).toBe(
      'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0',
    )
    expect(getSsoButtonLabel('microsoft')).toBe('Sign in with Microsoft')

    // Okta (domain normalization + default vs org authorization server)
    expect(composePresetIssuer('okta', { oktaDomain: 'https://ACME.okta.com/oauth2/default/' })).toBe(
      'https://acme.okta.com/oauth2/default',
    )
    expect(composePresetIssuer('okta', { oktaDomain: 'acme.okta.com', oktaAuthServer: 'org' })).toBe(
      'https://acme.okta.com',
    )
    expect(getSsoButtonLabel('okta')).toBe('Sign in with Okta')

    // Custom OIDC
    expect(composePresetIssuer('custom', { issuer: 'https://auth.example.com/' })).toBe('https://auth.example.com')
    expect(getSsoButtonLabel('custom', 'Keycloak')).toBe('Sign in with Keycloak')
    expect(getSsoButtonLabel('custom')).toBe('Sign in with Single Sign-On')

    // Domain parsing & error descriptions
    expect(parseAllowedDomainsInput(' @Acme.com, subsidiary.org ; acme.com ')).toEqual(['acme.com', 'subsidiary.org'])
    expect(describeSsoError('sso_domain_not_allowed')).toContain('domain')
  })
})

describe('Admin SSO API, Discovery Check, Enforce Guard & Domain Policy', () => {
  it('enforces RBAC on GET/PUT/POST-test/DELETE, preserves secret on partial update, and rejects SSRF/non-HTTPS', async () => {
    const t = makeApp({ WOODSTACK_SSO_ENABLED: 'true' })
    try {
      const adminCookie = await asUser(t.app, t.password, 'Alice Admin', 'alice')
      const memberCookie = await asUser(t.app, t.password, 'Bob Member', 'bob')

      // Non-admin blocked on all admin SSO routes
      expect((await api(t.app, memberCookie, '/api/admin/sso')).status).toBe(403)
      expect((await api(t.app, memberCookie, '/api/admin/sso', { method: 'PUT', body: JSON.stringify({}) })).status).toBe(403)
      expect((await api(t.app, memberCookie, '/api/admin/sso/test', { method: 'POST', body: JSON.stringify({}) })).status).toBe(403)
      expect((await api(t.app, memberCookie, '/api/admin/sso', { method: 'DELETE' })).status).toBe(403)

      // Initial GET includes callbackUrl and defaults
      const initGet = await api(t.app, adminCookie, '/api/admin/sso')
      expect(initGet.status).toBe(200)
      expect(initGet.data.callbackUrl).toContain('/api/auth/oidc/callback')
      expect(initGet.data.featureGateActive).toBe(true)
      expect(initGet.data.hasClientSecret).toBe(false)

      // SSRF & non-HTTPS rejected on PUT
      for (const badIssuer of [
        'http://accounts.google.com',
        'https://localhost/oidc',
        'https://127.0.0.1/oidc',
        'https://169.254.169.254/latest/meta-data',
        'https://10.0.0.5/oidc',
      ]) {
        const badRes = await api(t.app, adminCookie, '/api/admin/sso', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: false, preset: 'custom', issuerUrl: badIssuer, clientId: CLIENT_ID }),
        })
        expect(badRes.status, badIssuer).toBe(400)
      }

      // PUT saves Google preset with encrypted secret
      const putRes = await api(t.app, adminCookie, '/api/admin/sso', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          providerPreset: 'google',
          displayName: 'Google',
          issuerUrl: 'https://accounts.google.com',
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          allowedDomains: 'acme.com, partner.org',
          autoProvision: true,
          defaultRole: 'viewer',
        }),
      })
      expect(putRes.status).toBe(200)
      expect(putRes.data.providerPreset).toBe('google')
      expect(putRes.data.hasClientSecret).toBe(true)
      expect(putRes.data.allowedDomains).toEqual(['acme.com', 'partner.org'])
      expect(putRes.data.defaultRole).toBe('viewer')
      expect(JSON.stringify(putRes.data)).not.toContain(CLIENT_SECRET)

      // Partial update with omitted or blank clientSecret preserves existing secret
      const partialRes = await api(t.app, adminCookie, '/api/admin/sso', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          displayName: 'Google Workspace',
          clientSecret: '',
        }),
      })
      expect(partialRes.status).toBe(200)
      expect(partialRes.data.displayName).toBe('Google Workspace')
      expect(partialRes.data.hasClientSecret).toBe(true)

      // Public providers endpoint exposes preset & displayName
      const pubRes = await t.app.request('/api/auth/sso/providers')
      expect(pubRes.status).toBe(200)
      expect(await pubRes.json()).toEqual({
        enabled: true,
        providers: [{ id: 'oidc', displayName: 'Google Workspace', preset: 'google' }],
      })

      // DELETE clears config and writes audit log
      const delRes = await api(t.app, adminCookie, '/api/admin/sso', { method: 'DELETE' })
      expect(delRes.status).toBe(200)
      expect(delRes.data.enabled).toBe(false)
      expect(delRes.data.hasClientSecret).toBe(false)
      const delAudit = t.ctx.db.get<{ action: string }>(
        "SELECT action FROM admin_audit_log WHERE action = 'sso_config_deleted' ORDER BY id DESC LIMIT 1",
      )
      expect(delAudit?.action).toBe('sso_config_deleted')

      const pubAfterDel = await t.app.request('/api/auth/sso/providers')
      expect(await pubAfterDel.json()).toEqual({ enabled: false, providers: [] })
    } finally {
      t.cleanup()
    }
  })

  it('verifies live OIDC discovery via POST /api/admin/sso/test and rejects SSRF URLs', async () => {
    const issuer = 'https://login.microsoftonline.com/common/v2.0'
    const base = makeApp({ WOODSTACK_SSO_ENABLED: 'true' })
    const app = createApp(base.ctx, { oidcFetch: makeMockOidcFetch({ issuer, supportsS256: true }) })
    try {
      const adminCookie = await asUser(app, base.password, 'Alice Admin', 'alice')

      const okRes = await api(app, adminCookie, '/api/admin/sso/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preset: 'microsoft', tenantHint: 'common' }),
      })
      expect(okRes.status).toBe(200)
      expect(okRes.data).toMatchObject({
        ok: true,
        issuer,
        authorizationEndpoint: `${issuer}/oauth2/v2/authorize`,
        tokenEndpoint: `${issuer}/oauth2/v2/token`,
        jwksUri: `${issuer}/oauth2/v2/jwks`,
        supportsS256: true,
      })

      // Non-HTTPS / SSRF rejected with 400
      const ssrfRes = await api(app, adminCookie, '/api/admin/sso/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ issuerUrl: 'https://169.254.169.254/oidc' }),
      })
      expect(ssrfRes.status).toBe(400)

      const httpRes = await api(app, adminCookie, '/api/admin/sso/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ issuerUrl: 'http://idp.example.com' }),
      })
      expect(httpRes.status).toBe(400)

      // Upstream discovery error returns { ok: false, error }
      const brokenApp = createApp(base.ctx, { oidcFetch: makeMockOidcFetch({ issuer, discoveryStatus: 500 }) })
      const failRes = await api(brokenApp, adminCookie, '/api/admin/sso/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ issuerUrl: issuer }),
      })
      expect(failRes.status).toBe(200)
      expect(failRes.data.ok).toBe(false)
      expect(failRes.data.error).toContain('500')
    } finally {
      base.cleanup()
    }
  })

  it('enforces allowedDomains on callback (HTML error redirect + viewer JIT role) and admin break-glass for enforceSso', async () => {
    const issuer = 'https://acme.okta.com/oauth2/default'
    const keys = makeRsaKeypair('okta-key-1')
    let nextToken = ''
    const base = makeApp({ WOODSTACK_SSO_ENABLED: 'true' })
    const app = createApp(base.ctx, {
      oidcFetch: makeMockOidcFetch({ issuer, jwk: keys.jwk, nextIdToken: () => nextToken }),
    })
    try {
      const adminCookie = await asUser(app, base.password, 'Alice Admin', 'alice')
      await asUser(app, base.password, 'Bob Member', 'bob')

      // Configure Okta preset with allowedDomains: ['acme.com'], defaultRole: 'viewer', enforceSso: true
      const save = await api(app, adminCookie, '/api/admin/sso', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          providerPreset: 'okta',
          oktaDomain: 'acme.okta.com',
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          allowedDomains: ['acme.com'],
          autoProvision: true,
          defaultRole: 'viewer',
          enforceSso: true,
        }),
      })
      expect(save.status).toBe(200)
      expect(save.data.issuerUrl).toBe(issuer)
      expect(save.data.enforceSso).toBe(true)

      // enforceSso blocks non-admin password login, while admin break-glass succeeds
      const bobLogin = await app.request('/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ user: 'bob', password: base.password }),
      })
      expect(bobLogin.status).toBe(403)

      const aliceLogin = await app.request('/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ user: 'alice', password: base.password }),
      })
      expect(aliceLogin.status).toBe(200)

      // 1) Allowed domain succeeds and JIT-provisions with configured defaultRole = 'viewer'
      const start1 = await app.request('/api/auth/oidc/start', { redirect: 'manual' })
      const authUrl1 = new URL(start1.headers.get('location')!)
      const nowSec = Math.floor(base.ctx.now().getTime() / 1000)
      nextToken = signRs256Jwt(
        keys.privateKey,
        { alg: 'RS256', kid: keys.kid, typ: 'JWT' },
        {
          iss: issuer,
          sub: 'okta-viewer-1',
          aud: CLIENT_ID,
          exp: nowSec + 300,
          iat: nowSec,
          nonce: authUrl1.searchParams.get('nonce'),
          email: 'carol@acme.com',
          email_verified: true,
          name: 'Carol Viewer',
        },
      )
      const cb1 = await app.request(
        `/api/auth/oidc/callback?code=ok&state=${encodeURIComponent(authUrl1.searchParams.get('state')!)}`,
        { redirect: 'manual' },
      )
      expect(cb1.status).toBe(302)
      expect(cb1.headers.get('location')).toBe('/')
      const carol = base.ctx.db.get<{ role: string }>('SELECT role FROM members WHERE email = ?', ['carol@acme.com'])
      expect(carol?.role).toBe('viewer')

      // 2) Disallowed domain redirects browser (Accept: text/html) to /?sso_error=sso_domain_not_allowed
      const start2 = await app.request('/api/auth/oidc/start', { redirect: 'manual' })
      const authUrl2 = new URL(start2.headers.get('location')!)
      nextToken = signRs256Jwt(
        keys.privateKey,
        { alg: 'RS256', kid: keys.kid, typ: 'JWT' },
        {
          iss: issuer,
          sub: 'okta-outsider-2',
          aud: CLIENT_ID,
          exp: nowSec + 300,
          iat: nowSec,
          nonce: authUrl2.searchParams.get('nonce'),
          email: 'outsider@blocked.org',
          email_verified: true,
          name: 'Blocked User',
        },
      )
      const cb2 = await app.request(
        `/api/auth/oidc/callback?code=nope&state=${encodeURIComponent(authUrl2.searchParams.get('state')!)}`,
        { redirect: 'manual', headers: { accept: 'text/html' } },
      )
      expect(cb2.status).toBe(302)
      expect(cb2.headers.get('location')).toBe('/?sso_error=sso_domain_not_allowed')
    } finally {
      base.cleanup()
    }
  })
})
