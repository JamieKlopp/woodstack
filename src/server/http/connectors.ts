import type { Hono } from 'hono'
import type { Context } from 'hono'
import type { Ctx } from '../context'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { getCookie, setCookie } from 'hono/cookie'
import {
  assertLoginAllowed,
  clearLoginFailures,
  clientIp,
  cookieSecure,
  memberForLogin,
  openSession,
  passwordMatches,
  recordLoginFailure,
  resolveAuth,
  writeSessionCookie,
} from '../auth'
import { HttpError, badRequest, forbidden } from '../util/errors'
import { readJson, requireActor, type AppEnv } from './helpers'
import { assertSessionAuth, createApiToken, listApiTokens, revokeApiToken } from '../services/apiTokens'
import { principalForAuth } from '../services/rateLimit'
import { handleMcpPayload, parseError, MCP_LATEST_PROTOCOL, MCP_PROTOCOL_VERSIONS } from '../mcp/server'
import {
  OAUTH_SUPPORTED_SCOPES,
  assertDcrRateLimit,
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  issueAuthorizationCode,
  listOAuthClients,
  normalizeResourceUri,
  registerOAuthClient,
  revokeOAuthClient,
  revokeOAuthToken,
  validateAuthorizationRequest,
} from '../services/oauth'
import { MCP_TOOLS } from '../mcp/tools'
import { buildOpenApiSpec } from '../openapi'
import { isWorkspaceAdmin } from '../services/feedback'
import { listVisibleBoards } from '../services/boards'
import {
  getAiSettingsView,
  getAiStatus,
  isDirectProvider,
  providerMeta,
  resolveAiProvider,
  saveAiSettings,
  testProviderConnection,
  type AiProviderId,
  AI_PROVIDERS,
} from '../services/aiProviders'
import { resolveAiPmWebhookConfig } from '../services/aiPm'

const MCP_CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id',
  'access-control-expose-headers': 'mcp-protocol-version, www-authenticate',
  'access-control-max-age': '600',
}

function withCors(res: Response): Response {
  for (const [k, v] of Object.entries(MCP_CORS_HEADERS)) res.headers.set(k, v)
  return res
}

/** Public origin of this server, honoring WAYPOINT_PUBLIC_URL and trusted proxy headers. */
export function publicOrigin(ctx: Ctx, c: Context): string {
  const base = ctx.config.basePath === '/' ? '' : ctx.config.basePath.replace(/\/$/, '')
  if (ctx.config.publicUrl) return ctx.config.publicUrl
  const forwardedProto = ctx.config.trustProxy ? c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() : undefined
  const forwardedHost = ctx.config.trustProxy ? c.req.header('x-forwarded-host')?.split(',')[0]?.trim() : undefined
  const reqUrl = new URL(c.req.url)
  const proto = forwardedProto || reqUrl.protocol.replace(':', '')
  const host = forwardedHost || c.req.header('host') || reqUrl.host
  return proto + '://' + host + base
}

export function registerConnectorRoutes(app: Hono<AppEnv>, ctx: Ctx): void {
  // ---- Scoped API tokens (managed only from a normal signed-in session) ----
  const sessionActor = (c: Context<AppEnv>) => {
    const actor = requireActor(c)
    assertSessionAuth(c.get('auth')?.apiToken)
    return actor
  }

  app.get('/api/tokens', (c) => {
    const actor = sessionActor(c)
    return c.json({ tokens: listApiTokens(ctx, actor) }, 200, { 'cache-control': 'no-store' })
  })

  app.post('/api/tokens', async (c) => {
    const actor = sessionActor(c)
    const body = await readJson(c)
    const created = createApiToken(ctx, actor, {
      name: typeof body.name === 'string' ? body.name : undefined,
      scopes: body.scopes,
      expiresInDays: body.expiresInDays,
      allowedBoardIds: body.allowedBoardIds,
      boardIds: body.boardIds,
      workspaceScope: body.workspaceScope,
    })
    return c.json({ token: created.token, info: created.info }, 201, { 'cache-control': 'no-store' })
  })

  app.delete('/api/tokens/:id', (c) => {
    const actor = sessionActor(c)
    return c.json({ token: revokeApiToken(ctx, actor, c.req.param('id')) })
  })


  // ---- BYOAI provider settings (AI Project Builder on the workspace's own AI account) ----
  app.get('/api/ai/settings', (c) => {
    const actor = sessionActor(c)
    if (!isWorkspaceAdmin(actor)) return c.json(getAiStatus(ctx), 200, { 'cache-control': 'no-store' })
    return c.json(getAiSettingsView(ctx), 200, { 'cache-control': 'no-store' })
  })

  app.get('/api/ai/status', (c) => {
    sessionActor(c)
    return c.json(getAiStatus(ctx), 200, { 'cache-control': 'no-store' })
  })

  app.put('/api/ai/settings', async (c) => {
    const actor = sessionActor(c)
    if (!isWorkspaceAdmin(actor)) throw forbidden('Only workspace admins can change AI provider settings')
    const body = await readJson(c, 16_000)
    return c.json(saveAiSettings(ctx, actor.member.id, body), 200, { 'cache-control': 'no-store' })
  })

  app.post('/api/ai/settings/test', async (c) => {
    const actor = sessionActor(c)
    if (!isWorkspaceAdmin(actor)) throw forbidden('Only workspace admins can test AI provider settings')
    const body = await readJson(c, 16_000)
    const saved = resolveAiProvider(ctx)

    let provider: AiProviderId = saved.provider
    if (body.provider !== undefined) {
      const p = String(body.provider).trim().toLowerCase()
      if (!(AI_PROVIDERS as string[]).includes(p)) throw badRequest('Unknown provider')
      provider = p as AiProviderId
    }
    const sameProvider = provider === saved.provider
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : sameProvider ? saved.model : providerMeta(provider).defaultModel
    const baseUrl =
      typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : sameProvider ? saved.baseUrl : providerMeta(provider).defaultBaseUrl
    const suppliedKey = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : null
    const apiKey = suppliedKey ?? (sameProvider ? saved.apiKey : null)

    if (provider === 'webhook') {
      const ok = !!resolveAiPmWebhookConfig()
      return c.json(
        { ok, provider, model: null, latencyMs: 0, ...(ok ? {} : { error: 'WAYPOINT_AI_WEBHOOK_URL and WAYPOINT_AI_WEBHOOK_SECRET are not both set' }) },
        200,
        { 'cache-control': 'no-store' },
      )
    }
    if (!isDirectProvider(provider)) {
      return c.json({ ok: false, provider, model: null, latencyMs: 0, error: 'No AI provider is selected' }, 200, { 'cache-control': 'no-store' })
    }
    const result = await testProviderConnection({ provider, model, baseUrl, apiKey })
    return c.json(result, 200, { 'cache-control': 'no-store' })
  })

  // ---- OpenAPI 3.1 spec (public; describes the API but contains no data) ----
  app.get('/api/openapi.json', (c) =>
    withCors(c.json(buildOpenApiSpec(publicOrigin(ctx, c), ctx.config.version), 200, { 'cache-control': 'no-cache' })),
  )
  app.options('/api/openapi.json', () => withCors(new Response(null, { status: 204 })))

  // ---- OAuth 2.1 & MCP discovery metadata (RFC 9728 + RFC 8414) ----
  const OAUTH_CSRF_COOKIE = 'woodstack_oauth_csrf'

  function escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  function safeRelativeAuthorizeUrl(raw: string): string {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('/api/oauth/authorize')) return '/api/oauth/authorize'
    if (trimmed.startsWith('//') || trimmed.includes('\n') || trimmed.includes('\r')) return '/api/oauth/authorize'
    return trimmed
  }

  function csrfMatches(a: string | undefined, b: string | undefined): boolean {
    if (!a || !b || a.length < 16 || a.length !== b.length) return false
    return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
  }

  function renderOAuthPage(opts: { title: string; bodyHtml: string }): string {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(opts.title)} — Woodstack</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f8fafc;
      --surface: #ffffff;
      --surface-alt: #f1f5f9;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #475569;
      --accent: #e11d48;
      --accent-hover: #be123c;
      --accent-ink: #ffffff;
      --danger-bg: #fff1f2;
      --danger-text: #be123c;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b1120;
        --surface: #0f172a;
        --surface-alt: #1e293b;
        --border: #334155;
        --text: #f8fafc;
        --muted: #94a3b8;
        --accent: #f43f5e;
        --accent-hover: #fb7185;
        --accent-ink: #111318;
        --danger-bg: #3b0d18;
        --danger-text: #fda4af;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    .card {
      width: 100%;
      max-width: 460px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 28px;
      box-shadow: 0 12px 32px rgba(15, 23, 42, 0.12);
    }
    .brand { --ws-lockup-mark-size: 1.25em; --ws-lockup-gap: calc(1.25em * 74 / 512); display: flex; align-items: center; gap: var(--ws-lockup-gap); margin-bottom: 18px; font-size: 16px; }
    .mark { width: var(--ws-lockup-mark-size); height: var(--ws-lockup-mark-size); box-sizing: border-box; flex: 0 0 auto; padding: 0; margin: 0; display: grid; place-items: center; }
    .mark svg { display: block; width: 100%; height: 100%; flex: 0 0 auto; padding: 0; margin: 0; }
    .mark { color: #111318; --ws-accent: #F43F5E; }
    .mark .ws-truss { fill: currentColor; }
    .mark .ws-signal { fill: var(--ws-accent, #F43F5E); }
    @media (prefers-color-scheme: dark) {
      .mark { color: #FFFFFF; }
    }
    .brand-name { font-family: "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; font-weight: 600; font-size: 16px; letter-spacing: -0.032em; }
    h1 { margin: 0 0 8px; font-size: 20px; line-height: 1.3; }
    p { margin: 0 0 16px; color: var(--muted); font-size: 14px; }
    .meta {
      background: var(--surface-alt);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px;
      margin: 16px 0;
      font-size: 13px;
    }
    .meta-row { display: flex; justify-content: space-between; gap: 12px; padding: 4px 0; }
    .meta-row strong { color: var(--text); word-break: break-all; text-align: right; }
    .meta-row span { color: var(--muted); flex-shrink: 0; }
    .scopes { margin: 14px 0 20px; padding: 0; list-style: none; }
    .scopes li {
      padding: 8px 12px; margin-bottom: 6px; border-radius: 8px;
      background: var(--surface-alt); border: 1px solid var(--border); font-size: 13px;
    }
    .badge {
      display: inline-block; padding: 2px 8px; border-radius: 999px;
      font-size: 11px; font-weight: 600; background: var(--surface-alt); border: 1px solid var(--border);
    }
    .error {
      background: var(--danger-bg); color: var(--danger-text);
      padding: 10px 12px; border-radius: 8px; margin-bottom: 14px; font-size: 13px;
    }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    input[type="text"], input[type="password"] {
      width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border);
      background: var(--surface); color: var(--text); font-size: 14px; margin-bottom: 14px;
    }
    .actions { display: flex; gap: 10px; margin-top: 20px; }
    button {
      flex: 1; padding: 11px 16px; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer;
      border: 1px solid var(--border);
    }
    .btn-primary { background: var(--accent); color: var(--accent-ink, #fff); border-color: var(--accent); }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn-secondary { background: var(--surface-alt); color: var(--text); }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand"><div class="mark" aria-hidden="true"><svg viewBox="0 0 512 512" fill="none" focusable="false"><polygon class="ws-truss" points="35,96 109,96 164,287.3 219,96 293,96 327.2,214.9 290.2,343.6 256,224.7 201,416 127,416" fill="currentColor"/><polygon class="ws-signal" points="403,96 477,96 385,416 311,416" fill="var(--ws-accent, #F43F5E)"/></svg></div><span class="brand-name">Woodstack</span></div>
    ${opts.bodyHtml}
  </main>
</body>
</html>`
  }

  app.get('/.well-known/oauth-protected-resource', (c) => {
    const origin = publicOrigin(ctx, c)
    return withCors(
      c.json(
        {
          resource: origin + '/mcp',
          authorization_servers: [origin],
          bearer_methods_supported: ['header'],
          scopes_supported: [...OAUTH_SUPPORTED_SCOPES, 'boards:read', 'boards:write', 'board:<boardId>'],
        },
        200,
        { 'cache-control': 'no-cache' },
      ),
    )
  })
  app.options('/.well-known/oauth-protected-resource', () => withCors(new Response(null, { status: 204 })))

  app.get('/.well-known/oauth-authorization-server', (c) => {
    const origin = publicOrigin(ctx, c)
    return withCors(
      c.json(
        {
          issuer: origin,
          authorization_endpoint: origin + '/api/oauth/authorize',
          token_endpoint: origin + '/api/oauth/token',
          registration_endpoint: origin + '/api/oauth/register',
          revocation_endpoint: origin + '/api/oauth/revoke',
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          revocation_endpoint_auth_methods_supported: ['none'],
          scopes_supported: [...OAUTH_SUPPORTED_SCOPES, 'boards:read', 'boards:write', 'board:<boardId>'],
          resource_indicators_supported: true,
        },
        200,
        { 'cache-control': 'no-cache' },
      ),
    )
  })
  app.options('/.well-known/oauth-authorization-server', () => withCors(new Response(null, { status: 204 })))

  // ---- OAuth 2.1 Open Dynamic Client Registration (RFC 7591) + Admin Management ----
  app.options('/api/oauth/register', () => withCors(new Response(null, { status: 204 })))
  app.post('/api/oauth/register', async (c) => {
    const auth = c.get('auth')
    if (auth?.apiToken) {
      throw forbidden('API tokens cannot register OAuth clients.')
    }
    const isAdminSession = !!(auth?.gate && auth.member && isWorkspaceAdmin({ member: auth.member, clientId: null }))
    if (!isAdminSession) {
      assertDcrRateLimit(clientIp(c, ctx.config), ctx.now().getTime())
    }
    const body = await readJson(c, 16_000)
    const actor = isAdminSession && auth?.member ? { member: auth.member, clientId: null } : null
    const client = registerOAuthClient(ctx, actor, body)
    return withCors(c.json(client, 201, { 'cache-control': 'no-store' }))
  })

  app.get('/api/admin/oauth/clients', (c) => {
    const actor = sessionActor(c)
    return c.json({ clients: listOAuthClients(ctx, actor) }, 200, { 'cache-control': 'no-store' })
  })

  app.delete('/api/admin/oauth/clients/:clientId', (c) => {
    const actor = sessionActor(c)
    revokeOAuthClient(ctx, actor, c.req.param('clientId'))
    return c.json({ ok: true }, 200, { 'cache-control': 'no-store' })
  })

  // ---- OAuth 2.1 Authorization Endpoint (Real HTML Web Consent UI + CSRF Protection) ----
  app.get('/api/oauth/authorize', (c) => {
    const origin = publicOrigin(ctx, c)
    const canonicalResource = origin + '/mcp'
    const clientId = c.req.query('client_id') ?? ''
    const redirectUri = c.req.query('redirect_uri') ?? ''
    const responseType = c.req.query('response_type') ?? 'code'
    const codeChallenge = c.req.query('code_challenge') ?? ''
    const codeChallengeMethod = c.req.query('code_challenge_method') ?? ''
    const scope = c.req.query('scope') ?? undefined
    const state = c.req.query('state') ?? undefined
    const resource = c.req.query('resource') ?? undefined
    const loginErr = c.req.query('login_error') ?? ''

    if (responseType !== 'code') {
      return c.html(
        renderOAuthPage({
          title: 'Invalid OAuth Request',
          bodyHtml: `<h1>Invalid authorization request</h1><p>Only <code>response_type=code</code> is supported.</p>`,
        }),
        400,
        { 'cache-control': 'no-store' },
      )
    }

    let validated: ReturnType<typeof validateAuthorizationRequest>
    try {
      validated = validateAuthorizationRequest(ctx, {
        clientId,
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
        scope,
        state,
        resource,
        canonicalResource,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid authorization parameters'
      return c.html(
        renderOAuthPage({
          title: 'Authorization Error',
          bodyHtml: `<h1>Cannot authorize client</h1><div class="error">${escapeHtml(msg)}</div><p>Close this window and verify the MCP client configuration.</p>`,
        }),
        400,
        { 'cache-control': 'no-store' },
      )
    }

    const auth = c.get('auth')
    const reqUrl = new URL(c.req.url)
    const cleanParams = new URLSearchParams(reqUrl.search)
    cleanParams.delete('login_error')
    const returnTo = '/api/oauth/authorize?' + cleanParams.toString()

    // Step 1: If not signed in as a human member yet, render inline sign-in card that returns right back here.
    if (!auth?.gate || !auth.member) {
      return c.html(
        renderOAuthPage({
          title: 'Sign in to Authorize',
          bodyHtml: `
            <h1>Sign in to authorize ${escapeHtml(validated.client.name)}</h1>
            <p>Sign in to your Woodstack workspace to review and approve this MCP connection.</p>
            ${loginErr ? `<div class="error">${escapeHtml(loginErr)}</div>` : ''}
            <form method="post" action="/api/oauth/authorize/signin">
              <input type="hidden" name="return_to" value="${escapeHtml(returnTo)}" />
              <label for="who">Your name, username, or email</label>
              <input id="who" name="who" type="text" autocomplete="username" placeholder="e.g. avery" />
              <label for="password">Workspace password</label>
              <input id="password" name="password" type="password" autocomplete="current-password" required />
              <div class="actions">
                <button class="btn-primary" type="submit">Continue to Consent</button>
              </div>
            </form>
          `,
        }),
        200,
        { 'cache-control': 'no-store' },
      )
    }

    // Step 2: Signed in -> issue CSRF token cookie and render consent screen
    const csrfToken = randomBytes(24).toString('base64url')
    setCookie(c, OAUTH_CSRF_COOKIE, csrfToken, {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/api/oauth/authorize',
      secure: cookieSecure(c, ctx.config),
      maxAge: 600,
    })

    const regBadge = validated.client.registration_source === 'dcr' ? 'Dynamic MCP Client' : 'Workspace OAuth Client'
    const scopeDescriptions: Record<string, string> = {
      read: '<strong>read</strong> — View boards, cards, schedules, critical path, and workload.',
      write: '<strong>write</strong> — Create and update cards and schedules (subject to workspace approval gates).',
    }
    const scopeItems = validated.scopes.map((s) => `<li>${scopeDescriptions[s] ?? escapeHtml(s)}</li>`).join('')
    const consentBoards = listVisibleBoards(ctx, auth.member!, { archived: 'exclude' })
    const requestedBoards = validated.boardScope.allowedBoardIds
    const boardPickerHtml = `<fieldset class="scopes"><legend>Board access</legend>
      <label><input type="radio" name="board_scope_mode" value="all" ${requestedBoards ? '' : 'checked'} /> All boards I can access (workspace)</label>
      <label><input type="radio" name="board_scope_mode" value="boards" ${requestedBoards ? 'checked' : ''} /> Only these boards</label>
      <ul class="scopes">${consentBoards
        .map(
          (b) =>
            `<li><label><input type="checkbox" name="allowed_board_ids" value="${escapeHtml(b.id)}" ${requestedBoards?.includes(b.id) ? 'checked' : ''} /> ${escapeHtml(b.title)}</label></li>`,
        )
        .join('')}</ul></fieldset>`

    return c.html(
      renderOAuthPage({
        title: 'Authorize MCP Client',
        bodyHtml: `
          <h1>Authorize ${escapeHtml(validated.client.name)}</h1>
          <p>Signed in as <strong>${escapeHtml(auth.member.display_name)}</strong> (@${escapeHtml(auth.member.username)}). Review what this MCP client is requesting:</p>
          <div class="meta">
            <div class="meta-row"><span>Client</span><strong>${escapeHtml(validated.client.name)} <span class="badge">${regBadge}</span></strong></div>
            <div class="meta-row"><span>Redirect URI</span><strong>${escapeHtml(validated.redirectUri)}</strong></div>
            <div class="meta-row"><span>MCP Resource</span><strong>${escapeHtml(validated.resource ?? canonicalResource)}</strong></div>
          </div>
          <ul class="scopes">${scopeItems}</ul>
          ${boardPickerHtml}
          <form method="post" action="/api/oauth/authorize">
            <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
            <input type="hidden" name="client_id" value="${escapeHtml(validated.client.client_id)}" />
            <input type="hidden" name="redirect_uri" value="${escapeHtml(validated.redirectUri)}" />
            <input type="hidden" name="response_type" value="code" />
            <input type="hidden" name="code_challenge" value="${escapeHtml(validated.codeChallenge)}" />
            <input type="hidden" name="code_challenge_method" value="S256" />
            <input type="hidden" name="scope" value="${escapeHtml(validated.scopes.join(' '))}" />
            <input type="hidden" name="state" value="${escapeHtml(validated.state ?? '')}" />
            <input type="hidden" name="resource" value="${escapeHtml(validated.resource ?? canonicalResource)}" />
            <div class="actions">
              <button class="btn-secondary" type="submit" name="decision" value="deny">Deny</button>
              <button class="btn-primary" type="submit" name="decision" value="approve">Approve</button>
            </div>
          </form>
        `,
      }),
      200,
      { 'cache-control': 'no-store' },
    )
  })

  app.post('/api/oauth/authorize/signin', async (c) => {
    const text = await c.req.text()
    const sp = new URLSearchParams(text)
    const password = sp.get('password') ?? ''
    const who = sp.get('who') ?? ''
    const returnTo = safeRelativeAuthorizeUrl(sp.get('return_to') ?? '/api/oauth/authorize')
    const ip = clientIp(c, ctx.config)
    const now = ctx.now().getTime()

    try {
      assertLoginAllowed(ip, ctx.config, now)
    } catch (err) {
      const target = new URL(returnTo, 'http://localhost')
      target.searchParams.set('login_error', err instanceof Error ? err.message : 'Too many attempts')
      return c.redirect(target.pathname + target.search, 302)
    }

    const member = memberForLogin(ctx, who)
    const ok = passwordMatches(ctx.config, password) && !!member && member.member_type !== 'agent'
    if (!ok || !member) {
      recordLoginFailure(ip, ctx.config, now)
      const target = new URL(returnTo, 'http://localhost')
      target.searchParams.set('login_error', 'Invalid credentials. Check your username and password.')
      return c.redirect(target.pathname + target.search, 302)
    }

    clearLoginFailures(ip)
    const token = openSession(ctx, { memberId: member.id, ip, userAgent: c.req.header('user-agent') ?? null })
    writeSessionCookie(c, ctx, token)
    return c.redirect(returnTo, 302)
  })

  app.post('/api/oauth/authorize', async (c) => {
    const actor = sessionActor(c)
    const origin = publicOrigin(ctx, c)
    const canonicalResource = origin + '/mcp'
    const ct = (c.req.header('content-type') ?? '').toLowerCase()

    // Browser HTML consent form submission (CSRF-protected, returns 302 redirect)
    if (ct.includes('application/x-www-form-urlencoded')) {
      const sp = new URLSearchParams(await c.req.text())
      const cookieCsrf = getCookie(c, OAUTH_CSRF_COOKIE)
      const formCsrf = sp.get('csrf_token') ?? undefined
      if (!csrfMatches(cookieCsrf, formCsrf)) {
        throw forbidden('Invalid or missing CSRF token on OAuth consent form')
      }
      const responseType = sp.get('response_type') ?? 'code'
      if (responseType !== 'code') throw badRequest('response_type must be code')

      const clientId = sp.get('client_id') ?? ''
      const redirectUri = sp.get('redirect_uri') ?? ''
      const codeChallenge = sp.get('code_challenge') ?? ''
      const codeChallengeMethod = sp.get('code_challenge_method') ?? ''
      const scope = sp.get('scope') || undefined
      const state = sp.get('state') || undefined
      const resource = sp.get('resource') || undefined
      const decision = (sp.get('decision') ?? 'deny').toLowerCase()
      const boardMode = sp.get('board_scope_mode')
      const pickedBoards = sp.getAll('allowed_board_ids').filter(Boolean)
      const consentBoards = boardMode === 'boards' ? pickedBoards : boardMode === 'all' ? null : undefined

      const validated = validateAuthorizationRequest(ctx, {
        clientId,
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
        scope,
        state,
        resource,
        canonicalResource,
      })

      if (decision !== 'approve') {
        const denyUrl = new URL(validated.redirectUri)
        denyUrl.searchParams.set('error', 'access_denied')
        denyUrl.searchParams.set('error_description', 'The user denied the authorization request')
        if (validated.state) denyUrl.searchParams.set('state', validated.state)
        return c.redirect(denyUrl.toString(), 302)
      }

      const issued = issueAuthorizationCode(ctx, actor.member, {
        clientId,
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
        scope: consentBoards === null && scope ? scope.split(/\s+/).filter((x) => !x.startsWith('board:')).join(' ') || undefined : scope,
        state,
        resource,
        canonicalResource,
        allowedBoardIds: consentBoards === null ? undefined : consentBoards,
      })
      return c.redirect(issued.redirectUrl, 302)
    }

    // Programmatic JSON approval (kept for existing API/test compatibility)
    const body = await readJson(c, 16_000)
    const responseType = typeof body.response_type === 'string' ? body.response_type : 'code'
    if (responseType !== 'code') throw badRequest('response_type must be code')
    const issued = issueAuthorizationCode(ctx, actor.member, {
      clientId: typeof body.client_id === 'string' ? body.client_id : '',
      redirectUri: typeof body.redirect_uri === 'string' ? body.redirect_uri : '',
      codeChallenge: typeof body.code_challenge === 'string' ? body.code_challenge : '',
      codeChallengeMethod: typeof body.code_challenge_method === 'string' ? body.code_challenge_method : '',
      scope: typeof body.scope === 'string' ? body.scope : undefined,
      state: typeof body.state === 'string' ? body.state : undefined,
      resource: typeof body.resource === 'string' ? body.resource : undefined,
      canonicalResource,
      allowedBoardIds: body.allowedBoardIds,
      workspaceScope: body.workspaceScope,
    })
    return c.json(issued, 200, { 'cache-control': 'no-store' })
  })

  // ---- OAuth 2.1 Token & Revocation Endpoints ----
  app.options('/api/oauth/token', () => withCors(new Response(null, { status: 204 })))
  app.post('/api/oauth/token', async (c) => {
    const origin = publicOrigin(ctx, c)
    const canonicalResource = origin + '/mcp'
    const ct = (c.req.header('content-type') ?? '').toLowerCase()
    const params: Record<string, string> = {}
    if (ct.includes('application/x-www-form-urlencoded')) {
      const sp = new URLSearchParams(await c.req.text())
      for (const [k, v] of sp.entries()) params[k] = v
    } else {
      const body = await readJson(c, 16_000)
      for (const [k, v] of Object.entries(body)) {
        if (typeof v === 'string') params[k] = v
      }
    }

    const grantType = params.grant_type ?? ''
    if (grantType === 'refresh_token') {
      const tokenRes = exchangeRefreshToken(ctx, {
        refreshToken: params.refresh_token ?? '',
        clientId: params.client_id || undefined,
        resource: params.resource || undefined,
        canonicalResource,
      })
      return withCors(c.json(tokenRes, 200, { 'cache-control': 'no-store', pragma: 'no-cache' }))
    }

    if (grantType === 'authorization_code') {
      const tokenRes = exchangeAuthorizationCode(ctx, {
        grantType,
        code: params.code ?? '',
        redirectUri: params.redirect_uri ?? '',
        clientId: params.client_id ?? '',
        codeVerifier: params.code_verifier ?? '',
        resource: params.resource || undefined,
        canonicalResource,
      })
      return withCors(c.json(tokenRes, 200, { 'cache-control': 'no-store', pragma: 'no-cache' }))
    }

    throw new HttpError(400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token')
  })

  app.options('/api/oauth/revoke', () => withCors(new Response(null, { status: 204 })))
  app.post('/api/oauth/revoke', async (c) => {
    const ct = (c.req.header('content-type') ?? '').toLowerCase()
    const params: Record<string, string> = {}
    if (ct.includes('application/x-www-form-urlencoded')) {
      const sp = new URLSearchParams(await c.req.text())
      for (const [k, v] of sp.entries()) params[k] = v
    } else {
      const body = await readJson(c, 16_000)
      for (const [k, v] of Object.entries(body)) {
        if (typeof v === 'string') params[k] = v
      }
    }
    revokeOAuthToken(ctx, { token: params.token ?? '', clientId: params.client_id || undefined })
    return withCors(c.json({ ok: true }, 200, { 'cache-control': 'no-store' }))
  })

  // ---- MCP discovery metadata ----
  app.get('/.well-known/mcp.json', (c) => {
    const origin = publicOrigin(ctx, c)
    return withCors(
      c.json(
        {
          name: 'waypoint',
          title: 'Woodstack',
          description: 'Self-hosted Human + Agent OS: Kanban boards, Timeline/Gantt CPM, Workload, and AI Agent connectors.',
          version: ctx.config.version,
          protocolVersions: MCP_PROTOCOL_VERSIONS,
          transport: { type: 'streamable-http', endpoint: origin + '/mcp' },
          endpoint: origin + '/mcp',
          authentication: {
            type: 'bearer',
            header: 'Authorization',
            scheme: 'Bearer',
            tokenPrefix: 'wp_',
            oauthProtectedResource: origin + '/.well-known/oauth-protected-resource',
            oauthAuthorizationServer: origin + '/.well-known/oauth-authorization-server',
            scopes: ['read', 'write'],
            description: 'Authenticate with an OAuth 2.1 access token (wo_...) or a scoped API/Agent token (wp_...).',
          },
          openapi: origin + '/api/openapi.json',
          capabilities: { tools: true, resources: true, prompts: false },
          tools: MCP_TOOLS.map((t) => ({ name: t.name, scope: t.scope, description: t.description })),
          stdio: { command: 'npx', args: ['-y', 'woodstack-mcp'], env: ['WAYPOINT_URL', 'WAYPOINT_API_TOKEN'] },
        },
        200,
        { 'cache-control': 'no-cache' },
      ),
    )
  })
  app.options('/.well-known/mcp.json', () => withCors(new Response(null, { status: 204 })))

  // ---- MCP Streamable HTTP endpoint ----
  app.options('/mcp', () => withCors(new Response(null, { status: 204 })))

  app.post('/mcp', async (c) => {
    const origin = publicOrigin(ctx, c)
    const canonicalResource = normalizeResourceUri(origin + '/mcp')
    const auth = resolveAuth(ctx, c)
    if (!auth.gate || !auth.member) {
      return withCors(
        c.json({ error: 'unauthenticated', message: 'Send a Woodstack API token (wp_...) or OAuth 2.1 access token (wo_...) as "Authorization: Bearer ...".' }, 401, {
          'www-authenticate': `Bearer realm="woodstack", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        }),
      )
    }
    // RFC 8707 resource binding check for OAuth 2.1 tokens
    if (auth.apiToken?.isOAuth) {
      const boundResource = normalizeResourceUri(auth.apiToken.resource)
      if (!boundResource || boundResource !== canonicalResource) {
        return withCors(
          c.json(
            {
              error: 'invalid_token',
              message: 'OAuth access token is not bound to this MCP server resource.',
            },
            401,
            {
              'www-authenticate': `Bearer realm="woodstack", error="invalid_token", error_description="Resource audience mismatch", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
            },
          ),
        )
      }
    }
    const text = await c.req.text()
    if (text.length > 1_000_000) return withCors(c.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } }, 413))
    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      return withCors(c.json(parseError(), 400))
    }
    const requestedProto = c.req.header('mcp-protocol-version')?.trim()
    const negotiatedProto = requestedProto && MCP_PROTOCOL_VERSIONS.includes(requestedProto) ? requestedProto : MCP_LATEST_PROTOCOL
    const rateLimitHeaders: Record<string, string> = {}
    const caller = {
      actor: { member: auth.member, clientId: 'mcp' },
      scopes: auth.apiToken ? auth.apiToken.scopes : null,
      rateLimit: principalForAuth(ctx, auth),
      rateLimitHeaders,
    }
    const { status, body } = await handleMcpPayload(ctx, caller, payload)
    if (body === null) return withCors(c.body(null, status, rateLimitHeaders))
    return withCors(c.json(body, status, { 'mcp-protocol-version': negotiatedProto, ...rateLimitHeaders }))
  })

  // Stateless server: no SSE stream to open and no session to delete.
  app.get('/mcp', (c) => withCors(c.json({ error: 'method_not_allowed', message: 'Send MCP JSON-RPC messages with POST /mcp.' }, 405, { allow: 'POST, OPTIONS' })))
  app.delete('/mcp', (c) => withCors(c.json({ error: 'method_not_allowed', message: 'This MCP server is stateless.' }, 405, { allow: 'POST, OPTIONS' })))
}
