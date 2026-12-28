import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, makeApp, type TestApp } from './helpers'
import { resetOAuthRateLimits } from '../src/server/services/oauth'

let current: TestApp | null = null
afterEach(() => {
  current?.cleanup()
  current = null
})

function send(method: string, body?: unknown, extraHeaders: Record<string, string> = {}): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  }
}

function makePkce() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url')
  return { verifier, challenge }
}

function extractCookieValue(setCookieHeader: string | null, name: string): string {
  if (!setCookieHeader) return ''
  const m = new RegExp(`(?:^|,\s*)${name}=([^;]+)`).exec(setCookieHeader)
  return m ? m[1] : ''
}

function extractHiddenInput(html: string, name: string): string {
  const m = new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html)
  return m ? m[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"') : ''
}

describe('PUCK-AUDIT-01 Fix 2 — Complete OAuth 2.1 Self-Connect for MCP (Claude, ChatGPT, Cursor)', () => {
  it('supports discovery, open DCR for Claude/ChatGPT/Cursor, rate limiting, and admin revocation', async () => {
    const t = makeApp()
    current = t
    const adminCookie = await asUser(t.app, t.password, 'Avery Chen', 'avery')

    // 1. Unauthenticated /mcp -> 401 with WWW-Authenticate resource_metadata
    const unauth = await t.app.request('http://localhost/mcp', send('POST', { jsonrpc: '2.0', id: 1, method: 'ping' }))
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get('www-authenticate')).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource"')

    // 2. RFC 9728 Protected Resource + RFC 8414 Authorization Server metadata
    const pr = await (await t.app.request('http://localhost/.well-known/oauth-protected-resource')).json()
    expect(pr.resource).toBe('http://localhost/mcp')
    expect(pr.authorization_servers).toEqual(['http://localhost'])

    const asMeta = await (await t.app.request('http://localhost/.well-known/oauth-authorization-server')).json()
    expect(asMeta.registration_endpoint).toBe('http://localhost/api/oauth/register')
    expect(asMeta.authorization_endpoint).toBe('http://localhost/api/oauth/authorize')
    expect(asMeta.token_endpoint).toBe('http://localhost/api/oauth/token')
    expect(asMeta.revocation_endpoint).toBe('http://localhost/api/oauth/revoke')
    expect(asMeta.grant_types_supported).toEqual(['authorization_code', 'refresh_token'])
    expect(asMeta.code_challenge_methods_supported).toEqual(['S256'])
    expect(asMeta.resource_indicators_supported).toBe(true)

    // 3. Unauthenticated Open DCR (NO session cookie!) for Claude, ChatGPT, and Cursor
    const claudeReg = await t.app.request(
      'http://localhost/api/oauth/register',
      send('POST', {
        client_name: 'Claude',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_method: 'none',
      }),
    )
    expect(claudeReg.status).toBe(201)
    const claudeClient = await claudeReg.json()
    expect(claudeClient.client_id).toMatch(/^ws_client_/)
    expect(claudeClient.registration_source).toBe('dcr')

    const chatgptReg = await t.app.request(
      'http://localhost/api/oauth/register',
      send('POST', {
        client_name: 'ChatGPT',
        redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
        token_endpoint_auth_method: 'none',
      }),
    )
    expect(chatgptReg.status).toBe(201)
    expect((await chatgptReg.json()).registration_source).toBe('dcr')

    const cursorReg = await t.app.request(
      'http://localhost/api/oauth/register',
      send('POST', {
        client_name: 'Cursor',
        redirect_uris: ['http://127.0.0.1:51234/callback'],
        token_endpoint_auth_method: 'none',
      }),
    )
    expect(cursorReg.status).toBe(201)
    expect((await cursorReg.json()).registration_source).toBe('dcr')

    // Public DCR rejects member_id binding and non-localhost HTTP
    const badMemberBind = await t.app.request(
      'http://localhost/api/oauth/register',
      send('POST', {
        client_name: 'Rogue',
        redirect_uris: ['https://example.com/cb'],
        member_id: 'mb_fake',
      }),
    )
    expect(badMemberBind.status).toBe(400)

    const badHttpUri = await t.app.request(
      'http://localhost/api/oauth/register',
      send('POST', {
        client_name: 'Insecure',
        redirect_uris: ['http://evil.example.com/cb'],
      }),
    )
    expect(badHttpUri.status).toBe(400)

    // 4. Per-IP DCR rate limit (10 per 15 min -> 11th returns 429)
    resetOAuthRateLimits()
    for (let i = 0; i < 10; i++) {
      const r = await t.app.request(
        'http://localhost/api/oauth/register',
        send('POST', { client_name: `Client ${i}`, redirect_uris: [`https://client${i}.example.com/cb`] }),
      )
      expect(r.status).toBe(201)
    }
    const limited = await t.app.request(
      'http://localhost/api/oauth/register',
      send('POST', { client_name: 'Over Limit', redirect_uris: ['https://over.example.com/cb'] }),
    )
    expect(limited.status).toBe(429)

    // 5. Admin lists & revokes DCR client
    const listRes = await api(t.app, adminCookie, '/api/admin/oauth/clients')
    expect(listRes.status).toBe(200)
    expect((listRes.data.clients as Array<{ client_id: string }>).some((c) => c.client_id === claudeClient.client_id)).toBe(true)

    const revRes = await api(t.app, adminCookie, `/api/admin/oauth/clients/${claudeClient.client_id}`, send('DELETE'))
    expect(revRes.status).toBe(200)
  })

  it('completes full HTML web consent + inline sign-in + CSRF + PKCE + resource binding + refresh rotation + reuse detection + revocation', async () => {
    const t = makeApp()
    current = t
    await asUser(t.app, t.password, 'Avery Chen', 'avery')

    // 1. Dynamic client registration for Claude
    const reg = await (
      await t.app.request(
        'http://localhost/api/oauth/register',
        send('POST', {
          client_name: 'Claude Desktop',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
          grant_types: ['authorization_code', 'refresh_token'],
          token_endpoint_auth_method: 'none',
        }),
      )
    ).json()

    const pkce = makePkce()
    const authQuery = new URLSearchParams({
      client_id: reg.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      response_type: 'code',
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      scope: 'read write',
      state: 'claude-state-42',
      resource: 'http://localhost/mcp',
    }).toString()

    // 2. Unauthenticated GET /api/oauth/authorize returns HTML sign-in page (NOT JSON, NOT 401)
    const unauthPage = await t.app.request(`http://localhost/api/oauth/authorize?${authQuery}`)
    expect(unauthPage.status).toBe(200)
    expect(unauthPage.headers.get('content-type')).toContain('text/html')
    const unauthHtml = await unauthPage.text()
    expect(unauthHtml).toContain('Sign in to authorize Claude Desktop')
    expect(unauthHtml).toContain('/api/oauth/authorize/signin')

    // 3. Submit inline sign-in -> 302 redirect back to /api/oauth/authorize?... with session cookie
    const signinRes = await t.app.request('http://localhost/api/oauth/authorize/signin', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        who: 'avery',
        password: t.password,
        return_to: `/api/oauth/authorize?${authQuery}`,
      }).toString(),
    })
    expect(signinRes.status).toBe(302)
    expect(signinRes.headers.get('location')).toBe(`/api/oauth/authorize?${authQuery}`)
    const sessionCookie = 'waypoint_session=' + extractCookieValue(signinRes.headers.get('set-cookie'), 'waypoint_session')

    // 4. Authenticated GET /api/oauth/authorize renders HTML consent screen with CSRF token
    const consentRes = await t.app.request(`http://localhost/api/oauth/authorize?${authQuery}`, {
      headers: { cookie: sessionCookie },
    })
    expect(consentRes.status).toBe(200)
    expect(consentRes.headers.get('content-type')).toContain('text/html')
    const consentHtml = await consentRes.text()
    expect(consentHtml).toContain('Authorize Claude Desktop')
    expect(consentHtml).toContain('https://claude.ai/api/mcp/auth_callback')
    expect(consentHtml).toContain('http://localhost/mcp')
    const csrfCookie = 'woodstack_oauth_csrf=' + extractCookieValue(consentRes.headers.get('set-cookie'), 'woodstack_oauth_csrf')
    const csrfToken = extractHiddenInput(consentHtml, 'csrf_token')
    expect(csrfToken.length).toBeGreaterThan(16)

    // 5. Missing/bad CSRF token is rejected with 403
    const badCsrf = await t.app.request('http://localhost/api/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${sessionCookie}; ${csrfCookie}` },
      body: new URLSearchParams({
        csrf_token: 'forged-token',
        client_id: reg.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        response_type: 'code',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        scope: 'read write',
        state: 'claude-state-42',
        resource: 'http://localhost/mcp',
        decision: 'approve',
      }).toString(),
    })
    expect(badCsrf.status).toBe(403)

    // 6. Deny decision redirects with error=access_denied
    const denyRes = await t.app.request('http://localhost/api/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${sessionCookie}; ${csrfCookie}` },
      body: new URLSearchParams({
        csrf_token: csrfToken,
        client_id: reg.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        response_type: 'code',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        scope: 'read write',
        state: 'claude-state-42',
        resource: 'http://localhost/mcp',
        decision: 'deny',
      }).toString(),
    })
    expect(denyRes.status).toBe(302)
    const denyLoc = new URL(denyRes.headers.get('location')!)
    expect(denyLoc.searchParams.get('error')).toBe('access_denied')
    expect(denyLoc.searchParams.get('state')).toBe('claude-state-42')

    // 7. Approve decision -> 302 redirect with code + state
    const approveRes = await t.app.request('http://localhost/api/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${sessionCookie}; ${csrfCookie}` },
      body: new URLSearchParams({
        csrf_token: csrfToken,
        client_id: reg.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        response_type: 'code',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        scope: 'read write',
        state: 'claude-state-42',
        resource: 'http://localhost/mcp',
        decision: 'approve',
      }).toString(),
    })
    expect(approveRes.status).toBe(302)
    const approveLoc = new URL(approveRes.headers.get('location')!)
    expect(approveLoc.origin + approveLoc.pathname).toBe('https://claude.ai/api/mcp/auth_callback')
    expect(approveLoc.searchParams.get('state')).toBe('claude-state-42')
    const authCode = approveLoc.searchParams.get('code')!
    expect(authCode).toBeTruthy()

    // 8. Token exchange -> returns access_token + refresh_token + bound resource
    const tokenRes = await t.app.request('http://localhost/api/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        client_id: reg.client_id,
        code_verifier: pkce.verifier,
        resource: 'http://localhost/mcp',
      }).toString(),
    })
    expect(tokenRes.status).toBe(200)
    const tok1 = (await tokenRes.json()) as { access_token: string; refresh_token: string; resource: string }
    expect(tok1.access_token.startsWith('wo_live_')).toBe(true)
    expect(tok1.refresh_token.startsWith('wr_live_')).toBe(true)
    expect(tok1.resource).toBe('http://localhost/mcp')

    // 9. Access token works on POST /mcp
    const mcpOk = await t.app.request(
      'http://localhost/mcp',
      send('POST', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: `Bearer ${tok1.access_token}` }),
    )
    expect(mcpOk.status).toBe(200)
    const toolsData = await mcpOk.json()
    expect(toolsData.result.tools).toHaveLength(40)

    // 10. Wrong resource on /authorize rejected with 400
    const badResourceAuth = await t.app.request(
      `http://localhost/api/oauth/authorize?${new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        response_type: 'code',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        resource: 'https://other-server.example.com/mcp',
      }).toString()}`,
      { headers: { cookie: sessionCookie } },
    )
    expect(badResourceAuth.status).toBe(400)

    // 11. Token bound to a different resource is rejected by POST /mcp with 401
    t.ctx.db.run('UPDATE oauth_tokens SET resource = ?', ['https://other-server.example.com/mcp'])
    const mismatchMcp = await t.app.request(
      'http://localhost/mcp',
      send('POST', { jsonrpc: '2.0', id: 2, method: 'ping' }, { authorization: `Bearer ${tok1.access_token}` }),
    )
    expect(mismatchMcp.status).toBe(401)
    expect(mismatchMcp.headers.get('www-authenticate')).toContain('invalid_token')

    // Restore resource binding for refresh rotation test
    t.ctx.db.run('UPDATE oauth_tokens SET resource = ?', ['http://localhost/mcp'])

    // 12. Refresh token rotation -> issues fresh access_token + refresh_token
    const refreshRes = await t.app.request('http://localhost/api/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tok1.refresh_token,
        client_id: reg.client_id,
        resource: 'http://localhost/mcp',
      }).toString(),
    })
    expect(refreshRes.status).toBe(200)
    const tok2 = (await refreshRes.json()) as { access_token: string; refresh_token: string }
    expect(tok2.access_token).not.toBe(tok1.access_token)
    expect(tok2.refresh_token).not.toBe(tok1.refresh_token)

    // New access token works on /mcp
    const mcpOk2 = await t.app.request(
      'http://localhost/mcp',
      send('POST', { jsonrpc: '2.0', id: 3, method: 'ping' }, { authorization: `Bearer ${tok2.access_token}` }),
    )
    expect(mcpOk2.status).toBe(200)

    // 13. Replaying rotated refresh_token #1 fails AND revokes entire token family (including tok2)!
    const replayRes = await t.app.request('http://localhost/api/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tok1.refresh_token,
        client_id: reg.client_id,
      }).toString(),
    })
    expect(replayRes.status).toBe(400)

    // tok2's refresh_token and access_token are now revoked because the family was compromised
    const afterReplayRefresh = await t.app.request('http://localhost/api/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tok2.refresh_token,
        client_id: reg.client_id,
      }).toString(),
    })
    expect(afterReplayRefresh.status).toBe(400)

    const afterReplayMcp = await t.app.request(
      'http://localhost/mcp',
      send('POST', { jsonrpc: '2.0', id: 4, method: 'ping' }, { authorization: `Bearer ${tok2.access_token}` }),
    )
    expect(afterReplayMcp.status).toBe(401)

    // 14. RFC 7009 revocation endpoint (/api/oauth/revoke) invalidates a fresh token cleanly
    const pkce3 = makePkce()
    const auth3 = await t.app.request('http://localhost/api/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: sessionCookie },
      body: JSON.stringify({
        client_id: reg.client_id,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        response_type: 'code',
        code_challenge: pkce3.challenge,
        code_challenge_method: 'S256',
        resource: 'http://localhost/mcp',
      }),
    })
    const { code: code3 } = (await auth3.json()) as { code: string }
    const tok3 = (await (
      await t.app.request('http://localhost/api/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: code3,
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
          client_id: reg.client_id,
          code_verifier: pkce3.verifier,
          resource: 'http://localhost/mcp',
        }).toString(),
      })
    ).json()) as { access_token: string; refresh_token: string }

    const revokeRes = await t.app.request('http://localhost/api/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tok3.access_token, client_id: reg.client_id }).toString(),
    })
    expect(revokeRes.status).toBe(200)

    const revokedMcp = await t.app.request(
      'http://localhost/mcp',
      send('POST', { jsonrpc: '2.0', id: 5, method: 'ping' }, { authorization: `Bearer ${tok3.access_token}` }),
    )
    expect(revokedMcp.status).toBe(401)
  })
})
