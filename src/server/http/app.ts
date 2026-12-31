import { getBoardIntakeForm, getPublicIntakeForm, submitPublicIntakeForm, upsertBoardIntakeForm } from '../services/intakeForms'
import { getControlTowerSnapshot } from '../services/controlTower'
import { ingestCommsReadback, sendCommsTransmission, setAgentPaused } from '../services/comms'
import {
  createBoardWebhook,
  deleteBoardWebhook,
  listBoardWebhooks,
  listWebhookDeliveries,
  listWebhookMentionMembers,
  sendTestWebhook,
  updateBoardWebhook,
} from '../services/webhooks'
import { brandingFile, currentBranding } from '../branding'
import {
  INSTANCE_LOGO_MAX_BYTES,
  adminBrandingState,
  deleteInstanceLogo,
  instanceBrandingPayload,
  instanceLogoFile,
  saveInstanceLogo,
  setAdminDefaultAccent,
  setAdminInstanceLabel,
} from '../instanceBranding'
import { warmThumbnailThemes } from '../services/thumbnailTheme'
import { createCustomTheme, deleteCustomTheme, listCustomThemes, updateCustomTheme } from '../services/customThemes'
import { createReadStream } from 'node:fs'
import fsp from 'node:fs/promises'
import { Readable } from 'node:stream'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { Ctx } from '../context'
import { jiraConfigured } from '../config'
import {
  assertLoginAllowed,
  clearLoginFailures,
  clearSessionCookie,
  destroySession,
  memberForLogin,
  openSession,
  passwordMatches,
  clientIp,
  peerIp,
  recordLoginFailure,
  resolveAuth,
  setSessionMember,
  verifyPassword,
  wantsTokenResponse,
  writeSessionCookie,
} from '../auth'
import { corsMiddleware } from './cors'
import { requireWriteScope } from '../services/apiTokens'
import { runWithTokenScope, tokenAllowedBoardIds } from '../services/tokenScope'
import { bulkCopyCards, bulkMoveCards } from '../services/bulkCards'
import { enforceRestTokenScope } from '../services/tokenScopeHttp'
import { registerConnectorRoutes } from './connectors'
import {
  acquireSseSlot,
  bulkMaxCards,
  checkRateLimit,
  getRateLimitSettings,
  principalForAuth,
  updateRateLimitSettings,
} from '../services/rateLimit'
import { memberDto, listMembers, updateMember, updateOwnProfile, createMember, getMember } from '../services/members'
import { AVATAR_MAX_BYTES, avatarEditInfo, clearAvatar, openAvatar, openAvatarOriginal, setAvatar } from '../services/avatars'
import { THUMBNAIL_MAX_BYTES, clearBoardThumbnail, openBoardThumbnail, setBoardThumbnail, setBoardThumbnailUrl } from '../services/boardThumbnails'
import { unreadCount, listNotifications, markRead } from '../services/notifications'
import { boardActivity } from '../services/activity'
import {
  addBoardMember,
  archivedItems,
  boardSummary,
  copyBoard,
  createBoard,
  createLabel,
  deleteBoard,
  deleteLabel,
  getSnapshot,
  listVisibleBoards,
  openBoardBackground,
  removeBoardMember,
  setBoardArchived,
  setBoardBackground,
  setBoardTheme,
  setStar,
  updateBoard,
  updateBoardMember,
  updateLabel,
} from '../services/boards'
import { archiveAllCards, createList, deleteList, moveList, setListArchived, updateList } from '../services/lists'
import {
  addCardMember,
  copyCard,
  createCard,
  deleteCard,
  getCardDetail,
  moveCard,
  removeCardMember,
  restoreCards,
  setCardArchived,
  setCardLabel,
  updateCard,
} from '../services/cards'
import { createDependency, createTimelineTask, deleteDependency, listDependencies, replaceCardPredecessors } from '../services/timeline'
import { createCheckItem, createChecklist, deleteCheckItem, deleteChecklist, restoreCheckItem, restoreChecklist, updateCheckItem, updateChecklist } from '../services/checklists'
import { addComment, deleteComment, editComment } from '../services/comments'
import { addFile, addLink, attachmentInfo, openAttachment, removeAttachment, restoreAttachment } from '../services/attachments'
import { isOfficeDocument, officePdf } from '../services/officePreview'
import { searchCards, type SearchQuery } from '../services/search'
import { applyAiPlan, parseAiPlan, previewAiPlan, undoAiPlanBatch } from '../services/aiPlan'
import {
  applyScheduleChanges,
  createBaseline,
  deleteBaseline,
  listBaselines,
  proposeScheduleRepair,
} from '../services/baselines'
import {
  createBoardRule,
  deleteBoardRule,
  generateRuleFromPrompt,
  listBoardRules,
  updateBoardRule,
} from '../services/rules'
import { createSavedView, deleteSavedView, listSavedViews } from '../services/savedViews'
import {
  buildOidcRedirectUri,
  completeOidcCallback,
  deleteAdminOidcConfig,
  getAdminOidcConfig,
  getPublicSsoProviders,
  isSsoEnforced,
  startOidcAuthorization,
  testOidcDiscovery,
  updateAdminOidcConfig,
  type FetchLike,
} from '../services/oidcSso'
import { getMyWork } from '../services/myWork'
import { rollup } from '../services/rollup'
import { importBoardExport, parseBoardExport, previewBoardExport } from '../services/importBoard'
import { createCustomField, deleteCustomField, isCustomFieldType, listCustomFields, setCardCustomValue, updateCustomField } from '../services/customFields'
import { commitBundle, detectAdapter, getAdapter, isImportSourceKind, listImportJobs, previewBundle, trelloAdapter, undoImportJob, type WaypointImportBundle } from '../importers'
import { isBoardDefaultView, isBoardViewPreset } from '../../shared/viewPresets'
import { HttpError, PendingApprovalError, badRequest, forbidden } from '../util/errors'
import type { BoardSummary, Role } from '../../shared/types'
import {
  boolField,
  intField,
  isProtectedPath,
  nullableStr,
  readJson,
  relativePath,
  requireActor,
  requireGate,
  strField,
  stringList,
  visibilityField,
  type AppEnv,
} from './helpers'
import { contentDisposition, embedDeniedPage, manifestResponse, embedIndexResponse, indexResponse, inlineType, previewContentType, previewKind, resolvePublicFile, sendPublicFile } from './files'
import {
  embedBoard,
  embedCard,
  ensureEmbedToken,
  getEmbedInfo,
  openEmbedBackground,
  openEmbedFile,
  resolveEmbedBoard,
  revokeEmbedToken,
  rotateEmbedToken,
} from '../services/embed'
import { resolveThumb } from '../images'
import {
  adminBoards,
  adminCreateUser,
  adminDeleteUser,
  adminSetBoardRole,
  adminUpdateUser,
  listAdminUsers,
  listAudit,
  requireWorkspaceAdmin,
  roleValue,
  statusValue,
} from '../services/admin'
import { createAgentMember, listAgentMembers, mintAgentToken, revokeAgentToken, updateAgentMember } from '../services/agents'
import {
  applyBulkCardUpdates,
  approveProposal,
  getBoardApprovalPolicy,
  getProposal,
  getWorkspaceApprovalPolicy,
  listProposals,
  rejectProposal,
  setBoardApprovalPolicy,
  setWorkspaceApprovalPolicy,
  undoProposal,
  type BulkCardUpdateItem,
} from '../services/approvals'
import { queryAuditLog } from '../services/auditLog'
import { listBoardActiveWork, stopCardActiveWork, upsertCardActiveWork } from '../services/activeWork'
import {
  acceptInvite,
  adminPatchMember,
  changeOwnPassword,
  createInvite,
  getInviteByToken,
  listInvites,
  revokeInvite,
  adminSetMemberPassword } from '../services/invites'
import { createFeedback, listFeedback, updateFeedback } from '../services/feedback'
import {
  getMiroSyncStatus,
  isMiroSyncBoard,
  boardIdForCard,
  boardIdForList,
  recordMiroSyncComplete,
  scheduleMiroSyncFromActivity,
  triggerMiroSync,
} from '../services/miroSync'
import {
  applyAiPmActions,
  getAiPmBoardContext,
  listAiPmJobs,
  submitAiPmPrompt,
  updateAiPmJobStatus,
  type AiPmAction,
} from '../services/aiPm'
import { requireBoardAccess , requireWriteRole } from '../services/permissions'
import { addCardLink, removeCardLink } from '../services/links'
import { createCardFromTemplate, saveCardTemplate } from '../services/templates'
import {
  applyJiraWebhook,
  createJiraIssue,
  importJira,
  jiraIssueTypes,
  jiraProjects,
  linkJiraIssue,
  pushCardStatus,
  refreshJiraLinks,
  saveBoardJira,
  testJira,
  unlinkJira,
} from '../services/jiraSync'

function roleField(value: unknown): Role {
  if (value !== 'admin' && value !== 'member' && value !== 'observer' && value !== 'viewer') throw badRequest('Role must be admin, member, viewer or observer')
  return value
}

function sessionPayload(ctx: Ctx, memberId: string | null) {
  const member = memberId ? getMember(ctx, memberId) : null
  const workspace = ctx.db.get<{ id: string; name: string }>('SELECT id, name FROM workspaces WHERE id = ?', [ctx.workspaceId])!
  return {
    authMode: ctx.config.authMode,
    me: member && !member.deactivated_at && member.status !== 'suspended' ? memberDto(member) : null,
    workspace: { id: workspace.id, name: workspace.name },
    members: listMembers(ctx).map(memberDto),
    allowSelfSignup: ctx.config.allowSelfSignup && ctx.config.authMode === 'password',
    maxUploadMb: ctx.config.maxUploadMb,
    version: ctx.config.version,
    unreadNotifications: member && !member.deactivated_at ? unreadCount(ctx, member.id) : 0,
    jira: jiraConfigured(ctx.config),
  }
}

export function createApp(ctx: Ctx, opts: { oidcFetch?: FetchLike } = {}) {
  const oidcFetch = opts.oidcFetch ?? fetch
  const app = new Hono<AppEnv>()
  app.onError((err, c) => {
    if (err instanceof PendingApprovalError) return c.json(err.proposal, 202)
    if (err instanceof HttpError) return c.json({ error: err.code, message: err.message }, err.status as 400)
    console.error(err)
    return c.json({ error: 'internal', message: 'Something went wrong on the server' }, 500)
  })

  // Cross-origin headers for the native apps (and WAYPOINT_CORS_ORIGINS). Runs before auth so preflights pass.
  app.use('*', corsMiddleware(ctx.config))

  app.use('*', async (c, next) => {
    const rel = relativePath(c.req.path, ctx.config.basePath)
    const publicApi =
      rel === '/api/jira/webhook' ||
      rel.startsWith('/api/invites/') ||
      rel === '/api/auth/sso/providers' ||
      rel === '/api/auth/oidc/start' ||
      rel === '/api/auth/oidc/callback' ||
      rel === '/api/oauth/token' ||
      rel === '/api/oauth/register' ||
      rel === '/api/oauth/revoke' ||
      rel === '/api/oauth/authorize/signin'
    if (ctx.config.authMode === 'header' && isProtectedPath(c.req.path, ctx.config.basePath) && !publicApi) {
      const state = resolveAuth(ctx, c)
      c.set('auth', state)
    } else if (ctx.config.authMode === 'header') {
      c.set('auth', { gate: false, member: null, sessionId: null })
    } else {
      c.set('auth', resolveAuth(ctx, c))
    }
    // Scoped API tokens (AI agent connectors): read tokens may only read, and no API token may
    // manage tokens, passwords, or sessions. /mcp checks scopes per tool instead of per method.
    const apiAuth = c.get('auth')
    if (apiAuth?.apiToken && rel !== '/mcp') {
      if (rel === '/api/tokens' || rel.startsWith('/api/tokens/')) {
        throw forbidden('Sign in to Woodstack to manage API tokens. API tokens cannot be used for this.')
      }
      if (rel === '/api/ai' || rel.startsWith('/api/ai/')) {
        throw forbidden('Sign in to Woodstack to view or change AI provider settings. API tokens cannot be used for this.')
      }
      if (rel === '/api/admin/sso' || rel.startsWith('/api/admin/sso/')) {
        throw forbidden('Sign in to Woodstack to view or change SSO settings. API tokens cannot be used for this.')
      }
      if (rel === '/api/admin/agents' || rel.startsWith('/api/admin/agents/')) {
        throw forbidden('Sign in to Woodstack to manage AI agent accounts. API tokens cannot be used for this.')
      }
      if (rel === '/api/oauth/register' || rel === '/api/oauth/authorize' || rel === '/api/admin/oauth/clients' || rel.startsWith('/api/admin/oauth/')) {
        throw forbidden('Sign in to Woodstack to manage or authorize OAuth clients. API tokens cannot be used for this.')
      }
      if (
        rel === '/api/account/password' ||
        rel === '/api/auth/change-password' ||
        rel === '/api/session/identity' ||
        rel === '/logout' ||
        /^\/api\/(admin\/)?(members|users)\/[^/]+\/password$/.test(rel)
      ) {
        throw forbidden('Sign in to Woodstack to change passwords or sessions. API tokens cannot be used for this.')
      }
      const safe = c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS'
      if (!safe) requireWriteScope(apiAuth.apiToken.scopes)
    }
    // 'Match thumbnail' palettes are read from disk once per thumbnail and cached; warm them before board data is built.
    if (rel.startsWith('/api/') || rel.startsWith('/embed/api/')) await warmThumbnailThemes(ctx)
    // Board-limited API / OAuth tokens: run the rest of the request inside the token's board scope.
    const tokenScope = apiAuth?.apiToken?.boardScope ?? null
    await runWithTokenScope(tokenScope, async () => {
      if (tokenScope && (rel.startsWith('/api/') || rel.startsWith('/embed/api/'))) {
        enforceRestTokenScope(ctx, rel, c.req.method)
      }
      await next()
      if (!c.res.headers.get('x-content-type-options')) c.header('x-content-type-options', 'nosniff')
      if (!c.res.headers.get('referrer-policy')) c.header('referrer-policy', 'same-origin')
    })
  })

  // Shared REST rate limiting (the MCP handler calls the same checkRateLimit for each JSON-RPC message).
  app.use('*', async (c, next) => {
    const rel = relativePath(c.req.path, ctx.config.basePath)
    const method = c.req.method.toUpperCase()
    const limitsOff = !ctx.config.rateLimits.enabled
    const bulkMutation = method === 'POST' && /^\/api\/boards\/[^/]+\/cards\/bulk-(move|copy)$/.test(rel)
    // With limits off, only bulk move/copy needs this middleware: those calls keep the bulk card cap.
    if (limitsOff && !bulkMutation) return next()
    const limitedPath = rel.startsWith('/api/') || rel.startsWith('/files/') || rel.startsWith('/embed/api/')
    const exempt = rel === '/api/openapi.json' || method === 'OPTIONS'
    const principal = limitedPath && !exempt ? principalForAuth(ctx, c.get('auth')) : null
    if (!principal) return next()
    const write = !(method === 'GET' || method === 'HEAD')
    let writeCost = 1
    const bulk = bulkMutation
    if (bulk) {
      try {
        const body = (await c.req.raw.clone().json()) as { cardIds?: unknown }
        if (Array.isArray(body?.cardIds)) {
          const ids = new Set(body.cardIds.filter((v): v is string => typeof v === 'string' && !!v.trim()).map((v) => v.trim()))
          writeCost = Math.max(1, ids.size || body.cardIds.length)
          const max = bulkMaxCards(ctx, principal.workspaceId)
          if (body.cardIds.length > max) {
            return c.json({ error: 'bad_request', message: 'You can move or copy up to ' + max + ' cards at a time' }, 400)
          }
        }
      } catch {
        // Invalid JSON: charge one write and let the route report the error.
      }
    }
    const decision = checkRateLimit(ctx, { principal, write, writeCost, route: method + ' ' + rel })
    if (!decision.allowed) {
      return c.json(
        { error: 'rate_limited', message: decision.message, retryAfterSec: decision.retryAfterSec, scope: decision.scope },
        429,
        decision.headers,
      )
    }
    if (rel === '/api/events' && method === 'GET') {
      const slot = acquireSseSlot(ctx, principal, 'GET ' + rel)
      if (!slot.ok) {
        return c.json({ error: 'rate_limited', message: slot.message, retryAfterSec: slot.retryAfterSec, scope: slot.scope }, 429, {
          ...decision.headers,
          ...slot.headers,
        })
      }
      // Client disconnects abort the request signal; release even if nobody is reading the wrapped body.
      c.req.raw.signal?.addEventListener('abort', () => slot.release(), { once: true })
      try {
        await next()
      } catch (err) {
        slot.release()
        throw err
      }
      // Release the stream slot when the client disconnects or the stream ends.
      const body = c.res.body
      if (body && (c.res.headers.get('content-type') ?? '').includes('text/event-stream')) {
        const reader = body.getReader()
        const wrapped = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read()
              if (done) {
                slot.release()
                controller.close()
              } else controller.enqueue(value)
            } catch (err) {
              slot.release()
              controller.error(err)
            }
          },
          cancel(reason) {
            slot.release()
            return reader.cancel(reason)
          },
        })
        c.res = new Response(wrapped, c.res)
      } else {
        slot.release()
      }
    } else {
      await next()
    }
    for (const [k, v] of Object.entries(decision.headers)) {
      if (!c.res.headers.has(k)) c.res.headers.set(k, v)
    }
  })

  // Public liveness check. "app" lets the native apps confirm an address is a Waypoint server.
  app.get('/healthz', (c) => c.json({ ok: true, app: 'woodstack', version: ctx.config.version }))

  // Instance branding (app name, tagline, logos, theme pack). Public: the sign-in page needs it.
  app.get('/api/branding', (c) => c.json(instanceBrandingPayload(ctx), 200, { 'cache-control': 'no-cache' }))

  // Enterprise logo uploaded by a workspace admin. Public so the sign-in page can show it beside Woodstack.
  app.get('/api/branding/logo', async (c) => {
    const logo = instanceLogoFile(ctx)
    if (!logo) return c.text('Not found', 404)
    const data = await fsp.readFile(logo.absolutePath)
    return c.body(data, 200, {
      'content-type': logo.mime,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': 'no-cache',
    })
  })

  const login: MiddlewareHandler<AppEnv> = async (c) => {
    if (ctx.config.authMode !== 'password') throw badRequest('This server takes identity from the network sign-in')
    const ip = clientIp(c, ctx.config) || 'unknown'
    assertLoginAllowed(ip, ctx.config, ctx.now().getTime())
    const body = await readJson(c)
    const password = typeof body.password === 'string' ? body.password : ''
    if (!password) {
      recordLoginFailure(ip, ctx.config, ctx.now().getTime())
      throw new HttpError(401, 'unauthenticated', 'That password is not right')
    }
    const rawEmail = typeof body.email === 'string' ? body.email.trim().slice(0, 200) : ''
    // The "Name or email" field arrives as `user`; accept `name` / `identifier` aliases too.
    const alias = [body.user, body.name, body.identifier].find((v) => typeof v === 'string' && v.trim())
    const rawUser = typeof alias === 'string' ? alias.slice(0, 200) : ''
    const rawMemberId = typeof body.memberId === 'string' ? body.memberId.trim().slice(0, 80) : ''
    let member = null
    if (rawMemberId) {
      const candidate = getMember(ctx, rawMemberId)
      if (!candidate || candidate.deactivated_at || candidate.status === 'suspended') {
        recordLoginFailure(ip, ctx.config, ctx.now().getTime())
        throw new HttpError(401, 'unknown_person', 'No active person in this workspace matches that account')
      }
      if (candidate.member_type === 'agent') {
        throw forbidden('AI agent accounts cannot sign in with a password. Use a scoped API token or OAuth 2.1.')
      }
      member = candidate
    } else {
      const who = rawEmail || rawUser
      member = memberForLogin(ctx, who)
      if (who.trim() && !member) {
        recordLoginFailure(ip, ctx.config, ctx.now().getTime())
        throw new HttpError(401, 'unknown_person', 'No active person in this workspace matches that name or email')
      }
      if (member?.member_type === 'agent') {
        throw forbidden('AI agent accounts cannot sign in with a password. Use a scoped API token or OAuth 2.1.')
      }
    }
    // If the matched account has a personal password, verify ONLY against it (never the shared site password).
    // Accounts without a personal password yet (legacy) continue to verify against the shared site password.
    const valid = member?.password_hash
      ? verifyPassword(password, member.password_hash)
      : passwordMatches(ctx.config, password)
    if (!valid) {
      recordLoginFailure(ip, ctx.config, ctx.now().getTime())
      throw new HttpError(401, 'unauthenticated', 'That password is not right')
    }
    if (isSsoEnforced(ctx) && (!member || member.role !== 'admin')) {
      throw forbidden('This workspace requires Single Sign-On. Sign in with your identity provider.')
    }
    clearLoginFailures(ip)
    const token = openSession(ctx, { memberId: member?.id ?? null, ip, userAgent: c.req.header('user-agent') ?? null })
    writeSessionCookie(c, ctx, token)
    // Native apps cannot rely on the cookie, so they ask for the session token with
    // "X-Waypoint-Auth: bearer" (or "tokenResponse": true) and send it back as a Bearer token.
    if (wantsTokenResponse(c, body)) return c.json({ ok: true, me: member ? memberDto(member) : null, token })
    return c.json({ ok: true, me: member ? memberDto(member) : null })
  }

  app.post('/login', login)
  // Alias used by the native apps.
  app.post('/api/auth/login', login)

  // Enterprise OIDC SSO (gated behind WOODSTACK_SSO_ENABLED=true).
  app.get('/api/auth/sso/providers', (c) => c.json(getPublicSsoProviders(ctx), 200, { 'cache-control': 'no-cache' }))

  app.get('/api/auth/oidc/start', async (c) => {
    const reqUrl = new URL(c.req.url)
    const redirectUri = buildOidcRedirectUri(ctx, reqUrl.origin)
    const { authorizationUrl } = await startOidcAuthorization(ctx, redirectUri, oidcFetch)
    return c.redirect(authorizationUrl, 302)
  })

  app.get('/api/auth/oidc/callback', async (c) => {
    try {
      const { member } = await completeOidcCallback(
        ctx,
        {
          code: c.req.query('code') ?? null,
          state: c.req.query('state') ?? null,
          error: c.req.query('error') ?? null,
          errorDescription: c.req.query('error_description') ?? null,
        },
        oidcFetch,
      )
      const ip = clientIp(c, ctx.config) || 'unknown'
      const token = openSession(ctx, { memberId: member.id, ip, userAgent: c.req.header('user-agent') ?? null })
      writeSessionCookie(c, ctx, token)
      return c.redirect(ctx.config.basePath, 302)
    } catch (err) {
      const accept = c.req.header('accept') ?? ''
      if (accept.includes('text/html') && err instanceof HttpError) {
        const sep = ctx.config.basePath.includes('?') ? '&' : '?'
        return c.redirect(`${ctx.config.basePath}${sep}sso_error=${encodeURIComponent(err.code)}`, 302)
      }
      throw err
    }
  })

  app.post('/logout', (c) => {
    const auth = c.get('auth')
    if (auth?.sessionId) destroySession(ctx, auth.sessionId)
    clearSessionCookie(c, ctx)
    return c.json({ ok: true })
  })

  app.get('/api/session', (c) => {
    const auth = requireGate(c)
    return c.json(sessionPayload(ctx, auth.member?.id ?? null))
  })

  app.post('/api/session/identity', async (c) => {
    if (ctx.config.authMode !== 'password') throw badRequest('Identity comes from the network sign-in on this server')
    const auth = requireGate(c)
    const body = await readJson(c)
    const memberId = strField(body, 'memberId', 80)
    if (memberId) {
      if (auth.member && auth.member.id !== memberId && auth.member.role !== 'admin') {
        throw forbidden('Only workspace admins can switch to another person')
      }
      const member = getMember(ctx, memberId)
      if (!member || member.deactivated_at || member.status === 'suspended') throw badRequest('That person is not available')
      if (!auth.member && member.password_hash) {
        throw forbidden('Sign in with this account’s password')
      }
      setSessionMember(ctx, auth.sessionId!, member.id)
      return c.json(sessionPayload(ctx, member.id))
    }
    const displayName = strField(body, 'displayName', 80)?.trim()
    if (!displayName) throw badRequest('Choose a person or enter a name')
    const count = ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM members WHERE workspace_id = ?', [ctx.workspaceId])!.n
    if (count > 0 && auth.member && auth.member.role !== 'admin') {
      throw forbidden('Only workspace admins can create or switch to another person')
    }
    if (count > 0 && !ctx.config.allowSelfSignup) throw forbidden('New profiles are turned off')
    const member = createMember(ctx, {
      displayName,
      username: strField(body, 'username', 40),
      role: count === 0 ? 'admin' : 'member',
    })
    setSessionMember(ctx, auth.sessionId!, member.id)
    if (count === 0 && 'defaultAccent' in body && body.defaultAccent !== undefined) {
      setAdminDefaultAccent(ctx, { member, clientId: null }, body.defaultAccent)
    }
    return c.json(sessionPayload(ctx, member.id), 201)
  })

  app.post('/api/account/password', async (c) => {
    if (ctx.config.authMode !== 'password') throw badRequest('Passwords are managed by the network sign-in on this server')
    const actor = requireActor(c)
    const body = await readJson(c)
    const updated = changeOwnPassword(ctx, actor, {
      currentPassword: typeof body.currentPassword === 'string' ? body.currentPassword : '',
      newPassword: typeof body.newPassword === 'string' ? body.newPassword : '',
    })
    return c.json({ ok: true, me: memberDto(updated) })
  })

  app.get('/api/auth/me', (c) => {
    const actor = requireActor(c)
    const workspace = ctx.db.get<{ id: string; name: string }>('SELECT id, name FROM workspaces WHERE id = ?', [ctx.workspaceId])!
    return c.json({
      me: memberDto(actor.member),
      role: actor.member.role,
      email: actor.member.email,
      workspace,
    })
  })

  app.post('/api/auth/change-password', async (c) => {
    if (ctx.config.authMode !== 'password') throw badRequest('Passwords are managed by the network sign-in on this server')
    const actor = requireActor(c)
    const body = await readJson(c)
    const updated = changeOwnPassword(ctx, actor, {
      currentPassword: typeof body.currentPassword === 'string' ? body.currentPassword : '',
      newPassword: typeof body.newPassword === 'string' ? body.newPassword : '',
    })
    return c.json({ ok: true, me: memberDto(updated) })
  })

  // ---- Public board intake form routes (no login required when enabled; 404 when disabled) ----
  app.get('/api/public/intake/:slug', (c) => {
    const form = getPublicIntakeForm(ctx, c.req.param('slug'))
    return c.json({ form }, 200, { 'cache-control': 'no-store' })
  })

  app.post('/api/public/intake/:slug', async (c) => {
    const ip = clientIp(c, ctx.config) || 'unknown'
    const body = await readJson(c)
    const result = submitPublicIntakeForm(
      ctx,
      c.req.param('slug'),
      {
        title: body.title,
        description: body.description,
        dueAt: body.dueAt,
        customValues: body.customValues,
      },
      ip,
    )
    return c.json(result, 201, { 'cache-control': 'no-store' })
  })

  // ---- Public invite acceptance routes (no login required; the invite token is the credential) ----
  app.get('/api/invites/:token', (c) => {
    const info = getInviteByToken(ctx, c.req.param('token'))
    return c.json(info, 200, { 'cache-control': 'no-store' })
  })

  app.post('/api/invites/:token/accept', async (c) => {
    if (ctx.config.authMode !== 'password') throw badRequest('This server takes identity from the network sign-in')
    const ip = clientIp(c, ctx.config) || 'unknown'
    assertLoginAllowed(ip, ctx.config, ctx.now().getTime())
    const body = await readJson(c)
    const name = typeof body.name === 'string' ? body.name : ''
    const password = typeof body.password === 'string' ? body.password : ''
    const member = acceptInvite(ctx, c.req.param('token'), { name, password })
    clearLoginFailures(ip)
    const sessionToken = openSession(ctx, { memberId: member.id, ip, userAgent: c.req.header('user-agent') ?? null })
    writeSessionCookie(c, ctx, sessionToken)
    if (wantsTokenResponse(c, body)) {
      return c.json({ ok: true, me: memberDto(member), token: sessionToken }, 200, { 'cache-control': 'no-store' })
    }
    return c.json({ ok: true, me: memberDto(member) }, 200, { 'cache-control': 'no-store' })
  })

  app.get('/api/members', (c) => {
    requireActor(c)
    const include = c.req.query('deactivated') === '1'
    return c.json({ members: listMembers(ctx, { includeDeactivated: include }).map(memberDto) })
  })

  app.post('/api/members', async (c) => {
    const actor = requireActor(c)
    if (actor.member.role !== 'admin') throw forbidden('Only a workspace admin can add people')
    const body = await readJson(c)
    const displayName = strField(body, 'displayName', 80)?.trim()
    if (!displayName) throw badRequest('A display name is required')
    const role = body.role === undefined ? 'member' : roleField(body.role)
    const member = createMember(ctx, { displayName, username: strField(body, 'username', 40), role })
    return c.json(memberDto(member), 201)
  })

  app.patch('/api/members/:id', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const member = updateMember(ctx, actor, c.req.param('id'), {
      displayName: strField(body, 'displayName', 80),
      username: strField(body, 'username', 40),
      initials: strField(body, 'initials', 3),
      email: nullableStr(body, 'email', 200),
      color: strField(body, 'color', 20),
      role: body.role === undefined ? undefined : roleField(body.role),
      deactivated: boolField(body, 'deactivated'),
    })
    return c.json(memberDto(member))
  })

  // ---- Profile pictures ----
  const avatarOwner = (c: Parameters<typeof requireActor>[0]) => {
    if (c.req.header('x-embed-token')) throw new HttpError(401, 'unauthenticated', 'Embed links cannot change profiles')
    return requireActor(c)
  }
  app.patch('/api/profile', async (c) => {
    const actor = avatarOwner(c)
    const body = await readJson(c)
    const member = updateOwnProfile(ctx, actor, actor.member.id, {
      displayName: strField(body, 'displayName', 80),
      username: strField(body, 'username', 40),
    })
    return c.json(memberDto(member))
  })
  app.patch('/api/members/:id/profile', async (c) => {
    const actor = avatarOwner(c)
    const body = await readJson(c)
    const member = updateOwnProfile(ctx, actor, c.req.param('id'), {
      displayName: strField(body, 'displayName', 80),
      username: strField(body, 'username', 40),
    })
    return c.json(memberDto(member))
  })
  const readAvatarUpload = async (c: Parameters<typeof requireActor>[0]) => {
    const declared = Number(c.req.header('content-length') || 0)
    // The cropped square plus, for a new photo, the uncropped original (each up to 25 MB).
    if (declared > AVATAR_MAX_BYTES * 2 + 256 * 1024) throw badRequest('Profile pictures must be 25 MB or smaller')
    let form: Record<string, unknown>
    try {
      form = await c.req.parseBody({ all: false })
    } catch {
      throw badRequest('Choose an image file')
    }
    const file = form.file
    if (!(file instanceof File)) throw badRequest('Choose an image file')
    if (file.size > AVATAR_MAX_BYTES) throw badRequest('Profile pictures must be 25 MB or smaller')
    const original = form.original
    if (original !== undefined && !(original instanceof File)) throw badRequest('Choose an image file')
    if (original instanceof File && original.size > AVATAR_MAX_BYTES) throw badRequest('Profile pictures must be 25 MB or smaller')
    const crop = typeof form.crop === 'string' ? form.crop : null
    if (crop && crop.length > 500) throw badRequest('Crop settings are not valid')
    return {
      bytes: new Uint8Array(await file.arrayBuffer()),
      type: file.type,
      original: original instanceof File ? new Uint8Array(await original.arrayBuffer()) : null,
      crop,
      recrop: form.recrop === '1',
    }
  }
  app.post('/api/members/:id/avatar', async (c) => {
    const actor = avatarOwner(c)
    const upload = await readAvatarUpload(c)
    return c.json(
      memberDto(
        await setAvatar(ctx, actor, c.req.param('id'), upload.bytes, upload.type, {
          original: upload.original,
          crop: upload.crop,
          recrop: upload.recrop,
        }),
      ),
    )
  })
  app.get('/api/members/:id/avatar-edit', (c) => {
    const actor = avatarOwner(c)
    c.header('cache-control', 'no-store')
    return c.json(avatarEditInfo(ctx, actor, c.req.param('id')))
  })
  app.get('/api/members/:id/avatar-original', async (c) => {
    const actor = avatarOwner(c)
    const opened = openAvatarOriginal(ctx, actor, c.req.param('id'))
    const data = await fsp.readFile(opened.absolutePath)
    return c.body(data, 200, {
      'content-type': opened.mime,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    })
  })
  app.delete('/api/members/:id/avatar', async (c) => {
    const actor = avatarOwner(c)
    return c.json(memberDto(await clearAvatar(ctx, actor, c.req.param('id'))))
  })
  const sendAvatar = async (c: any, id: string) => {
    const opened = openAvatar(ctx, id)
    const data = await fsp.readFile(opened.absolutePath)
    return c.body(data, 200, {
      'content-type': opened.mime,
      'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    })
  }
  app.get('/files/avatars/:id', async (c) => {
    requireActor(c)
    return sendAvatar(c, c.req.param('id'))
  })

  // ---- Admin Console: workspace user management (workspace admins only) ----
  const adminActor = (c: Parameters<typeof requireActor>[0]) => {
    // Embed links are read-only board views; they never reach admin routes.
    if (c.req.header('x-embed-token') || c.req.query('token')) {
      throw new HttpError(401, 'unauthenticated', 'Embed links cannot use the Admin Console')
    }
    const actor = requireActor(c)
    requireWorkspaceAdmin(actor)
    return actor
  }
  const boardList = (value: unknown): { boardId: string; role: Role }[] | undefined => {
    if (value === undefined || value === null) return undefined
    if (!Array.isArray(value)) throw badRequest('boards must be a list')
    return value.map((item) => {
      if (!item || typeof item !== 'object' || typeof (item as any).boardId !== 'string') throw badRequest('Each board needs a boardId')
      return { boardId: (item as any).boardId, role: (item as any).role === undefined ? 'member' : roleValue((item as any).role, 'Board role') }
    })
  }

  // ---- Admin Console: enterprise co-branding (installation label and enterprise logo) ----
  const brandingAdmin = (c: Parameters<typeof requireActor>[0]) => {
    const actor = adminActor(c)
    if (c.get('auth')?.apiToken) throw forbidden('Sign in to Woodstack to change branding. API tokens cannot be used for this.')
    return actor
  }
  app.get('/api/admin/branding', (c) => {
    brandingAdmin(c)
    return c.json(adminBrandingState(ctx))
  })
  app.patch('/api/admin/branding', async (c) => {
    const actor = brandingAdmin(c)
    const body = await readJson(c)
    const hasLabel = 'instanceLabel' in body
    const hasAccent = 'defaultAccent' in body
    if (!hasLabel && !hasAccent) throw badRequest('instanceLabel or defaultAccent is required (use an empty string or null to clear)')
    if (hasLabel) setAdminInstanceLabel(ctx, actor, body.instanceLabel)
    if (hasAccent) setAdminDefaultAccent(ctx, actor, body.defaultAccent)
    return c.json(adminBrandingState(ctx))
  })
  app.post('/api/admin/branding/logo', async (c) => {
    const actor = brandingAdmin(c)
    const declared = Number(c.req.header('content-length') || 0)
    if (declared > INSTANCE_LOGO_MAX_BYTES + 64 * 1024) throw badRequest('Logo images must be 2 MB or smaller')
    let form: Record<string, unknown>
    try {
      form = await c.req.parseBody({ all: false })
    } catch {
      throw badRequest('Send the logo as multipart form data')
    }
    const file = form.file ?? form.logo
    if (!(file instanceof File)) throw badRequest('Choose a logo image to upload')
    if (file.size > INSTANCE_LOGO_MAX_BYTES) throw badRequest('Logo images must be 2 MB or smaller')
    const bytes = new Uint8Array(await file.arrayBuffer())
    return c.json(saveInstanceLogo(ctx, actor, bytes), 201)
  })
  app.delete('/api/admin/branding/logo', (c) => {
    const actor = brandingAdmin(c)
    return c.json(deleteInstanceLogo(ctx, actor))
  })

  app.get('/api/admin/sso', (c) => {
    adminActor(c)
    const origin = new URL(c.req.url).origin
    return c.json(getAdminOidcConfig(ctx, origin))
  })

  const saveAdminSso: MiddlewareHandler<AppEnv> = async (c) => {
    const actor = adminActor(c)
    const body = await readJson(c)
    const origin = new URL(c.req.url).origin
    const allowedDomains =
      typeof body.allowedDomains === 'string' ? body.allowedDomains.slice(0, 1000) : stringList(body, 'allowedDomains')
    return c.json(
      updateAdminOidcConfig(
        ctx,
        actor,
        {
          enabled: boolField(body, 'enabled'),
          preset: strField(body, 'preset', 40),
          providerPreset: strField(body, 'providerPreset', 40),
          displayName: strField(body, 'displayName', 80),
          issuer: strField(body, 'issuer', 500),
          issuerUrl: strField(body, 'issuerUrl', 500),
          tenantHint: strField(body, 'tenantHint', 200),
          oktaDomain: strField(body, 'oktaDomain', 200),
          oktaAuthServer: strField(body, 'oktaAuthServer', 20),
          clientId: strField(body, 'clientId', 256),
          clientSecret: body.clientSecret === null ? null : typeof body.clientSecret === 'string' ? body.clientSecret.slice(0, 2048) : undefined,
          clearClientSecret: boolField(body, 'clearClientSecret'),
          scopes: strField(body, 'scopes', 300),
          allowedDomains,
          jitProvisioning: boolField(body, 'jitProvisioning'),
          autoProvision: boolField(body, 'autoProvision'),
          defaultRole: strField(body, 'defaultRole', 20),
          enforceSso: boolField(body, 'enforceSso'),
        },
        process.env,
        origin,
      ),
    )
  }

  app.put('/api/admin/sso', saveAdminSso)
  app.patch('/api/admin/sso', saveAdminSso)

  app.post('/api/admin/sso/test', async (c) => {
    adminActor(c)
    const body = await readJson(c).catch(() => ({} as Record<string, unknown>))
    const result = await testOidcDiscovery(
      ctx,
      {
        issuer: strField(body, 'issuer', 500),
        issuerUrl: strField(body, 'issuerUrl', 500),
        preset: strField(body, 'preset', 40) ?? strField(body, 'providerPreset', 40),
        tenantHint: strField(body, 'tenantHint', 200),
        oktaDomain: strField(body, 'oktaDomain', 200),
        oktaAuthServer: strField(body, 'oktaAuthServer', 20),
      },
      oidcFetch,
    )
    return c.json(result)
  })

  app.delete('/api/admin/sso', (c) => {
    const actor = adminActor(c)
    const origin = new URL(c.req.url).origin
    return c.json(deleteAdminOidcConfig(ctx, actor, origin))
  })

  app.get('/api/admin/rate-limits', (c) => {
    const actor = adminActor(c)
    return c.json(getRateLimitSettings(ctx, actor))
  })

  app.put('/api/admin/rate-limits', async (c) => {
    const actor = adminActor(c)
    const body = await readJson(c)
    return c.json(updateRateLimitSettings(ctx, actor, body))
  })

  app.get('/api/admin/users', (c) => {
    adminActor(c)
    return c.json({ users: listAdminUsers(ctx), boards: adminBoards(ctx), roles: ['admin', 'member', 'observer'] })
  })

  app.post('/api/admin/users', async (c) => {
    const actor = adminActor(c)
    const body = await readJson(c)
    const user = adminCreateUser(ctx, actor, {
      displayName: strField(body, 'displayName', 80),
      email: nullableStr(body, 'email', 200),
      username: strField(body, 'username', 40),
      role: body.role === undefined ? undefined : roleValue(body.role, 'Workspace role'),
      boards: boardList(body.boards),
    })
    return c.json(user, 201)
  })

  app.patch('/api/admin/users/:id', async (c) => {
    const actor = adminActor(c)
    const body = await readJson(c)
    const user = adminUpdateUser(ctx, actor, c.req.param('id'), {
      displayName: strField(body, 'displayName', 80),
      email: nullableStr(body, 'email', 200),
      username: strField(body, 'username', 40),
      role: body.role === undefined ? undefined : roleValue(body.role, 'Workspace role'),
      status: body.status === undefined ? undefined : statusValue(body.status),
    })
    return c.json(user)
  })

  app.put('/api/admin/users/:id/boards/:boardId', async (c) => {
    const actor = adminActor(c)
    const body = await readJson(c)
    return c.json(adminSetBoardRole(ctx, actor, c.req.param('id'), c.req.param('boardId'), roleValue(body.role, 'Board role')))
  })

  app.delete('/api/admin/users/:id/boards/:boardId', (c) => {
    const actor = adminActor(c)
    return c.json(adminSetBoardRole(ctx, actor, c.req.param('id'), c.req.param('boardId'), null))
  })

  app.delete('/api/admin/users/:id', async (c) => {
    const actor = adminActor(c)
    const body = await readJson(c)
    const confirm = strField(body, 'confirmUsername', 60) ?? c.req.query('confirm') ?? undefined
    try {
      return c.json(adminDeleteUser(ctx, actor, c.req.param('id'), confirm))
    } catch (err) {
      // Admin delete failures are rare and matter, so they always leave a line in server.log.
      console.error('[admin] delete user ' + c.req.param('id') + ' failed:', err instanceof Error ? err.message : err)
      throw err
    }
  })

  // ---- Admin: First-Class AI Agent Members ----
  app.get('/api/admin/agents', (c) => {
    const actor = requireActor(c)
    requireWorkspaceAdmin(actor)
    return c.json({ agents: listAgentMembers(ctx, { includeDeactivated: true }) }, 200, { 'cache-control': 'no-store' })
  })

  app.post('/api/admin/agents', async (c) => {
    const actor = requireActor(c)
    requireWorkspaceAdmin(actor)
    const body = await readJson(c, 32_000)
    const created = createAgentMember(ctx, actor, {
      name: typeof body.name === 'string' ? body.name : undefined,
      username: typeof body.username === 'string' ? body.username : undefined,
      role: typeof body.role === 'string' ? body.role : undefined,
      color: typeof body.color === 'string' ? body.color : undefined,
      agentMeta: body.agentMeta,
      mintToken: body.mintToken === true,
      tokenName: typeof body.tokenName === 'string' ? body.tokenName : undefined,
      tokenScopes: body.tokenScopes,
      tokenExpiresInDays: body.tokenExpiresInDays,
      boardIds: Array.isArray(body.boardIds) ? body.boardIds.filter((x): x is string => typeof x === 'string') : undefined,
      scopeTokenToBoards: body.scopeTokenToBoards === true,
    })
    return c.json(created, 201, { 'cache-control': 'no-store' })
  })

  app.patch('/api/admin/agents/:id', async (c) => {
    const actor = requireActor(c)
    requireWorkspaceAdmin(actor)
    const body = await readJson(c, 32_000)
    const agent = updateAgentMember(ctx, actor, c.req.param('id'), {
      name: typeof body.name === 'string' ? body.name : undefined,
      role: typeof body.role === 'string' ? body.role : undefined,
      agentMeta: 'agentMeta' in body ? body.agentMeta : undefined,
      active: typeof body.active === 'boolean' ? body.active : undefined,
      status: typeof body.status === 'string' ? body.status : undefined,
    })
    return c.json({ agent }, 200, { 'cache-control': 'no-store' })
  })

  app.post('/api/admin/agents/:id/tokens', async (c) => {
    const actor = requireActor(c)
    requireWorkspaceAdmin(actor)
    const body = await readJson(c, 16_000)
    const created = mintAgentToken(ctx, actor, c.req.param('id'), {
      name: typeof body.name === 'string' ? body.name : undefined,
      scopes: body.scopes,
      expiresInDays: body.expiresInDays,
      allowedBoardIds: body.allowedBoardIds,
      boardIds: body.boardIds,
      workspaceScope: body.workspaceScope,
    })
    return c.json({ token: created.token, info: created.info }, 201, { 'cache-control': 'no-store' })
  })

  app.delete('/api/admin/agents/:id/tokens/:tokenId', (c) => {
    const actor = requireActor(c)
    requireWorkspaceAdmin(actor)
    const token = revokeAgentToken(ctx, actor, c.req.param('id'), c.req.param('tokenId'))
    return c.json({ token }, 200, { 'cache-control': 'no-store' })
  })

    app.get('/api/admin/audit', (c) => {
    adminActor(c)
    const limit = Number(c.req.query('limit') ?? 100)
    return c.json({ entries: listAudit(ctx, Number.isFinite(limit) ? limit : 100) })
  })

  // ---- Sprint #4: Agent Approval Gates (Control Plane) & Unified Audit Log ----
  app.get('/api/admin/approval-policy', (c) => {
    adminActor(c)
    return c.json({ policy: getWorkspaceApprovalPolicy(ctx) })
  })

  app.put('/api/admin/approval-policy', async (c) => {
    const actor = adminActor(c)
    const body = await readJson(c, 16_000)
    const gates = (body.gates && typeof body.gates === 'object' ? body.gates : body) as Record<string, unknown>
    return c.json({ policy: setWorkspaceApprovalPolicy(ctx, actor, gates as any) })
  })

  app.get('/api/boards/:id/approval-policy', (c) => {
    const actor = requireActor(c)
    requireBoardAccess(ctx, actor.member, c.req.param('id'), 'view')
    return c.json({ policy: getBoardApprovalPolicy(ctx, c.req.param('id')) })
  })

  app.put('/api/boards/:id/approval-policy', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c, 16_000)
    const mode = body.mode === 'custom' ? 'custom' : 'inherit'
    const gates = body.gates && typeof body.gates === 'object' ? (body.gates as Record<string, unknown>) : undefined
    return c.json({ policy: setBoardApprovalPolicy(ctx, actor, c.req.param('id'), { mode, gates: gates as any }) })
  })

  app.get('/api/boards/:boardId/proposals', (c) => {
    const actor = requireActor(c)
    const status = (c.req.query('status') ?? 'all') as any
    const agentMemberId = c.req.query('agent_member_id') ?? undefined
    const limit = Number(c.req.query('limit') ?? 100)
    const proposals = listProposals(ctx, actor, {
      boardId: c.req.param('boardId'),
      status,
      agentMemberId,
      limit: Number.isFinite(limit) ? limit : 100,
    })
    return c.json({ proposals, pendingCount: proposals.filter((p) => p.status === 'pending').length })
  })

  app.get('/api/proposals', (c) => {
    const actor = requireActor(c)
    const status = (c.req.query('status') ?? 'all') as any
    const boardId = c.req.query('board_id') ?? undefined
    const agentMemberId = c.req.query('agent_member_id') ?? undefined
    const limit = Number(c.req.query('limit') ?? 100)
    const proposals = listProposals(ctx, actor, {
      boardId,
      status,
      agentMemberId,
      limit: Number.isFinite(limit) ? limit : 100,
    })
    return c.json({ proposals, pendingCount: proposals.filter((p) => p.status === 'pending').length })
  })

  app.get('/api/proposals/:id', (c) => {
    const actor = requireActor(c)
    return c.json({ proposal: getProposal(ctx, actor, c.req.param('id')) })
  })

  app.post('/api/proposals/:id/approve', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c, 16_000).catch(() => ({} as Record<string, unknown>))
    const note = strField(body, 'note', 500)
    const proposal = await approveProposal(ctx, actor, c.req.param('id'), note)
    return c.json({ proposal })
  })

  app.post('/api/proposals/:id/reject', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c, 16_000).catch(() => ({} as Record<string, unknown>))
    const note = strField(body, 'note', 500)
    const proposal = rejectProposal(ctx, actor, c.req.param('id'), note)
    return c.json({ proposal })
  })

  app.post('/api/proposals/:id/undo', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c, 16_000).catch(() => ({} as Record<string, unknown>))
    const note = strField(body, 'note', 500)
    const proposal = undoProposal(ctx, actor, c.req.param('id'), note)
    return c.json({ proposal })
  })

  app.get('/api/audit-log', (c) => {
    const actor = requireActor(c)
    const rawActorType = c.req.query('actor_type')
    const actorType =
      rawActorType === 'human' || rawActorType === 'agent' || rawActorType === 'system' || rawActorType === 'all'
        ? rawActorType
        : 'all'
    const limit = Number(c.req.query('limit') ?? 50)
    const offset = Number(c.req.query('offset') ?? 0)
    const result = queryAuditLog(ctx, actor, {
      actorType,
      memberId: c.req.query('member_id') ?? undefined,
      actionType: c.req.query('action_type') ?? undefined,
      boardId: c.req.query('board_id') ?? undefined,
      q: c.req.query('q') ?? undefined,
      limit: Number.isFinite(limit) ? limit : 50,
      offset: Number.isFinite(offset) ? offset : 0,
    })
    return c.json(result)
  })

  // ---- Control Tower & Live Comms (ATC Radio) ----
  app.get('/api/control-tower', (c) => {
    const actor = requireActor(c)
    return c.json(getControlTowerSnapshot(ctx, actor.member))
  })

  app.post('/api/comms/transmissions', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c, 32_000)
    const rawFreqType = strField(body, 'frequencyType', 32)
    const frequencyType =
      rawFreqType === 'agent' ||
      rawFreqType === 'directed' ||
      rawFreqType === 'board' ||
      rawFreqType === 'sector' ||
      rawFreqType === 'all'
        ? rawFreqType
        : undefined
    const rawMode = strField(body, 'mode', 20)
    const mode =
      rawMode === 'voice' || rawMode === 'text' || rawMode === 'ptt' || rawMode === 'open_mic'
        ? rawMode
        : undefined
    const result = sendCommsTransmission(ctx, actor, {
      frequencyType,
      frequency:
        body.frequency && typeof body.frequency === 'object' && !Array.isArray(body.frequency)
          ? (body.frequency as any)
          : undefined,
      targetAgentId: strField(body, 'targetAgentId', 80),
      boardId: strField(body, 'boardId', 80),
      cardId: strField(body, 'cardId', 80),
      text: strField(body, 'text', 4000) ?? '',
      mode,
      confirmAllCall: body.confirmAllCall === true,
    })
    return c.json(result, 201)
  })

  app.post('/api/comms/readback', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c, 32_000)
    const rawIntent = strField(body, 'intent', 40)
    const validIntents = new Set([
      'routine',
      'bulk_update',
      'schedule_shift',
      'move_done_blocked',
      'delete_card',
      'deploy',
      'external_send',
      'permission_change',
      'all_call',
    ])
    const result = ingestCommsReadback(ctx, actor, {
      transmissionId: strField(body, 'transmissionId', 80),
      agentMemberId: strField(body, 'agentMemberId', 80),
      boardId: strField(body, 'boardId', 80),
      cardId: strField(body, 'cardId', 80),
      text: strField(body, 'text', 4000) ?? '',
      intent: rawIntent && validIntents.has(rawIntent) ? (rawIntent as any) : undefined,
      proposalId: strField(body, 'proposalId', 80),
      audioUrl: strField(body, 'audioUrl', 500),
    })
    return c.json(result, 201)
  })

  app.post('/api/admin/agents/:id/pause', async (c) => {
    const actor = adminActor(c)
    const body = await readJson(c, 8_000).catch(() => ({} as Record<string, unknown>))
    const paused = typeof body.paused === 'boolean' ? body.paused : undefined
    return c.json(setAgentPaused(ctx, actor, c.req.param('id'), paused))
  })

  // ---- Feedback: feature requests and bug reports (migration 8) ----
  app.post('/api/feedback', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c, 40_000)
    const feedback = createFeedback(ctx, actor, {
      kind: body.kind,
      title: body.title,
      details: body.details,
      pagePath: body.pagePath,
      boardId: body.boardId,
    })
    return c.json({ feedback }, 201)
  })

  app.get('/api/feedback', (c) => {
    const actor = requireActor(c)
    const result = listFeedback(ctx, actor, { status: c.req.query('status') ?? null })
    return c.json({ feedback: result.items, scope: result.scope })
  })

  app.patch('/api/feedback/:id', async (c) => {
    const actor = adminActor(c)
    const body = await readJson(c, 20_000)
    const feedback = updateFeedback(ctx, actor, c.req.param('id'), { status: body.status, adminNote: body.adminNote })
    return c.json({ feedback })
  })

  app.get('/api/admin/invites', (c) => {
    adminActor(c)
    return c.json({
      invites: listInvites(ctx),
      members: listMembers(ctx, { includeDeactivated: true }).map(memberDto),
    })
  })

  app.post('/api/admin/invites', async (c) => {
    const actor = adminActor(c)
    const body = await readJson(c)
    const email = strField(body, 'email', 200) ?? ''
    const role = body.role === undefined ? undefined : roleValue(body.role, 'Workspace role')
    const created = createInvite(ctx, actor, { email, role })
    const forwardedProto = ctx.config.trustProxy ? c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() : undefined
    const forwardedHost = ctx.config.trustProxy ? c.req.header('x-forwarded-host')?.split(',')[0]?.trim() : undefined
    const reqUrl = new URL(c.req.url)
    const proto = forwardedProto || reqUrl.protocol.replace(':', '')
    const host = forwardedHost || c.req.header('host') || reqUrl.host
    const base = ctx.config.basePath === '/' ? '' : ctx.config.basePath.replace(/\/$/, '')
    const path = `${base}${created.path}`
    const url = `${proto}://${host}${path}`
    return c.json({ invite: created.invite, token: created.token, path, url }, 201, { 'cache-control': 'no-store' })
  })

  app.delete('/api/admin/invites/:id', (c) => {
    const actor = adminActor(c)
    const invite = revokeInvite(ctx, actor, c.req.param('id'))
    return c.json({ ok: true, invite })
  })

  app.patch('/api/admin/members/:id', async (c) => {
    const actor = adminActor(c)
    const body = await readJson(c)
    const member = adminPatchMember(ctx, actor, c.req.param('id'), {
      role: body.role === undefined ? undefined : roleValue(body.role, 'Workspace role'),
      active: boolField(body, 'active'),
      email: body.email === undefined ? undefined : nullableStr(body, 'email', 200),
      password: typeof body.password === 'string' ? body.password : undefined,
    })
    return c.json(memberDto(member))
  })

  const setMemberPasswordHandler = async (c: Parameters<typeof adminActor>[0]) => {
    const actor = adminActor(c)
    const body = await readJson(c)
    const password = typeof body.password === 'string' ? body.password : typeof body.newPassword === 'string' ? body.newPassword : ''
    const member = adminSetMemberPassword(ctx, actor, c.req.param('id') ?? '', password)
    return c.json({ ok: true, member: memberDto(member) })
  }
  app.post('/api/admin/members/:id/password', setMemberPasswordHandler)
  app.post('/api/admin/users/:id/password', setMemberPasswordHandler)

  // ---- Custom themes (Theme designer in Board settings > Board theme) ----
  const themeWriter = (c: Parameters<typeof requireActor>[0]) => {
    if (c.req.header('x-embed-token') || c.req.query('token')) {
      throw new HttpError(401, 'unauthenticated', 'Embed links cannot change themes')
    }
    const actor = requireActor(c)
    requireWriteRole(actor, 'Read-only viewers cannot change custom themes')
    return actor
  }

  app.get('/api/themes/custom', (c) => {
    requireActor(c)
    return c.json({ themes: listCustomThemes(ctx) })
  })

  app.post('/api/themes/custom', async (c) => {
    const actor = themeWriter(c)
    const body = await readJson(c)
    return c.json(createCustomTheme(ctx, actor, { name: body.name, tokens: body.tokens }), 201)
  })

  app.patch('/api/themes/custom/:id', async (c) => {
    const actor = themeWriter(c)
    const body = await readJson(c)
    const input: { name?: unknown; tokens?: unknown } = {}
    if ('name' in body) input.name = body.name
    if ('tokens' in body) input.tokens = body.tokens
    return c.json(updateCustomTheme(ctx, actor, c.req.param('id'), input))
  })

  app.delete('/api/themes/custom/:id', (c) => {
    const actor = themeWriter(c)
    return c.json(deleteCustomTheme(ctx, actor, c.req.param('id')))
  })

  app.get('/api/boards', (c) => {
    const actor = requireActor(c)
    const archived = c.req.query('archived')
    const templates = c.req.query('templates')
    return c.json({
      customThemes: listCustomThemes(ctx),
      boards: listVisibleBoards(ctx, actor.member, {
        archived: archived === 'only' ? 'only' : archived === 'include' ? 'include' : 'exclude',
        templates: templates === 'only' ? 'only' : templates === 'exclude' ? 'exclude' : 'include',
      }),
    })
  })

  app.post('/api/boards', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const title = strField(body, 'title', 200)
    if (!title?.trim()) throw badRequest('A board title is required')
    const board = createBoard(ctx, actor, {
      title,
      description: strField(body, 'description', 5000),
      visibility: visibilityField(body),
      color: strField(body, 'color', 20),
      miroUrl: nullableStr(body, 'miroUrl', 2000),
      template: strField(body, 'template', 80) ?? 'standard',
      includeSidelined: boolField(body, 'includeSidelined'),
      isTemplate: boolField(body, 'isTemplate'),
      theme: strField(body, 'theme', 64),
    })
    return c.json(board, 201)
  })

  app.get('/api/boards/:id', (c) => {
    const actor = requireActor(c)
    const snapshot = getSnapshot(ctx, actor.member, c.req.param('id'))
    // Someone is looking at the board: pull Miro changes in the background (throttled).
    if (!c.req.header('x-embed-token') && !c.req.query('token')) scheduleMiroSyncFromActivity(ctx, c.req.param('id'), 'board opened')
    return c.json(snapshot)
  })

  // ---- On-demand Miro sync (boards listed in WAYPOINT_SYNC_BOARD_IDS) ----
  app.get('/api/boards/:id/miro-sync', (c) => {
    const actor = requireActor(c)
    const boardId = c.req.param('id')
    requireBoardAccess(ctx, actor.member, boardId, 'view')
    return c.json(getMiroSyncStatus(boardId), 200, { 'cache-control': 'no-store' })
  })

  app.post('/api/boards/:id/miro-sync', async (c) => {
    const actor = requireActor(c)
    if (c.req.header('x-embed-token') || c.req.query('token')) {
      throw new HttpError(401, 'unauthenticated', 'Embed links cannot start a Miro sync')
    }
    const boardId = c.req.param('id')
    requireBoardAccess(ctx, actor.member, boardId, 'edit')
    if (!isMiroSyncBoard(boardId)) throw badRequest('Miro sync is not set up for this board')
    const result = await triggerMiroSync(ctx, boardId, actor.member.display_name || actor.member.username || actor.member.id)
    return c.json({ ...result.status, triggered: result.triggered, cooldown: result.cooldown }, result.cooldown ? 200 : 202, {
      'cache-control': 'no-store',
    })
  })

  // Called only by the sync script on this machine. Cloudflare tunnel traffic also
  // arrives from loopback, but it always carries forwarding headers, so any such
  // header means the request came from outside and is refused.
  app.post('/api/internal/miro-sync-complete', async (c) => {
    const peer = peerIp(c)
    const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1'
    const forwarded =
      c.req.header('x-forwarded-for') !== undefined ||
      c.req.header('cf-connecting-ip') !== undefined ||
      c.req.header('x-forwarded-host') !== undefined ||
      c.req.header('x-real-ip') !== undefined ||
      c.req.header('forwarded') !== undefined
    if (!loopback || forwarded) return c.json({ error: 'forbidden', message: 'Local requests only' }, 403)
    const body = await readJson(c, 20_000)
    const boardId = typeof body.boardId === 'string' ? body.boardId : ''
    if (!isMiroSyncBoard(boardId)) throw badRequest('Miro sync is not set up for this board')
    return c.json({ ok: true, status: recordMiroSyncComplete(ctx, boardId, body) })
  })

  // ---- Real-time AI Project Builder (Timeline & Gantt) ----
  const isStrictLoopback = (c: import('hono').Context<AppEnv>): boolean => {
    const peer = peerIp(c)
    const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1'
    const forwarded =
      c.req.header('x-forwarded-for') !== undefined ||
      c.req.header('cf-connecting-ip') !== undefined ||
      c.req.header('x-forwarded-host') !== undefined ||
      c.req.header('x-real-ip') !== undefined ||
      c.req.header('forwarded') !== undefined
    return loopback && !forwarded
  }

  app.get('/api/boards/:id/ai-pm', (c) => {
    const actor = requireActor(c)
    const boardId = c.req.param('id')
    requireBoardAccess(ctx, actor.member, boardId, 'view')
    return c.json({ jobs: listAiPmJobs(boardId) }, 200, { 'cache-control': 'no-store' })
  })

  app.post('/api/boards/:id/ai-pm', async (c) => {
    const actor = requireActor(c)
    if (c.req.header('x-embed-token') || c.req.query('token')) {
      throw new HttpError(401, 'unauthenticated', 'Embed links cannot run the AI Project Builder')
    }
    const boardId = c.req.param('id')
    const body = await readJson(c, 32_000)
    const prompt = typeof body.prompt === 'string' ? body.prompt : ''
    const { job } = submitAiPmPrompt(ctx, actor, boardId, prompt)
    return c.json({ job }, 202, { 'cache-control': 'no-store' })
  })

  app.get('/api/internal/ai-pm-board/:boardId', (c) => {
    if (!isStrictLoopback(c)) return c.json({ error: 'forbidden', message: 'Local requests only' }, 403)
    return c.json(getAiPmBoardContext(ctx, c.req.param('boardId')), 200, { 'cache-control': 'no-store' })
  })

  app.post('/api/internal/ai-pm-status', async (c) => {
    if (!isStrictLoopback(c)) return c.json({ error: 'forbidden', message: 'Local requests only' }, 403)
    const body = await readJson(c, 32_000)
    const job = updateAiPmJobStatus(ctx, {
      requestId: typeof body.requestId === 'string' ? body.requestId : '',
      status: typeof body.status === 'string' ? body.status : '',
      message: body.message === null ? null : typeof body.message === 'string' ? body.message : undefined,
      summary: body.summary === null ? null : typeof body.summary === 'string' ? body.summary : undefined,
    })
    return c.json({ ok: true, job })
  })

  app.post('/api/internal/ai-pm-apply', async (c) => {
    if (!isStrictLoopback(c)) return c.json({ error: 'forbidden', message: 'Local requests only' }, 403)
    const body = await readJson(c, 512_000)
    const result = applyAiPmActions(ctx, {
      requestId: typeof body.requestId === 'string' ? body.requestId : undefined,
      boardId: typeof body.boardId === 'string' ? body.boardId : '',
      memberId: typeof body.memberId === 'string' ? body.memberId : undefined,
      actions: Array.isArray(body.actions) ? (body.actions as AiPmAction[]) : [],
      summary: typeof body.summary === 'string' ? body.summary : undefined,
    })
    return c.json(result)
  })

  app.get('/api/boards/:id/embed', (c) => {
    const actor = requireActor(c)
    return c.json(getEmbedInfo(ctx, actor.member, c.req.param('id')))
  })
  app.post('/api/boards/:id/embed', (c) => {
    const actor = requireActor(c)
    return c.json(ensureEmbedToken(ctx, actor.member, c.req.param('id')))
  })
  app.post('/api/boards/:id/embed/rotate', (c) => {
    const actor = requireActor(c)
    return c.json(rotateEmbedToken(ctx, actor.member, c.req.param('id')))
  })
  app.delete('/api/boards/:id/embed', (c) => {
    const actor = requireActor(c)
    return c.json(revokeEmbedToken(ctx, actor.member, c.req.param('id')))
  })

  app.patch('/api/boards/:id', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const boardId = c.req.param('id')
    let board: BoardSummary | null = null
    const background =
      'backgroundColor' in body || 'backgroundFit' in body || body.clearBackground === true
    if ('theme' in body) {
      const theme = strField(body, 'theme', 64)
      if (theme === undefined) throw badRequest('theme must be text')
      board = await setBoardTheme(ctx, actor, boardId, theme, { backgroundInRequest: background })
    }
    const hasCore = ['title', 'description', 'visibility', 'color', 'miroUrl', 'isTemplate', 'defaultView', 'viewPreset'].some((key) => key in body)
    let defaultView: BoardSummary['defaultView'] | undefined = undefined
    if ('defaultView' in body) {
      if (body.defaultView === null || body.defaultView === '') defaultView = null
      else if (isBoardDefaultView(body.defaultView)) defaultView = body.defaultView
      else throw badRequest('defaultView must be board, table, timeline, gantt, calendar, or null')
    }
    let viewPreset: BoardSummary['viewPreset'] | undefined = undefined
    if ('viewPreset' in body) {
      if (body.viewPreset === null || body.viewPreset === '') viewPreset = null
      else if (isBoardViewPreset(body.viewPreset)) viewPreset = body.viewPreset
      else throw badRequest('viewPreset must be trello, asana, monday, or null')
    }
    board = hasCore
      ? updateBoard(ctx, actor, boardId, {
          title: strField(body, 'title', 200),
          description: strField(body, 'description', 5000),
          visibility: visibilityField(body),
          color: strField(body, 'color', 20),
          miroUrl: nullableStr(body, 'miroUrl', 2000),
          isTemplate: boolField(body, 'isTemplate'),
          defaultView,
          viewPreset,
        })
      : (board ?? boardSummary(ctx, actor.member, boardId))
    if (background) {
      board = await setBoardBackground(ctx, actor, boardId, {
        color: 'backgroundColor' in body ? nullableStr(body, 'backgroundColor', 20) : undefined,
        fit: strField(body, 'backgroundFit', 20),
        clear: boolField(body, 'clearBackground') === true,
      })
    }
    return c.json(board)
  })
  app.post('/api/boards/:id/background', async (c) => {
    const actor = requireActor(c)
    const form = await c.req.parseBody({ all: false })
    const file = form.file
    if (!(file instanceof File)) throw badRequest('Choose an image')
    if (file.size > ctx.config.maxUploadMb * 1024 * 1024) throw badRequest(`Files must be ${ctx.config.maxUploadMb} MB or smaller`)
    const fit = typeof form.fit === 'string' ? form.fit : undefined
    const board = await setBoardBackground(ctx, actor, c.req.param('id'), {
      image: new Uint8Array(await file.arrayBuffer()),
      fit,
    })
    return c.json(board)
  })
  app.delete('/api/boards/:id/background', async (c) => {
    const actor = requireActor(c)
    return c.json(await setBoardBackground(ctx, actor, c.req.param('id'), { clear: true }))
  })
  app.get('/api/boards/:id/background', async (c) => {
    const actor = requireActor(c)
    const opened = openBoardBackground(ctx, actor.member, c.req.param('id'))
    const data = await fsp.readFile(opened.absolutePath)
    return c.body(data, 200, {
      'content-type': 'image/jpeg',
      'cache-control': 'private, max-age=300',
      'x-content-type-options': 'nosniff',
    })
  })

  // ---- Board thumbnails (Home page photo for each board) ----
  const readThumbnailUpload = async (c: Parameters<typeof requireActor>[0]) => {
    const declared = Number(c.req.header('content-length') || 0)
    if (declared > THUMBNAIL_MAX_BYTES + 64 * 1024) throw badRequest('Board thumbnails must be 25 MB or smaller')
    let form: Record<string, unknown>
    try {
      form = await c.req.parseBody({ all: false })
    } catch {
      throw badRequest('Choose an image file')
    }
    const file = form.file
    if (!(file instanceof File)) throw badRequest('Choose an image file')
    if (file.size > THUMBNAIL_MAX_BYTES) throw badRequest('Board thumbnails must be 25 MB or smaller')
    return new Uint8Array(await file.arrayBuffer())
  }
  app.post('/api/boards/:id/thumbnail', async (c) => {
    if (c.req.header('x-embed-token')) throw new HttpError(401, 'unauthenticated', 'Embed links cannot change boards')
    const actor = requireActor(c)
    const boardId = c.req.param('id')
    // A JSON body { url } links an external image; a multipart body uploads a file.
    if (/^application\/json\b/i.test(c.req.header('content-type') || '')) {
      const body = await readJson(c, 16 * 1024)
      await setBoardThumbnailUrl(ctx, actor, boardId, body.url)
      return c.json(boardSummary(ctx, actor.member, boardId))
    }
    await setBoardThumbnail(ctx, actor, boardId, await readThumbnailUpload(c))
    return c.json(boardSummary(ctx, actor.member, boardId))
  })
  app.delete('/api/boards/:id/thumbnail', async (c) => {
    if (c.req.header('x-embed-token')) throw new HttpError(401, 'unauthenticated', 'Embed links cannot change boards')
    const actor = requireActor(c)
    const boardId = c.req.param('id')
    await clearBoardThumbnail(ctx, actor, boardId)
    return c.json(boardSummary(ctx, actor.member, boardId))
  })
  app.get('/files/board-thumbnails/:id', async (c) => {
    const actor = requireActor(c)
    const opened = openBoardThumbnail(ctx, actor.member, c.req.param('id'))
    const data = await fsp.readFile(opened.absolutePath)
    return c.body(data, 200, {
      'content-type': opened.mime,
      'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    })
  })

  app.post('/api/boards/:id/archive', (c) => {
    const actor = requireActor(c)
    return c.json(setBoardArchived(ctx, actor, c.req.param('id'), true))
  })
  app.post('/api/boards/:id/restore', (c) => {
    const actor = requireActor(c)
    return c.json(setBoardArchived(ctx, actor, c.req.param('id'), false))
  })
  app.delete('/api/boards/:id', async (c) => {
    const actor = requireActor(c)
    await deleteBoard(ctx, actor, c.req.param('id'))
    return c.json({ ok: true })
  })
  app.post('/api/boards/:id/copy', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const title = strField(body, 'title', 200)
    if (!title?.trim()) throw badRequest('A title is required')
    return c.json(
      copyBoard(ctx, actor, c.req.param('id'), {
        title,
        includeCards: boolField(body, 'includeCards') !== false,
        visibility: visibilityField(body),
        color: strField(body, 'color', 20),
        asTemplate: boolField(body, 'asTemplate'),
        keepMembers: boolField(body, 'keepMembers'),
      }),
      201,
    )
  })
  app.post('/api/boards/:id/star', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    setStar(ctx, actor, c.req.param('id'), boolField(body, 'starred') !== false)
    return c.json(boardSummary(ctx, actor.member, c.req.param('id')))
  })
  app.get('/api/boards/:id/archive-items', (c) => {
    const actor = requireActor(c)
    return c.json(archivedItems(ctx, actor.member, c.req.param('id')))
  })
  app.get('/api/boards/:id/activity', (c) => {
    const actor = requireActor(c)
    const boardId = c.req.param('id')
    getSnapshot(ctx, actor.member, boardId)
    const before = Number(c.req.query('before'))
    return c.json({ entries: boardActivity(ctx, boardId, { before: Number.isFinite(before) && before > 0 ? before : undefined, limit: 80 }) })
  })
  app.post('/api/boards/:id/members', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const memberId = strField(body, 'memberId', 80)
    if (!memberId) throw badRequest('Choose a person')
    addBoardMember(ctx, actor, c.req.param('id'), memberId, body.role === undefined ? 'member' : roleField(body.role))
    return c.json(getSnapshot(ctx, actor.member, c.req.param('id')))
  })
  app.patch('/api/boards/:id/members/:memberId', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    updateBoardMember(ctx, actor, c.req.param('id'), c.req.param('memberId'), roleField(body.role))
    return c.json(getSnapshot(ctx, actor.member, c.req.param('id')))
  })
  app.delete('/api/boards/:id/members/:memberId', (c) => {
    const actor = requireActor(c)
    removeBoardMember(ctx, actor, c.req.param('id'), c.req.param('memberId'))
    return c.json(getSnapshot(ctx, actor.member, c.req.param('id')))
  })
  app.post('/api/boards/:id/labels', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const color = strField(body, 'color', 20)
    if (!color) throw badRequest('Choose a color')
    return c.json(createLabel(ctx, actor, c.req.param('id'), { name: strField(body, 'name', 60), color }), 201)
  })
  app.patch('/api/labels/:id', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    return c.json(updateLabel(ctx, actor, c.req.param('id'), { name: strField(body, 'name', 60), color: strField(body, 'color', 20) }))
  })
  app.delete('/api/labels/:id', (c) => {
    const actor = requireActor(c)
    deleteLabel(ctx, actor, c.req.param('id'))
    return c.json({ ok: true })
  })

  app.post('/api/boards/:id/lists', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const title = strField(body, 'title', 120)
    if (!title?.trim()) throw badRequest('A list title is required')
    return c.json(createList(ctx, actor, c.req.param('id'), { title, index: intField(body, 'index') }), 201)
  })
  app.patch('/api/lists/:id', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const title = strField(body, 'title', 120)
    const color = nullableStr(body, 'color', 20)
    const collapsed = boolField(body, 'collapsed')
    if (title !== undefined && !title.trim()) throw badRequest('A list title is required')
    if (title === undefined && color === undefined && collapsed === undefined) throw badRequest('Nothing to change')
    return c.json(updateList(ctx, actor, c.req.param('id'), { title, color, collapsed }))
  })
  app.post('/api/lists/:id/move', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const index = intField(body, 'index')
    if (index === undefined || index < 0) throw badRequest('An index is required')
    return c.json(moveList(ctx, actor, c.req.param('id'), index))
  })
  app.post('/api/lists/:id/archive', (c) => {
    const actor = requireActor(c)
    return c.json(setListArchived(ctx, actor, c.req.param('id'), true))
  })
  app.post('/api/lists/:id/restore', (c) => {
    const actor = requireActor(c)
    return c.json(setListArchived(ctx, actor, c.req.param('id'), false))
  })
  app.delete('/api/lists/:id', async (c) => {
    const actor = requireActor(c)
    await deleteList(ctx, actor, c.req.param('id'))
    return c.json({ ok: true })
  })
  app.post('/api/lists/:id/archive-cards', (c) => {
    const actor = requireActor(c)
    const ids = archiveAllCards(ctx, actor, c.req.param('id'))
    scheduleMiroSyncFromActivity(ctx, boardIdForList(ctx, c.req.param('id')), 'cards archived')
    return c.json({ ids })
  })
  app.post('/api/lists/:id/cards', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const title = strField(body, 'title', 20000)
    if (!title?.trim()) throw badRequest('A card title is required')
    const lines = title.split('\n').map((line) => line.trim()).filter(Boolean)
    if (lines.length > 50) throw badRequest('Add up to 50 cards at a time')
    const templateId = strField(body, 'templateId', 80)
    if (templateId && lines.length === 1) {
      const fromTemplate = createCardFromTemplate(ctx, actor, c.req.param('id'), templateId, lines[0])
      scheduleMiroSyncFromActivity(ctx, boardIdForList(ctx, c.req.param('id')), 'card created')
      return c.json({ cards: [fromTemplate] }, 201)
    }
    let index = intField(body, 'index')
    const cards = lines.map((line) => {
      const card = createCard(ctx, actor, c.req.param('id'), {
        title: line,
        index,
        description: lines.length === 1 ? strField(body, 'description', 50000) : undefined,
        startAt: lines.length === 1 ? (nullableStr(body, 'startAt', 40) ?? nullableStr(body, 'startDate', 40)) : undefined,
        dueAt: lines.length === 1 ? (nullableStr(body, 'dueAt', 40) ?? nullableStr(body, 'dueDate', 40)) : undefined,
        memberIds: lines.length === 1 ? stringList(body, 'memberIds') : undefined,
      })
      if (index !== undefined) index += 1
      return card
    })
    scheduleMiroSyncFromActivity(ctx, boardIdForList(ctx, c.req.param('id')), 'card created')
    return c.json({ cards }, 201)
  })

  app.get('/api/cards/:id', (c) => {
    const actor = requireActor(c)
    return c.json(getCardDetail(ctx, actor.member, c.req.param('id')))
  })
  app.patch('/api/cards/:id', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const patch = {
      title: strField(body, 'title', 500),
      description: strField(body, 'description', 50000),
      dueAt: nullableStr(body, 'dueAt', 40) !== undefined ? nullableStr(body, 'dueAt', 40) : nullableStr(body, 'dueDate', 40),
      dueComplete: boolField(body, 'dueComplete'),
      startAt: nullableStr(body, 'startAt', 40) !== undefined ? nullableStr(body, 'startAt', 40) : nullableStr(body, 'startDate', 40),
      miroUrl: nullableStr(body, 'miroUrl', 2000),
      coverAttachmentId: nullableStr(body, 'coverAttachmentId', 80),
      coverSize: (strField(body, 'coverSize', 20) === 'compact' ? 'compact' : strField(body, 'coverSize', 20) === 'banner' ? 'banner' : undefined) as 'compact' | 'banner' | undefined,
      coverColor: nullableStr(body, 'coverColor', 20),
      parentCardId: nullableStr(body, 'parentCardId', 80),
      percentComplete: intField(body, 'percentComplete'),
      isMilestone: boolField(body, 'isMilestone'),
      timelineOrder:
        body.timelineOrder === null
          ? null
          : typeof body.timelineOrder === 'number' && Number.isFinite(body.timelineOrder)
            ? body.timelineOrder
            : undefined,
      autoSchedule: boolField(body, 'autoSchedule'),
    }
    const updated = updateCard(ctx, actor, c.req.param('id'), patch)
    scheduleMiroSyncFromActivity(ctx, boardIdForCard(ctx, c.req.param('id')), 'card updated')
    return c.json(updated)
  })

  // Live Active-Work Presence endpoints (Machine-Speed Gantt)
  app.get('/api/boards/:boardId/active-work', (c) => {
    const actor = requireActor(c)
    return c.json({ activeWork: listBoardActiveWork(ctx, actor.member, c.req.param('boardId')) })
  })
  app.post('/api/cards/:cardId/active-work', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c, 16_000)
    const actionText = strField(body, 'actionText', 240) ?? strField(body, 'action_text', 240)
    const ttlSeconds = intField(body, 'ttlSeconds') ?? intField(body, 'ttl_seconds')
    const session = upsertCardActiveWork(ctx, actor, c.req.param('cardId'), { actionText, ttlSeconds })
    return c.json({ activeWork: session })
  })
  app.delete('/api/cards/:cardId/active-work', (c) => {
    const actor = requireActor(c)
    const targetActorMemberId = c.req.query('actorMemberId') ?? c.req.query('actor_member_id') ?? undefined
    return c.json(stopCardActiveWork(ctx, actor, c.req.param('cardId'), targetActorMemberId))
  })

  // spreadsheet / project-plan-style Timeline endpoints
  app.post('/api/boards/:id/timeline/tasks', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const boardId = c.req.param('id')
    const card = createTimelineTask(ctx, actor, boardId, {
      title: strField(body, 'title', 500) ?? '',
      listId: strField(body, 'listId', 80),
      parentCardId: nullableStr(body, 'parentCardId', 80),
      startAt: nullableStr(body, 'startAt', 40) !== undefined ? nullableStr(body, 'startAt', 40) : nullableStr(body, 'startDate', 40),
      dueAt: nullableStr(body, 'dueAt', 40) !== undefined ? nullableStr(body, 'dueAt', 40) : nullableStr(body, 'dueDate', 40),
      durationDays: intField(body, 'durationDays'),
      percentComplete: intField(body, 'percentComplete'),
      isMilestone: boolField(body, 'isMilestone'),
      insertAfterCardId: nullableStr(body, 'insertAfterCardId', 80),
      memberIds: Array.isArray(body.memberIds) ? body.memberIds.filter((x): x is string => typeof x === 'string') : undefined,
    })
    scheduleMiroSyncFromActivity(ctx, boardId, 'card created')
    return c.json(card, 201)
  })
  app.get('/api/boards/:id/dependencies', (c) => {
    const actor = requireActor(c)
    return c.json({ dependencies: listDependencies(ctx, actor.member, c.req.param('id')) })
  })
  app.post('/api/boards/:id/dependencies', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const input = {
      predecessorCardId: strField(body, 'predecessorCardId', 80) ?? '',
      successorCardId: strField(body, 'successorCardId', 80) ?? '',
      depType: strField(body, 'depType', 10) as 'FS' | 'SS' | 'FF' | 'SF' | undefined,
      lagDays: intField(body, 'lagDays'),
      autoSchedule: boolField(body, 'autoSchedule'),
    }
    const res = createDependency(ctx, actor, c.req.param('id'), input)
    return c.json(res, 201)
  })
  app.delete('/api/boards/:id/dependencies/:depId', (c) => {
    const actor = requireActor(c)
    return c.json(deleteDependency(ctx, actor, c.req.param('id'), c.req.param('depId')))
  })
  app.put('/api/cards/:id/predecessors', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const rawList = Array.isArray(body.predecessors) ? body.predecessors : []
    const predecessors = rawList.map((item: unknown) => {
      const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
      return {
        predecessorCardId: strField(obj, 'predecessorCardId', 80) ?? '',
        depType: strField(obj, 'depType', 10) as 'FS' | 'SS' | 'FF' | 'SF' | undefined,
        lagDays: intField(obj, 'lagDays'),
      }
    })
    const input = { predecessors, autoSchedule: boolField(body, 'autoSchedule') }
    return c.json(replaceCardPredecessors(ctx, actor, c.req.param('id'), input))
  })
  app.post('/api/cards/:id/move', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const listId = strField(body, 'listId', 80)
    const index = intField(body, 'index')
    if (!listId || index === undefined || index < 0) throw badRequest('Choose a list and a position')
    const card = moveCard(ctx, actor, c.req.param('id'), { listId, index })
    await pushCardStatus(ctx, actor, card.id)
    scheduleMiroSyncFromActivity(ctx, boardIdForCard(ctx, c.req.param('id')), 'card moved')
    return c.json(card)
  })
  app.post('/api/boards/:boardId/cards/bulk-move', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c, 256_000)
    const targetListId = strField(body, 'targetListId', 80) ?? strField(body, 'listId', 80)
    if (!targetListId) throw badRequest('Choose a destination list')
    const result = bulkMoveCards(ctx, actor, c.req.param('boardId'), {
      cardIds: Array.isArray(body.cardIds) ? (body.cardIds as string[]) : [],
      targetListId,
      index: intField(body, 'index') ?? intField(body, 'position'),
    })
    return c.json(result)
  })
  app.post('/api/boards/:boardId/cards/bulk-copy', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c, 256_000)
    const targetListId = strField(body, 'targetListId', 80) ?? strField(body, 'listId', 80)
    if (!targetListId) throw badRequest('Choose a destination list')
    const result = bulkCopyCards(ctx, actor, c.req.param('boardId'), {
      cardIds: Array.isArray(body.cardIds) ? (body.cardIds as string[]) : [],
      targetListId,
      index: intField(body, 'index') ?? intField(body, 'position'),
      keepChecklists: boolField(body, 'keepChecklists'),
      keepAttachments: boolField(body, 'keepAttachments'),
      keepMembers: boolField(body, 'keepMembers'),
      keepLabels: boolField(body, 'keepLabels'),
    })
    return c.json(result, 201)
  })

  app.post('/api/cards/:id/copy', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const listId = strField(body, 'listId', 80)
    if (!listId) throw badRequest('Choose a list')
    const copied = copyCard(ctx, actor, c.req.param('id'), {
        listId,
        index: intField(body, 'index'),
        title: strField(body, 'title', 500),
        keepChecklists: boolField(body, 'keepChecklists'),
        keepAttachments: boolField(body, 'keepAttachments'),
        keepMembers: boolField(body, 'keepMembers'),
        keepLabels: boolField(body, 'keepLabels'),
      })
    scheduleMiroSyncFromActivity(ctx, boardIdForCard(ctx, c.req.param('id')), 'card copied')
    return c.json(copied, 201)
  })
  app.post('/api/cards/:id/archive', (c) => {
    const actor = requireActor(c)
    const card = setCardArchived(ctx, actor, c.req.param('id'), true)
    scheduleMiroSyncFromActivity(ctx, boardIdForCard(ctx, c.req.param('id')), 'card archived')
    return c.json(card)
  })
  app.post('/api/cards/:id/restore', (c) => {
    const actor = requireActor(c)
    const card = setCardArchived(ctx, actor, c.req.param('id'), false)
    scheduleMiroSyncFromActivity(ctx, boardIdForCard(ctx, c.req.param('id')), 'card unarchived')
    return c.json(card)
  })
  app.post('/api/archived-cards/restore', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const ids = stringList(body, 'ids')
    if (!ids?.length) throw badRequest('No cards to restore')
    const cards = restoreCards(ctx, actor, ids)
    scheduleMiroSyncFromActivity(ctx, boardIdForCard(ctx, ids[0]), 'cards unarchived')
    return c.json({ cards })
  })
  app.delete('/api/cards/:id', async (c) => {
    const actor = requireActor(c)
    await deleteCard(ctx, actor, c.req.param('id'))
    return c.json({ ok: true })
  })
  app.post('/api/cards/:id/members', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const memberId = strField(body, 'memberId', 80)
    if (!memberId) throw badRequest('Choose a person')
    return c.json(addCardMember(ctx, actor, c.req.param('id'), memberId))
  })
  app.delete('/api/cards/:id/members/:memberId', (c) => {
    const actor = requireActor(c)
    return c.json(removeCardMember(ctx, actor, c.req.param('id'), c.req.param('memberId')))
  })
  app.post('/api/cards/:id/labels', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const labelId = strField(body, 'labelId', 80)
    if (!labelId) throw badRequest('Choose a label')
    return c.json(setCardLabel(ctx, actor, c.req.param('id'), labelId, boolField(body, 'on') !== false))
  })

  app.post('/api/cards/:id/checklists', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    return c.json(createChecklist(ctx, actor, c.req.param('id'), { title: strField(body, 'title', 200), index: intField(body, 'index') }), 201)
  })
  app.patch('/api/checklists/:id', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    return c.json(updateChecklist(ctx, actor, c.req.param('id'), { title: strField(body, 'title', 200), index: intField(body, 'index') }))
  })
  app.delete('/api/checklists/:id', (c) => {
    const actor = requireActor(c)
    const snapshot = deleteChecklist(ctx, actor, c.req.param('id'))
    return c.json({ ok: true, snapshot })
  })
  app.post('/api/cards/:id/checklists/restore', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    return c.json(restoreChecklist(ctx, actor, c.req.param('id'), body.snapshot ?? body), 201)
  })
  app.post('/api/checklists/:id/items/restore', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    return c.json(restoreCheckItem(ctx, actor, c.req.param('id'), body.snapshot ?? body), 201)
  })
  app.post('/api/checklists/:id/items', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const text = strField(body, 'text', 1000)
    if (!text?.trim()) throw badRequest('Check item text is required')
    return c.json(createCheckItem(ctx, actor, c.req.param('id'), { text, index: intField(body, 'index') }), 201)
  })
  app.patch('/api/check-items/:id', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    return c.json(
      updateCheckItem(ctx, actor, c.req.param('id'), {
        text: strField(body, 'text', 1000),
        checked: boolField(body, 'checked'),
        index: intField(body, 'index'),
        checklistId: strField(body, 'checklistId', 80),
        assigneeId: nullableStr(body, 'assigneeId', 80),
        startAt: nullableStr(body, 'startAt', 40),
        dueAt: nullableStr(body, 'dueAt', 40),
      }),
    )
  })
  app.delete('/api/check-items/:id', (c) => {
    const actor = requireActor(c)
    const snapshot = deleteCheckItem(ctx, actor, c.req.param('id'))
    return c.json({ ok: true, snapshot })
  })

  app.post('/api/cards/:id/comments', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const text = strField(body, 'body', 20000)
    if (!text?.trim()) throw badRequest('Comment text is required')
    const parentCommentId = nullableStr(body, 'parentCommentId', 80) ?? null
    return c.json(addComment(ctx, actor, c.req.param('id'), text, parentCommentId), 201)
  })
  app.patch('/api/comments/:id', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const text = strField(body, 'body', 20000)
    if (!text?.trim()) throw badRequest('Comment text is required')
    return c.json(editComment(ctx, actor, c.req.param('id'), text))
  })
  app.delete('/api/comments/:id', (c) => {
    const actor = requireActor(c)
    deleteComment(ctx, actor, c.req.param('id'))
    return c.json({ ok: true })
  })

  app.post('/api/cards/:id/attachments', async (c) => {
    const actor = requireActor(c)
    const max = (ctx.config.maxUploadMb + 1) * 1024 * 1024
    const declared = Number(c.req.header('content-length') || 0)
    if (declared > max) throw badRequest(`Files must be ${ctx.config.maxUploadMb} MB or smaller`)
    const form = await c.req.parseBody({ all: false })
    const file = form.file
    if (!(file instanceof File)) throw badRequest('Choose a file to attach')
    if (file.size > ctx.config.maxUploadMb * 1024 * 1024) throw badRequest(`Files must be ${ctx.config.maxUploadMb} MB or smaller`)
    const bytes = new Uint8Array(await file.arrayBuffer())
    return c.json(await addFile(ctx, actor, c.req.param('id'), { name: file.name, bytes, claimedType: file.type }), 201)
  })
  app.post('/api/cards/:id/links', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const url = strField(body, 'url', 2000)
    if (!url) throw badRequest('A link is required')
    return c.json(addLink(ctx, actor, c.req.param('id'), { url, name: strField(body, 'name', 180) }), 201)
  })
  app.delete('/api/attachments/:id', (c) => {
    const actor = requireActor(c)
    removeAttachment(ctx, actor, c.req.param('id'))
    return c.json({ ok: true })
  })
  app.post('/api/attachments/:id/restore', (c) => {
    const actor = requireActor(c)
    return c.json(restoreAttachment(ctx, actor, c.req.param('id')))
  })

  const sendOpened = async (c: import('hono').Context<AppEnv>, opened: ReturnType<typeof openAttachment>, thumb: boolean) => {
    if (thumb && !inlineType(opened.row.mime_type)) throw new HttpError(404, 'not_found', 'No preview for this file')
    const file = thumb
      ? await resolveThumb(ctx, opened.row)
      : { absolutePath: opened.absolutePath, mime: opened.row.mime_type || 'application/octet-stream', name: opened.row.name }
    const stat = await fsp.stat(file.absolutePath)
    const kind = thumb ? null : previewKind(opened.row.mime_type, opened.row.name)
    const wantsDownload = c.req.query('download') === '1'
    const wantsInline = c.req.query('inline') === '1'
    let inline = thumb || inlineType(opened.row.mime_type)
    let contentType = inline ? file.mime : 'application/octet-stream'
    if (!thumb && wantsDownload) {
      inline = false
      contentType = 'application/octet-stream'
    } else if (!thumb && wantsInline && kind) {
      inline = true
      contentType = previewContentType(kind, opened.row.mime_type, opened.row.name)
    }
    const headers: Record<string, string> = {
      'content-type': contentType,
      'content-length': String(stat.size),
      'content-disposition': contentDisposition(inline ? 'inline' : 'attachment', file.name),
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=3600',
      'accept-ranges': 'bytes',
    }
    // Byte ranges let the audio and video players seek inside the card viewer.
    const range = c.req.header('range')
    const match = range && !thumb ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null
    if (match && (match[1] || match[2])) {
      let start = match[1] ? Number(match[1]) : Math.max(0, stat.size - Number(match[2]))
      let end = match[1] && match[2] ? Number(match[2]) : stat.size - 1
      if (!match[1]) end = stat.size - 1
      if (start >= stat.size || start > end) {
        return c.body(null, 416, { 'content-range': `bytes */${stat.size}`, 'accept-ranges': 'bytes' })
      }
      end = Math.min(end, stat.size - 1)
      headers['content-range'] = `bytes ${start}-${end}/${stat.size}`
      headers['content-length'] = String(end - start + 1)
      const partial = Readable.toWeb(createReadStream(file.absolutePath, { start, end })) as ReadableStream
      return c.body(partial, 206, headers)
    }
    const stream = Readable.toWeb(createReadStream(file.absolutePath)) as ReadableStream
    return c.body(stream, 200, headers)
  }
  const sendStored = async (c: import('hono').Context<AppEnv>, attachmentId: string, thumb: boolean) => {
    const actor = requireActor(c)
    return sendOpened(c, openAttachment(ctx, actor.member, attachmentId), thumb)
  }
  app.get('/files/:id/thumb', (c) => sendStored(c, c.req.param('id'), true))

  // Document viewer: metadata for /view/attachment/:id, and a PDF rendering of office documents (.docx, .xlsx, .pptx...).
  app.get('/api/attachments/:id', (c) => {
    const actor = requireActor(c)
    return c.json(attachmentInfo(ctx, actor.member, c.req.param('id')), 200, { 'cache-control': 'no-store' })
  })
  app.get('/files/:id/preview.pdf', async (c) => {
    const actor = requireActor(c)
    const opened = openAttachment(ctx, actor.member, c.req.param('id'))
    if (!opened.row.storage_key || !isOfficeDocument(opened.row.mime_type, opened.row.name)) throw new HttpError(404, 'not_found', 'No document preview for this file')
    const pdf = await officePdf(ctx, opened.row.storage_key, opened.absolutePath, opened.row.mime_type, opened.row.name)
    const stat = await fsp.stat(pdf)
    const pdfName = opened.row.name.replace(/\.[a-z0-9]{1,8}$/i, '') + '.pdf'
    const stream = Readable.toWeb(createReadStream(pdf)) as ReadableStream
    return c.body(stream, 200, {
      'content-type': 'application/pdf',
      'content-length': String(stat.size),
      'content-disposition': contentDisposition('inline', pdfName),
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=3600',
      'content-security-policy': "default-src 'none'; frame-ancestors 'self'",
    })
  })
  app.get('/files/:id/:name', (c) => sendStored(c, c.req.param('id'), false))

  app.get('/api/search', (c) => {
    const actor = requireActor(c)
    const due = c.req.query('due') ?? ''
    const allowed = ['', 'overdue', 'soon', 'later', 'complete', 'none']
    if (!allowed.includes(due)) throw badRequest('Unknown due filter')
    const archived = c.req.query('archived')
    const query: SearchQuery = {
      text: c.req.query('q') ?? '',
      memberId: c.req.query('member') || undefined,
      due: due as SearchQuery['due'],
      list: c.req.query('list') || undefined,
      boardId: c.req.query('board') || undefined,
      hasAttachment: c.req.query('hasAttachment') === '1' || c.req.query('hasAttachment') === 'true',
      labelId: c.req.query('label') || undefined,
      archived: archived === 'only' ? 'only' : archived === 'include' || archived === '1' ? 'include' : 'exclude',
    }
    return c.json(searchCards(ctx, actor.member, query))
  })
  app.get('/api/rollup', (c) => {
    const actor = requireActor(c)
    return c.json(rollup(ctx, actor.member, c.req.query('board') || undefined))
  })
  app.get('/api/notifications', (c) => {
    const actor = requireActor(c)
    return c.json({
      notifications: listNotifications(ctx, actor.member.id, { unreadOnly: c.req.query('unread') === '1', limit: 50 }),
      unread: unreadCount(ctx, actor.member.id),
    })
  })
  app.post('/api/notifications/read', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const ids = body.all === true ? 'all' : stringList(body, 'ids')
    if (!ids) throw badRequest('Say which notifications to update')
    markRead(ctx, actor.member.id, ids, boolField(body, 'read') !== false)
    return c.json({ unread: unreadCount(ctx, actor.member.id) })
  })

  app.post('/api/import/preview', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c, 30_000_000)
    return c.json(previewBoardExport(ctx, actor, parseBoardExport(body)))
  })
  app.post('/api/import', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c, 30_000_000)
    const wrapped = body.export && typeof body.export === 'object' && !Array.isArray(body.export)
    const raw = wrapped ? body.export : body
    const members = wrapped && body.members && typeof body.members === 'object' && !Array.isArray(body.members) ? body.members : undefined
    const memberMap: Record<string, string> = {}
    if (members) {
      for (const [key, value] of Object.entries(members as Record<string, unknown>)) {
        if (typeof value === 'string') memberMap[key] = value.slice(0, 80)
      }
    }
    const visibility = wrapped ? (body.visibility === 'private' || body.visibility === 'workspace' ? body.visibility : undefined) : undefined
    const result = importBoardExport(ctx, actor, parseBoardExport(raw), {
      title: wrapped && typeof body.title === 'string' ? body.title : undefined,
      visibility,
      members: members ? memberMap : undefined,
    })
    return c.json(result, 201)
  })

  // Prompt-to-Full-Board Schema preview, atomic apply & one-click undo
  app.post('/api/boards/:id/ai-plan/preview', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const prompt = strField(body, 'prompt', 4000) ?? ''
    const result = await previewAiPlan(ctx, actor, c.req.param('id'), prompt)
    return c.json(result)
  })
  app.post('/api/boards/:id/ai-plan/apply', async (c) => {
    const actor = requireActor(c)
    const boardId = c.req.param('id')
    requireBoardAccess(ctx, actor.member, boardId, 'edit')
    const body = await readJson(c)
    const rawPlan = typeof body.plan === 'string' ? body.plan : JSON.stringify(body.plan ?? {})
    const plan = parseAiPlan(rawPlan)
    const result = applyAiPlan(ctx, boardId, actor.member.id, plan)
    return c.json({ result, batchId: result.batchId }, 201)
  })
  app.post('/api/boards/:id/ai-plan/:batchId/undo', (c) => {
    const actor = requireActor(c)
    const undone = undoAiPlanBatch(ctx, actor, c.req.param('id'), c.req.param('batchId'))
    return c.json({ ok: true, undone })
  })

  // Gantt Baseline Snapshots & BYOAI Schedule Repair
  app.get('/api/boards/:id/baselines', (c) => {
    const actor = requireActor(c)
    return c.json({ baselines: listBaselines(ctx, actor, c.req.param('id')) })
  })
  app.post('/api/boards/:id/baselines', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c).catch(() => ({} as Record<string, unknown>))
    const name = strField(body, 'name', 120)
    return c.json({ baseline: createBaseline(ctx, actor, c.req.param('id'), name) }, 201)
  })
  app.delete('/api/baselines/:id', (c) => {
    const actor = requireActor(c)
    deleteBaseline(ctx, actor, c.req.param('id'))
    return c.json({ ok: true })
  })
  // ---- Board Intake Form admin config ----
  app.get('/api/boards/:id/intake-form', (c) => {
    const actor = requireActor(c)
    const form = getBoardIntakeForm(ctx, actor, c.req.param('id'))
    return c.json({ form })
  })

  app.put('/api/boards/:id/intake-form', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const form = upsertBoardIntakeForm(ctx, actor, c.req.param('id'), {
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      targetListId: body.targetListId === null ? null : typeof body.targetListId === 'string' ? body.targetListId : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      allowDueDate: typeof body.allowDueDate === 'boolean' ? body.allowDueDate : undefined,
      fieldIds: Array.isArray(body.fieldIds) ? body.fieldIds.filter((x): x is string => typeof x === 'string') : undefined,
      slug: typeof body.slug === 'string' ? body.slug : undefined,
      regenerateSlug: body.regenerateSlug === true,
    })
    return c.json({ form })
  })

  // ---- Outbound board webhooks (Migration 22, board admin only) ----
  app.get('/api/boards/:id/webhooks/mention-members', (c) => {
    const actor = requireActor(c)
    return c.json({ members: listWebhookMentionMembers(ctx, actor, c.req.param('id')) })
  })

  app.get('/api/boards/:id/webhooks', (c) => {
    const actor = requireActor(c)
    return c.json({ webhooks: listBoardWebhooks(ctx, actor, c.req.param('id')) })
  })

  app.post('/api/boards/:id/webhooks', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const created = createBoardWebhook(ctx, actor, c.req.param('id'), {
      name: strField(body, 'name', 120) ?? '',
      url: strField(body, 'url', 2000) ?? '',
      preset: strField(body, 'preset', 20) as any,
      events: Array.isArray(body.events) ? body.events : [],
      secret: body.secret as string | undefined,
      enabled: boolField(body, 'enabled'),
      ...(body.signatureFormat !== undefined ? { signatureFormat: body.signatureFormat as any } : {}),
      ...(body.mentionedUserId !== undefined ? { mentionedUserId: body.mentionedUserId as any } : {}),
      ...(body.assignedUserId !== undefined ? { assignedUserId: body.assignedUserId as any } : {}),
    })
    return c.json(created, 201, { 'cache-control': 'no-store' })
  })

  app.patch('/api/boards/:id/webhooks/:webhookId', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const webhook = updateBoardWebhook(ctx, actor, c.req.param('id'), c.req.param('webhookId'), {
      ...(body.secret !== undefined ? { secret: body.secret } : {}),
      name: strField(body, 'name', 120),
      url: strField(body, 'url', 2000),
      preset: strField(body, 'preset', 20) as any,
      events: Array.isArray(body.events) ? body.events : undefined,
      enabled: boolField(body, 'enabled'),
      ...(body.signatureFormat !== undefined ? { signatureFormat: body.signatureFormat as any } : {}),
      ...(body.mentionedUserId !== undefined ? { mentionedUserId: body.mentionedUserId as any } : {}),
      ...(body.assignedUserId !== undefined ? { assignedUserId: body.assignedUserId as any } : {}),
    })
    return c.json({ webhook })
  })

  app.delete('/api/boards/:id/webhooks/:webhookId', (c) => {
    const actor = requireActor(c)
    return c.json(deleteBoardWebhook(ctx, actor, c.req.param('id'), c.req.param('webhookId')))
  })

  app.post('/api/boards/:id/webhooks/:webhookId/test', async (c) => {
    const actor = requireActor(c)
    const delivery = await sendTestWebhook(ctx, actor, c.req.param('id'), c.req.param('webhookId'))
    return c.json({ delivery })
  })

  app.get('/api/boards/:id/webhooks/:webhookId/deliveries', (c) => {
    const actor = requireActor(c)
    const limit = Number(c.req.query('limit') ?? 50)
    return c.json({
      deliveries: listWebhookDeliveries(ctx, actor, c.req.param('id'), c.req.param('webhookId'), Number.isFinite(limit) ? limit : 50),
    })
  })

  app.post('/api/boards/:id/ai/schedule-repair', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c).catch(() => ({} as Record<string, unknown>))
    const prompt = strField(body, 'prompt', 2000)
    const baselineId = strField(body, 'baselineId', 80)
    const proposal = await proposeScheduleRepair(ctx, actor, c.req.param('id'), { prompt, baselineId })
    return c.json(proposal)
  })
  app.post('/api/boards/:id/timeline/apply-schedule', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const changes = Array.isArray(body.changes) ? body.changes : []
    return c.json(applyScheduleChanges(ctx, actor, c.req.param('id'), changes))
  })
  app.post('/api/boards/:id/cards/bulk', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c, 256_000)
    const updates = Array.isArray(body.updates) ? (body.updates as BulkCardUpdateItem[]) : []
    return c.json(applyBulkCardUpdates(ctx, actor, c.req.param('id'), updates))
  })

  // Plain-English Automations ("Prompt-to-Rule")
  app.get('/api/boards/:id/rules', (c) => {
    const actor = requireActor(c)
    return c.json({ rules: listBoardRules(ctx, actor, c.req.param('id')) })
  })
  app.post('/api/boards/:id/rules', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const rule = createBoardRule(ctx, actor, c.req.param('id'), {
      name: strField(body, 'name', 160),
      promptText: strField(body, 'promptText', 1000),
      enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
      triggerType: String(body.triggerType ?? '') as any,
      condition: body.condition && typeof body.condition === 'object' ? (body.condition as any) : {},
      actionType: String(body.actionType ?? '') as any,
      action: body.action && typeof body.action === 'object' ? (body.action as any) : {},
    })
    return c.json({ rule }, 201)
  })
  app.post('/api/boards/:id/rules/generate', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const prompt = strField(body, 'prompt', 1000) ?? ''
    const generated = await generateRuleFromPrompt(ctx, actor, c.req.param('id'), prompt)
    return c.json(generated)
  })
  app.patch('/api/rules/:id', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const rule = updateBoardRule(ctx, actor, c.req.param('id'), {
      name: 'name' in body ? strField(body, 'name', 160) : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      triggerType: 'triggerType' in body ? (String(body.triggerType) as any) : undefined,
      condition: body.condition && typeof body.condition === 'object' ? (body.condition as any) : undefined,
      actionType: 'actionType' in body ? (String(body.actionType) as any) : undefined,
      action: body.action && typeof body.action === 'object' ? (body.action as any) : undefined,
    })
    return c.json({ rule })
  })
  app.delete('/api/rules/:id', (c) => {
    const actor = requireActor(c)
    deleteBoardRule(ctx, actor, c.req.param('id'))
    return c.json({ ok: true })
  })

  // Saved Filtered Views
  app.get('/api/boards/:id/saved-views', (c) => {
    const actor = requireActor(c)
    return c.json({ views: listSavedViews(ctx, actor, c.req.param('id')) })
  })
  app.post('/api/boards/:id/saved-views', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const view = createSavedView(ctx, actor, c.req.param('id'), {
      name: strField(body, 'name', 80) ?? '',
      viewType: strField(body, 'viewType', 32) ?? 'board',
      filter: body.filter && typeof body.filter === 'object' ? (body.filter as any) : {},
    })
    return c.json({ view }, 201)
  })
  app.delete('/api/saved-views/:id', (c) => {
    const actor = requireActor(c)
    deleteSavedView(ctx, actor, c.req.param('id'))
    return c.json({ ok: true })
  })

  // Cross-Board "My Work" Inbox
  app.get('/api/my-work', (c) => {
    const actor = requireActor(c)
    return c.json(getMyWork(ctx, actor.member))
  })

  // Custom fields CRUD & card values
  app.get('/api/boards/:id/custom-fields', (c) => {
    const actor = requireActor(c)
    return c.json({ fields: listCustomFields(ctx, actor.member, c.req.param('id')) })
  })
  app.post('/api/boards/:id/custom-fields', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const name = strField(body, 'name', 120)
    if (!name) throw badRequest('Custom field name is required')
    const fieldType = body.fieldType
    if (!isCustomFieldType(fieldType)) throw badRequest('Invalid custom field type')
    const options = stringList(body, 'options') ?? []
    const position = typeof body.position === 'number' && Number.isFinite(body.position) ? body.position : undefined
    return c.json(createCustomField(ctx, actor, c.req.param('id'), { name, fieldType, options, position }), 201)
  })
  app.patch('/api/custom-fields/:id', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const fieldType = 'fieldType' in body ? body.fieldType : undefined
    if (fieldType !== undefined && !isCustomFieldType(fieldType)) throw badRequest('Invalid custom field type')
    const position = typeof body.position === 'number' && Number.isFinite(body.position) ? body.position : undefined
    return c.json(
      updateCustomField(ctx, actor, c.req.param('id'), {
        name: strField(body, 'name', 120),
        fieldType,
        options: 'options' in body ? (stringList(body, 'options') ?? []) : undefined,
        position,
      }),
    )
  })
  app.delete('/api/custom-fields/:id', (c) => {
    const actor = requireActor(c)
    deleteCustomField(ctx, actor, c.req.param('id'))
    return c.json({ ok: true })
  })
  app.put('/api/cards/:id/custom-fields/:fieldId', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const customValues = setCardCustomValue(ctx, actor, c.req.param('id'), c.req.param('fieldId'), body.value)
    return c.json({ customValues })
  })

  // Multi-source competitor importers (v2)
  async function resolveImportBundleFromRequest(
    c: Context<AppEnv>,
    opts: { downloadAttachments: boolean },
  ): Promise<{ bundle: WaypointImportBundle; options: Record<string, unknown> }> {
    const ct = c.req.header('content-type') ?? ''
    if (ct.includes('multipart/form-data')) {
      const form = await c.req.parseBody({ all: false })
      const file = form.file
      if (!(file instanceof File)) throw badRequest('Choose a file to import')
      const maxBytes = Math.max(30, ctx.config.maxUploadMb) * 1024 * 1024
      if (file.size > maxBytes) throw badRequest('Import file exceeds the maximum allowed size')
      const filename = file.name || 'import'
      const sourceRaw = typeof form.source === 'string' ? form.source.trim().toLowerCase() : ''
      let options: Record<string, unknown> = {}
      if (typeof form.options === 'string' && form.options.trim()) {
        try {
          const parsed = JSON.parse(form.options) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) options = parsed as Record<string, unknown>
        } catch {
          throw badRequest('Invalid import options JSON')
        }
      }
      const bytes = new Uint8Array(await file.arrayBuffer())
      const isXlsx = filename.toLowerCase().endsWith('.xlsx') || (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b)
      const content: unknown = isXlsx ? bytes : new TextDecoder('utf-8').decode(bytes)
      const adapter = isImportSourceKind(sourceRaw) ? getAdapter(sourceRaw) : detectAdapter({ filename, mimeType: file.type, content })
      if (!adapter) throw badRequest('Could not recognize this import file format. Choose Trello JSON, Jira CSV, ClickUp CSV, Smartsheet CSV/XLSX, Asana CSV, Monday CSV/XLSX, or Airtable CSV.')
      return { bundle: adapter.normalize(content, { filename, mode: 'file' }), options }
    }

    const body = await readJson(c, 30_000_000)
    const mode = body.mode === 'api_token' ? 'api_token' : 'file'
    const sourceRaw = typeof body.source === 'string' ? body.source.trim().toLowerCase() : ''
    if (mode === 'api_token') {
      const source = sourceRaw || 'trello'
      if (source !== 'trello') throw badRequest('API token import is currently supported for Trello')
      const apiKey = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : (ctx.config.trelloApiKey ?? '')
      const apiToken = typeof body.apiToken === 'string' ? body.apiToken : ''
      const boardIds = stringList(body, 'boardIds') ?? []
      const bundle = await trelloAdapter.fetch!({
        apiKey,
        apiToken,
        boardIds,
        downloadAttachments: opts.downloadAttachments && body.downloadAttachments !== false,
        maxUploadMb: ctx.config.maxUploadMb,
      })
      return { bundle, options: body }
    }

    const filename = typeof body.filename === 'string' ? body.filename : undefined
    let content: unknown = body.content
    if (typeof body.contentBase64 === 'string' && body.contentBase64) {
      content = new Uint8Array(Buffer.from(body.contentBase64, 'base64'))
    }
    if (content === undefined) throw badRequest('Provide import file content')
    const adapter = isImportSourceKind(sourceRaw) ? getAdapter(sourceRaw) : detectAdapter({ filename, content })
    if (!adapter) throw badRequest('Could not recognize this import file format. Choose Trello JSON, Jira CSV, ClickUp CSV, Smartsheet CSV/XLSX, Asana CSV, Monday CSV/XLSX, or Airtable CSV.')
    return { bundle: adapter.normalize(content, { filename, mode: 'file' }), options: body }
  }

  app.get('/api/import/v2/providers', (c) => {
    requireActor(c)
    return c.json({
      trello: {
        oneClickEnabled: Boolean(ctx.config.trelloApiKey),
        apiKey: ctx.config.trelloApiKey,
      },
    })
  })

  app.post('/api/import/trello/boards', async (c) => {
    requireActor(c)
    const body = await readJson(c)
    const apiKey = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : (ctx.config.trelloApiKey ?? '')
    const apiToken = typeof body.apiToken === 'string' ? body.apiToken : ''
    const boards = await trelloAdapter.listSources!({ apiKey, apiToken })
    return c.json({ boards })
  })

  app.post('/api/import/v2/preview', async (c) => {
    const actor = requireActor(c)
    const { bundle } = await resolveImportBundleFromRequest(c, { downloadAttachments: false })
    return c.json(previewBundle(ctx, actor, bundle))
  })

  app.post('/api/import/v2/commit', async (c) => {
    const actor = requireActor(c)
    requireWriteRole(actor, 'Read-only viewers cannot import boards')
    const { bundle, options } = await resolveImportBundleFromRequest(c, { downloadAttachments: true })
    const memberMap: Record<string, string> = {}
    if (options.members && typeof options.members === 'object' && !Array.isArray(options.members)) {
      for (const [key, value] of Object.entries(options.members as Record<string, unknown>)) {
        if (typeof value === 'string') memberMap[key] = value.slice(0, 80)
      }
    }
    const boardTitles: Record<string, string> = {}
    if (options.boardTitles && typeof options.boardTitles === 'object' && !Array.isArray(options.boardTitles)) {
      for (const [key, value] of Object.entries(options.boardTitles as Record<string, unknown>)) {
        if (typeof value === 'string') boardTitles[key] = value.slice(0, 200)
      }
    }
    const visibility = options.visibility === 'private' || options.visibility === 'workspace' ? options.visibility : undefined
    const defaultView =
      options.defaultView === null
        ? null
        : isBoardDefaultView(options.defaultView)
          ? options.defaultView
          : undefined
    const viewPreset =
      options.viewPreset === null
        ? null
        : isBoardViewPreset(options.viewPreset)
          ? options.viewPreset
          : undefined
    const result = await commitBundle(ctx, actor, bundle, {
      title: typeof options.title === 'string' ? options.title : undefined,
      boardTitles: Object.keys(boardTitles).length ? boardTitles : undefined,
      visibility,
      defaultView,
      viewPreset,
      members: Object.keys(memberMap).length ? memberMap : undefined,
    })
    return c.json(result, 201)
  })

  app.get('/api/import/jobs', (c) => {
    const actor = requireActor(c)
    return c.json({ jobs: listImportJobs(ctx, actor) })
  })

  app.post('/api/import/jobs/:id/undo', async (c) => {
    const actor = requireActor(c)
    requireWriteRole(actor, 'Read-only viewers cannot undo imports')
    return c.json(await undoImportJob(ctx, actor, c.req.param('id')))
  })


  app.post('/api/cards/:id/relations', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const cardId = strField(body, 'cardId', 200)
    if (!cardId) throw badRequest('Choose a card to link')
    return c.json(addCardLink(ctx, actor, c.req.param('id'), cardId), 201)
  })
  app.delete('/api/relations/:id', (c) => {
    const actor = requireActor(c)
    removeCardLink(ctx, actor, c.req.param('id'))
    return c.json({ ok: true })
  })
  app.post('/api/cards/:id/template', (c) => {
    const actor = requireActor(c)
    return c.json(saveCardTemplate(ctx, actor, c.req.param('id')), 201)
  })

  app.post('/api/jira/webhook', async (c) => {
    const secret = c.req.header('x-waypoint-jira-secret')
    let payload: unknown = {}
    try {
      payload = await c.req.json()
    } catch {
      payload = {}
    }
    return c.json(await applyJiraWebhook(ctx, secret, payload))
  })
  app.post('/api/jira/test', async (c) => {
    requireActor(c)
    return c.json(await testJira(ctx))
  })
  app.get('/api/jira/projects', async (c) => {
    requireActor(c)
    return c.json({ projects: await jiraProjects(ctx) })
  })
  app.get('/api/jira/projects/:key/types', async (c) => {
    requireActor(c)
    return c.json({ types: await jiraIssueTypes(ctx, c.req.param('key')) })
  })
  app.post('/api/jira/import', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    return c.json(
      await importJira(ctx, actor, {
        boardId: strField(body, 'boardId', 80),
        projectKey: strField(body, 'projectKey', 20),
        jql: strField(body, 'jql', 500),
        title: strField(body, 'title', 200),
      }),
      201,
    )
  })
  app.patch('/api/boards/:id/jira', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const rawMap = body.statusMap
    let statusMap: Record<string, string> | undefined
    if (rawMap !== undefined) {
      if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) throw badRequest('statusMap must be an object')
      statusMap = {}
      for (const [key, value] of Object.entries(rawMap as Record<string, unknown>)) {
        if (typeof value === 'string') statusMap[key] = value
      }
    }
    return c.json(
      saveBoardJira(ctx, actor, c.req.param('id'), {
        projectKey: nullableStr(body, 'projectKey', 20) === undefined ? undefined : nullableStr(body, 'projectKey', 20),
        jql: nullableStr(body, 'jql', 500) === undefined ? undefined : nullableStr(body, 'jql', 500),
        syncEnabled: boolField(body, 'syncEnabled'),
        statusMap,
      }),
    )
  })
  app.post('/api/cards/:id/jira', async (c) => {
    const actor = requireActor(c)
    const body = await readJson(c)
    const projectKey = strField(body, 'projectKey', 20)
    const issueType = strField(body, 'issueType', 80)
    if (projectKey && issueType) return c.json(await createJiraIssue(ctx, actor, c.req.param('id'), { projectKey, issueType }), 201)
    const key = strField(body, 'key', 200)
    if (!key) throw badRequest('Give an issue key or a project and issue type')
    return c.json(await linkJiraIssue(ctx, actor, c.req.param('id'), key), 201)
  })
  app.post('/api/cards/:id/jira/refresh', async (c) => {
    const actor = requireActor(c)
    return c.json({ links: await refreshJiraLinks(ctx, actor, c.req.param('id')) })
  })
  app.delete('/api/jira-links/:id', (c) => {
    const actor = requireActor(c)
    unlinkJira(ctx, actor, c.req.param('id'))
    return c.json({ ok: true })
  })

  app.get('/api/events', (c) => {
    const actor = requireActor(c)
    return streamSSE(c, async (stream) => {
      const queue: string[] = []
      let pumping = false
      let closed = false
      const pump = async () => {
        if (pumping) return
        pumping = true
        try {
          while (queue.length && !stream.aborted) await stream.writeSSE({ data: queue.shift()! })
        } catch {
          closed = true
        } finally {
          pumping = false
        }
      }
      const sseBoards = tokenAllowedBoardIds()
      const unsubscribe = ctx.bus.subscribe((event) => {
        if (event.type === 'notification' && event.memberId !== actor.member.id) return
        if (sseBoards !== null && event.boardId && !sseBoards.includes(event.boardId)) return
        queue.push(JSON.stringify({ type: event.type, boardId: event.boardId ?? null, cardId: event.cardId ?? null, clientId: event.clientId ?? null, ...(event.type === 'miro-sync' ? { miroSync: event.miroSync ?? null } : {}), ...(event.type === 'ai_pm_update' ? { job: event.aiPmJob ?? null } : {}), ...(event.type === 'notification' ? { notificationId: event.notificationId ?? null, reason: event.notificationReason ?? null } : {}), ...(event.type === 'active_work' ? { activeWork: event.activeWork ?? null, activeWorkAction: event.activeWorkAction ?? 'upsert', memberId: event.memberId ?? null } : {}), ...(event.type === 'audit' ? { auditEntry: event.auditEntry ?? null } : {}), ...(event.type === 'comms' ? { commsEvent: event.commsEvent ?? null } : {}), ...(event.type === 'agent_status' ? { agentStatus: event.agentStatus ?? null, memberId: event.memberId ?? null } : {}) }))
        if (queue.length > 100) queue.shift()
        void pump()
      })
      stream.onAbort(() => {
        closed = true
        unsubscribe()
      })
      await stream.writeSSE({ event: 'hello', data: '{}' })
      while (!closed && !stream.aborted) {
        await stream.sleep(15000)
        if (stream.aborted || closed) break
        try {
          await stream.writeSSE({ event: 'ping', data: '{}' })
        } catch {
          break
        }
      }
      unsubscribe()
    })
  })

  // ---- Read-only board embeds (Miro iframe). The token, not the site password, is the credential here.
  // Nothing under /embed reads the session cookie, so it works inside third-party iframes with cookies blocked.
  const embedToken = (c: import('hono').Context<AppEnv>): string | undefined =>
    c.req.header('x-embed-token')?.trim() || c.req.query('token') || undefined
  const embedNoStore = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }

  app.get('/embed/board/:boardId', (c) => {
    try {
      resolveEmbedBoard(ctx, embedToken(c), c.req.param('boardId'))
    } catch (err) {
      if (err instanceof HttpError) return embedDeniedPage(c, err.status === 401 ? 401 : 403, err.message)
      throw err
    }
    return embedIndexResponse(c, ctx)
  })
  app.get('/embed/api/boards/:boardId', (c) => {
    const board = resolveEmbedBoard(ctx, embedToken(c), c.req.param('boardId'))
    return c.json(embedBoard(ctx, board), 200, embedNoStore)
  })
  app.get('/embed/api/boards/:boardId/cards/:cardId', (c) => {
    const board = resolveEmbedBoard(ctx, embedToken(c), c.req.param('boardId'))
    return c.json(embedCard(ctx, board, c.req.param('cardId')), 200, embedNoStore)
  })
  app.get('/embed/api/boards/:boardId/background', async (c) => {
    const board = resolveEmbedBoard(ctx, embedToken(c), c.req.param('boardId'))
    const opened = openEmbedBackground(ctx, board)
    const data = await fsp.readFile(opened.absolutePath)
    return c.body(data, 200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' })
  })
  app.get('/embed/api/boards/:boardId/avatars/:id', async (c) => {
    resolveEmbedBoard(ctx, embedToken(c), c.req.param('boardId'))
    const opened = openAvatar(ctx, c.req.param('id'))
    const data = await fsp.readFile(opened.absolutePath)
    return c.body(data, 200, { 'content-type': opened.mime, 'cache-control': 'private, max-age=300', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' })
  })

  app.get('/embed/api/boards/:boardId/files/:id/thumb', (c) => {
    const board = resolveEmbedBoard(ctx, embedToken(c), c.req.param('boardId'))
    return sendOpened(c, openEmbedFile(ctx, board, c.req.param('id')), true)
  })
  app.get('/embed/api/boards/:boardId/files/:id/:name', (c) => {
    const board = resolveEmbedBoard(ctx, embedToken(c), c.req.param('boardId'))
    return sendOpened(c, openEmbedFile(ctx, board, c.req.param('id')), false)
  })

  registerConnectorRoutes(app, ctx)

  app.notFound((c) => {
    const rel = relativePath(c.req.path, ctx.config.basePath)
    if (rel.startsWith('/api') || rel.startsWith('/files') || rel.startsWith('/embed/api')) return c.json({ error: 'not_found', message: 'Nothing there' }, 404)
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return c.json({ error: 'not_found', message: 'Nothing there' }, 404)
    return indexResponse(c, ctx)
  })

  app.get('/*', async (c, next) => {
    const rel = relativePath(c.req.path, ctx.config.basePath)
    if (rel.startsWith('/api') || rel.startsWith('/files') || rel.startsWith('/embed/api') || rel === '/login' || rel === '/healthz' || rel === '/logout') return next()
    if (rel === '/manifest.webmanifest') return manifestResponse(c, ctx)
    if (rel.startsWith('/branding/')) {
      let name = ''
      try {
        name = decodeURIComponent(rel.slice('/branding/'.length))
      } catch {
        return c.text('Not found', 404)
      }
      const brandFile = brandingFile(name)
      if (!brandFile) return c.text('Not found', 404)
      return sendPublicFile(c, brandFile, rel)
    }
    const brand = currentBranding().branding
    if (brand.faviconUrl && (rel === '/favicon.svg' || rel === '/favicon.ico' || rel === '/favicon-32x32.png' || rel === '/apple-touch-icon.png')) {
      const icon = brandingFile(decodeURIComponent(brand.faviconUrl.slice('branding/'.length)))
      if (icon) return sendPublicFile(c, icon, '/' + icon)
    }
    const file = resolvePublicFile(ctx.config.publicDir, rel)
    if (file) return sendPublicFile(c, file, rel)
    if (rel.includes('.')) return c.text('Not found', 404)
    return indexResponse(c, ctx)
  })

  if (ctx.config.basePath === '/') return app
  const prefix = ctx.config.basePath.replace(/\/$/, '')
  const outer = new Hono()
  outer.route(prefix, app)
  outer.all('*', (c) => c.text('Not found', 404))
  return outer
}
