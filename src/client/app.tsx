import { ACCENTS, ACCENT_KEYS, type AccentKey } from '../shared/accents'
import { brandTitle, getBranding } from '../shared/branding'
import { refreshBrandingClient } from './brandingClient'
import { useBranding } from './logotype'
const appName = () => getBranding().appName
import { boardThemeAttr, customThemeDark, customThemeKind, customThemeStyle, resolveBoardTheme, useRootAccent } from './customThemeView'
import { isCustomThemeKey } from '../shared/customTheme'
import type { CSSProperties } from 'react'
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { Notification } from '../shared/types'
import { describeSsoError, getSsoButtonLabel, type OidcPresetInput } from '../shared/ssoPresets'
import { api, href } from './api'
import { SsoProviderIcon } from './ssoAdmin'
import { ago } from './format'
import { HomePage } from './home'
import { boardPath, go, useRoute } from './route'
import { EMPTY_MEMBERS, useStore, type Toast } from './store'
import { Avatar, Menu, MenuItem, messageOf } from './ui'
import { WaypointLogotype } from './logotype'
import { JoyfulCelebrationPeek, JoyfulHighFiveScene, JoyfulToastMascot } from './joyfulLine'
import { boardTheme } from '../shared/palette'
import { BellIcon, NotificationBubbles } from './notificationBubbleView'
import { NOTIFICATIONS_OPEN_EVENT, badgeText } from './notificationBubbles'
import { ServerConnectScreen, ServerSwitchLink, useServerUrl } from './serverConnect'
import { isNativeApp } from './serverUrl'
import { getRememberedWorkspaceUser, rememberWorkspaceUser } from './workspaces'
import { WorkspaceSwitcherButton, WorkspaceSwitcherModal, finishWorkspaceTransition } from './workspaceSwitcher'
import { ErrorBoundary } from './errorBoundary'

const BoardPage = lazy(() => import('./board').then((m) => ({ default: m.BoardPage })))
const ImportPage = lazy(() => import('./import').then((m) => ({ default: m.ImportPage })))
const PeoplePage = lazy(() => import('./people').then((m) => ({ default: m.PeoplePage })))
const ProfilePage = lazy(() => import('./profile').then((m) => ({ default: m.ProfilePage })))
const SearchPage = lazy(() => import('./search').then((m) => ({ default: m.SearchPage })))
const MyWorkPage = lazy(() => import('./myWork').then((m) => ({ default: m.MyWorkPage })))
const JiraPage = lazy(() => import('./jira').then((m) => ({ default: m.JiraPage })))
const AdminPage = lazy(() => import('./admin').then((m) => ({ default: m.AdminPage })))
const ChangePasswordDialog = lazy(() => import('./invites').then((m) => ({ default: m.ChangePasswordDialog })))
const InviteAcceptPage = lazy(() => import('./invites').then((m) => ({ default: m.InviteAcceptPage })))
const PeopleInvitesDialog = lazy(() => import('./invites').then((m) => ({ default: m.PeopleInvitesDialog })))
const PublicIntakeFormPage = lazy(() => import('./intakeForm').then((m) => ({ default: m.PublicIntakeFormPage })))
const FeedbackDialog = lazy(() => import('./feedback').then((m) => ({ default: m.FeedbackDialog })))
const AttachmentPage = lazy(() => import('./attachmentPage').then((m) => ({ default: m.AttachmentPage })))
const AiConnectorsDialog = lazy(() => import('./aiConnectors').then((m) => ({ default: m.AiConnectorsDialog })))

export function App() {
  return (
    <ErrorBoundary>
      <AppRoutes />
    </ErrorBoundary>
  )
}

function AppRoutes() {
  const route = useRoute()
  const status = useStore((s) => s.status)
  const error = useStore((s) => s.error)
  const loadSession = useStore((s) => s.loadSession)
  const serverUrl = useServerUrl()
  const [switchingServer, setSwitchingServer] = useState(false)
  const [workspaceSwitcherOpen, setWorkspaceSwitcherOpen] = useState(false)
  useEffect(() => {
    if (route.name === 'invite' || route.name === 'intake') return
    if (isNativeApp() && !serverUrl) return
    void loadSession()
    const onLost = () => void loadSession()
    window.addEventListener('waypoint-unauthorized', onLost)
    return () => window.removeEventListener('waypoint-unauthorized', onLost)
  }, [loadSession, route.name, serverUrl])

  if (isNativeApp() && (!serverUrl || switchingServer)) {
    return (
      <ServerConnectScreen
        onConnected={() => {
          setSwitchingServer(false)
          void finishWorkspaceTransition()
        }}
        onCancel={serverUrl ? () => setSwitchingServer(false) : undefined}
      />
    )
  }
  if (route.name === 'invite') {
    return (
      <Suspense fallback={<Splash label={"Opening " + appName()} />}>
        <InviteAcceptPage token={route.token} />
      </Suspense>
    )
  }
  if (route.name === 'intake') {
    return (
      <Suspense fallback={<Splash label={"Opening " + appName()} />}>
        <PublicIntakeFormPage slug={route.slug} />
      </Suspense>
    )
  }
  if (route.name === 'attachment' && status === 'ready') {
    return (
      <Suspense fallback={<Splash label={"Opening " + appName()} />}>
        <AttachmentPage attachmentId={route.attachmentId} />
      </Suspense>
    )
  }
  if (status === 'loading') return <Splash label={"Opening " + appName()} />
  if (status === 'error') {
    return (
      <>
        <Gate title={appName() + " is not reachable"} body={error}>
          {isNativeApp() && (
            <button className="ghost" type="button" onClick={() => setWorkspaceSwitcherOpen(true)}>
              Switch workspace
            </button>
          )}
        </Gate>
        {workspaceSwitcherOpen && isNativeApp() && <WorkspaceSwitcherModal onClose={() => setWorkspaceSwitcherOpen(false)} />}
      </>
    )
  }
  if (status === 'signed-out') {
    return (
      <>
        <Login onSwitchServer={() => setWorkspaceSwitcherOpen(true)} />
        {workspaceSwitcherOpen && isNativeApp() && <WorkspaceSwitcherModal onClose={() => setWorkspaceSwitcherOpen(false)} />}
      </>
    )
  }
  if (status === 'identity') return <Rebind />
  return (
    <>
      <Shell onSwitchServer={() => setWorkspaceSwitcherOpen(true)} />
      {workspaceSwitcherOpen && isNativeApp() && <WorkspaceSwitcherModal onClose={() => setWorkspaceSwitcherOpen(false)} />}
    </>
  )
}

function Splash({ label }: { label: string }) {
  useRootAccent('default', null, useBranding().defaultAccent, false)
  return (
    <div className="gate">
      <WaypointLogotype variant="stacked" tone="light" className="gate-logotype" />
      <div className="gate-card">
        <h1 className="sr-only">{appName()}</h1>
        <p>{label}…</p>
      </div>
    </div>
  )
}

function Gate({ title, body, children }: { title: string; body: string; children?: React.ReactNode }) {
  useRootAccent('default', null, useBranding().defaultAccent, false)
  return (
    <div className="gate">
      <WaypointLogotype variant="stacked" tone="light" className="gate-logotype" />
      <div className="gate-card">
        <h1>{title}</h1>
        <p>{body}</p>
        {children}
      </div>
    </div>
  )
}

// The last person who signed in (scoped per workspace in native apps, so usernames never leak across tenants).
export function rememberUser(username: string | null | undefined) {
  rememberWorkspaceUser(username)
}
function rememberedUser(): string {
  return getRememberedWorkspaceUser()
}

// A site session without a person (an old sign-in, or the person was suspended). Re-use the
// person remembered on this browser; otherwise go back to the sign-in form, which names the
// person together with the password. The picker only appears before the first person exists.
function Rebind() {
  const session = useStore((s) => s.session)
  const loadSession = useStore((s) => s.loadSession)
  const people = session?.members.filter((member) => !member.deactivated) ?? []
  const firstRun = !!session && people.length === 0
  useEffect(() => {
    if (!session || firstRun) return
    const last = rememberedUser().toLowerCase()
    const match = people.find((member) => member.username.toLowerCase() === last)
    void (async () => {
      try {
        if (match) await api('api/session/identity', { method: 'POST', body: JSON.stringify({ memberId: match.id }) })
        else await api('logout', { method: 'POST' })
      } catch {
        await api('logout', { method: 'POST' }).catch(() => undefined)
      }
      await loadSession()
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, firstRun])
  if (firstRun) return <Identity />
  return <Splash label="Signing you in" />
}

interface SsoProvider {
  id: 'oidc'
  displayName: string
  preset: OidcPresetInput
}

function Login({ onSwitchServer }: { onSwitchServer: () => void }) {
  useRootAccent('default', null, useBranding().defaultAccent, false)
  const serverUrl = useServerUrl()
  const [user, setUser] = useState(rememberedUser)
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [ssoProviders, setSsoProviders] = useState<SsoProvider[]>([])
  const [ssoEnforced, setSsoEnforced] = useState(false)
  const loadSession = useStore((s) => s.loadSession)

  useEffect(() => {
    setUser(rememberedUser())
    setPassword('')
    const params = new URLSearchParams(window.location.search)
    const ssoErrCode = params.get('sso_error')
    if (ssoErrCode) {
      setError(describeSsoError(ssoErrCode))
      params.delete('sso_error')
      const qs = params.toString()
      const cleanUrl = window.location.pathname + (qs ? '?' + qs : '') + window.location.hash
      window.history.replaceState(null, '', cleanUrl)
    } else {
      setError('')
    }
    setSsoProviders([])
    setSsoEnforced(false)
    let active = true
    api<{ enabled: boolean; providers: SsoProvider[]; enforceSso?: boolean }>('api/auth/sso/providers')
      .then((res) => {
        if (active && res?.enabled && Array.isArray(res.providers)) {
          setSsoProviders(res.providers)
          setSsoEnforced(Boolean(res.enforceSso))
        }
      })
      .catch(() => {
        /* SSO endpoint unavailable or disabled; stay silent */
      })
    return () => {
      active = false
    }
  }, [serverUrl])
  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const res = await api<{ ok: boolean; me: { username: string } | null }>('login', {
        method: 'POST',
        body: JSON.stringify({ password, user: user.trim() }),
      })
      rememberUser(res?.me?.username)
      await loadSession()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="gate">
      <WaypointLogotype variant="stacked" tone="light" className="gate-logotype" />
      <JoyfulHighFiveScene height={76} onDark className="gate-joyful" />
      <form className="gate-card" onSubmit={submit}>
        <h1 className="sr-only">{appName()}</h1>
        <p>A quiet board for the work in front of you. Sign in to go straight to your boards.</p>
        {ssoEnforced && ssoProviders.length > 0 && (
          <div className="sso-enforced-wrap">
            {ssoProviders.map((provider) => (
              <a key={provider.id} className="sso-button sso-button-primary" href={href('api/auth/oidc/start')}>
                <SsoProviderIcon preset={provider.preset} size={18} />
                <span>{getSsoButtonLabel(provider.preset, provider.displayName)}</span>
              </a>
            ))}
            <div className="gate-divider" role="separator">
              <span>admin break-glass</span>
            </div>
          </div>
        )}
        <label className="field">
          <span className="field-label">Email or username</span>
          <input
            name="username"
            value={user}
            onChange={(event) => setUser(event.target.value)}
            autoComplete="username"
            autoFocus={!user && !ssoEnforced}
            placeholder="you@company.com (leave blank for workspace password)"
          />
        </label>
        <label className="field">
          <span className="field-label">Password</span>
          <input type="password" name="password" autoFocus={!!user && !ssoEnforced} value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" />
        </label>
        {error && <p className="banner bad">{error}</p>}
        <button className="primary" type="submit" disabled={busy || !password}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        {!ssoEnforced && ssoProviders.length > 0 && (
          <>
            <div className="gate-divider" role="separator">
              <span>or</span>
            </div>
            {ssoProviders.map((provider) => (
              <a key={provider.id} className="sso-button" href={href('api/auth/oidc/start')}>
                <SsoProviderIcon preset={provider.preset} size={18} />
                <span>{getSsoButtonLabel(provider.preset, provider.displayName)}</span>
              </a>
            ))}
          </>
        )}
        <ServerSwitchLink onSwitch={onSwitchServer} />
      </form>
    </div>
  )
}

function Identity() {
  const branding = useBranding()
  const session = useStore((s) => s.session)
  const loadSession = useStore((s) => s.loadSession)
  const [name, setName] = useState('')
  const [colorway, setColorway] = useState<AccentKey>(branding.defaultAccent)
  const [error, setError] = useState('')
  const people = session?.members.filter((member) => !member.deactivated) ?? []
  const isFirstSetup = people.length === 0
  useRootAccent('default', null, isFirstSetup ? colorway : branding.defaultAccent, false)
  async function choose(body: Record<string, string>) {
    setError('')
    try {
      await api('api/session/identity', { method: 'POST', body: JSON.stringify(body) })
      if (isFirstSetup && body.displayName) {
        await refreshBrandingClient()
      }
      await loadSession()
    } catch (err) {
      setError(messageOf(err))
    }
  }
  return (
    <div className="gate">
      <WaypointLogotype variant="stacked" tone="light" className="gate-logotype" />
      <div className="gate-card">
        <h1>Who is working?</h1>
        <p>
          The site password is the gate. The name you pick is what assignments, comments, and the activity log will show.
          {session?.authMode === 'password' ? ' Anyone with the password can switch names later.' : ''}
        </p>
        <div className="person-grid">
          {people.map((member) => (
            <button key={member.id} type="button" className="person-button" onClick={() => void choose({ memberId: member.id })}>
              <Avatar person={member} />
              <span>
                <strong>{member.displayName}</strong>
                <span className="muted"> · @{member.username}</span>
                {member.role === 'admin' && <span className="muted"> · admin</span>}
              </span>
            </button>
          ))}
        </div>
        {session?.allowSelfSignup && (
          <form
            className="stack"
            onSubmit={(event) => {
              event.preventDefault()
              if (name.trim()) void choose(isFirstSetup ? { displayName: name.trim(), defaultAccent: colorway } : { displayName: name.trim() })
            }}
          >
            <label className="field">
              <span className="field-label">{people.length ? 'Or add yourself' : 'Add the first person'}</span>
              <input value={name} onChange={(event) => setName(event.target.value)} placeholder="Your name" />
            </label>
            {isFirstSetup && (
              <div className="field">
                <span className="field-label">Site colorway</span>
                <div className="colorway-grid" role="radiogroup" aria-label="Choose site colorway">
                  {ACCENT_KEYS.map((key) => {
                    const info = ACCENTS[key]
                    const on = colorway === key
                    return (
                      <button
                        key={key}
                        type="button"
                        role="radio"
                        aria-checked={on}
                        className={on ? 'colorway-pill on' : 'colorway-pill'}
                        onClick={() => setColorway(key)}
                      >
                        <span className="colorway-dot" style={{ background: info.light.accent }} aria-hidden="true" />
                        <span>{info.name}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
            <button className="primary" type="submit" disabled={!name.trim()}>
              {people.length ? 'Join the workspace' : 'Create the workspace'}
            </button>
          </form>
        )}
        {error && <p className="banner bad">{error}</p>}
      </div>
    </div>
  )
}

function Shell({ onSwitchServer }: { onSwitchServer: () => void }) {
  const branding = useBranding()
  const route = useRoute()
  const session = useStore((s) => s.session)
  const snapshot = useStore((s) => s.snapshot)
  const toast = useStore((s) => s.toast)
  const showToast = useStore((s) => s.showToast)
  const loadSession = useStore((s) => s.loadSession)
  const [query, setQuery] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  const [switching, setSwitching] = useState(false)
  const [changingPassword, setChangingPassword] = useState(false)
  const [aiConnectorsOpen, setAiConnectorsOpen] = useState(false)
  const [managingInvites, setManagingInvites] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  useEffect(() => {
    const title =
      route.name === 'board' && snapshot?.board.id === route.boardId ? `${brandTitle(branding)} · ${snapshot.board.title}` : brandTitle(branding)
    document.title = title
  }, [route, snapshot, branding])
  const [pausedToast, setPausedToast] = useState<Toast | null>(null)
  useEffect(() => {
    if (!toast || toast.persistent) return
    if (toast.pauseOnInteraction && pausedToast === toast) return
    const timer = window.setTimeout(() => showToast(null), toast.undo ? 8000 : 4200)
    return () => window.clearTimeout(timer)
  }, [toast, showToast, pausedToast])

  const me = session?.me
  // Board themes also restyle the top bar, which sits outside the board page.
  const shellCustom =
    route.name === 'board' && snapshot?.board.id === route.boardId
      ? resolveBoardTheme(snapshot.board.theme, snapshot.customThemes, snapshot.board.thumbnailThemeTokens, snapshot.board.backgroundThemeTokens)
      : null
  const shellRaw = route.name === 'board' && snapshot?.board.id === route.boardId ? boardTheme(snapshot.board.theme) : 'default'
  const shellTheme = boardThemeAttr(shellRaw, shellCustom, shellRaw)
  // Accent palette v2: the W-Joinery Monogram's signal beam (and accent UI) follows the board theme on boards,
  // or the site's chosen default colorway on global screens.
  useRootAccent(shellRaw, shellCustom, branding.defaultAccent, route.name === 'board')
  const globalHeaderLeft = (
    <>
    <WorkspaceSwitcherButton onOpen={onSwitchServer} />
    <nav className="top-nav">
      <a href="/" aria-current={route.name === 'home' ? 'page' : undefined} onClick={(event) => { event.preventDefault(); go('') }}>
        <span>Boards</span>
      </a>
      <a href="/my-work" aria-current={route.name === 'my-work' ? 'page' : undefined} onClick={(event) => { event.preventDefault(); go('my-work') }}>
        <span>My Work</span>
      </a>
      <a href="/search" aria-current={route.name === 'search' ? 'page' : undefined} onClick={(event) => { event.preventDefault(); go('search') }}>
        <span>Search</span>
      </a>
      {me?.role === 'admin' && (
        <a href="/admin" className="top-admin" aria-current={route.name === 'admin' ? 'page' : undefined} onClick={(event) => { event.preventDefault(); go('admin') }}>
          <span>Admin</span>
        </a>
      )}
    </nav>
    </>
  )
  const globalHeaderRight = (
    <>
    <form
      className="top-search"
      onSubmit={(event) => {
        event.preventDefault()
        go(`search?q=${encodeURIComponent(query.trim())}`)
      }}
    >
      <input
        ref={searchRef}
        aria-label="Search cards"
        placeholder="Search cards"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <button
        type="button"
        className="icon-btn top-search-go"
        aria-label="Search"
        title="Search"
        onMouseDown={(event) => {
          // Keep focus where it is so the click can tell whether the user was typing in the box.
          event.preventDefault()
        }}
        onClick={() => {
          const input = searchRef.current
          // On phones the search box is hidden, so this button opens the Search page.
          if (!input || input.offsetParent === null) {
            go(query.trim() ? `search?q=${encodeURIComponent(query.trim())}` : 'search')
            return
          }
          // Not typing in the box yet: put the cursor there.
          if (document.activeElement !== input) {
            input.focus()
            return
          }
          // Already in the box with text: act like Enter.
          if (query.trim()) go(`search?q=${encodeURIComponent(query.trim())}`)
        }}
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
          <circle cx="10.5" cy="10.5" r="6.5" />
          <path d="M15.5 15.5 21 21" />
        </svg>
      </button>
      <button type="button" className="top-feedback" onClick={() => setFeedbackOpen(true)} aria-haspopup="dialog" title="Feedback, Requests, and Bug Report Form">
        <span className="ws-unslant">
          <span aria-hidden="true" className="top-feedback-icon">✎</span>
          <span>Feedback</span>
        </span>
      </button>
      <Notifications />
      {me && (
        <Menu align="right" label={<Avatar person={me} />}>
          <div className="menu-note">
            Working as {me.displayName}
            <div className="muted">@{me.username}</div>
          </div>
          <MenuItem onClick={() => go('profile')}>Profile</MenuItem>
          <MenuItem onClick={() => go('people')}>People</MenuItem>
          {me.role === 'admin' && <MenuItem onClick={() => setManagingInvites(true)}>People &amp; Invites</MenuItem>}
          {me.role === 'admin' && <MenuItem onClick={() => go('admin')}>Admin Console</MenuItem>}
          <MenuItem onClick={() => go('import')}>Import a board</MenuItem>
          <MenuItem onClick={() => setAiConnectorsOpen(true)}>AI Connectors</MenuItem>
          {session?.jira && me.role === 'admin' && <MenuItem onClick={() => go('jira')}>Jira</MenuItem>}
          {session?.authMode === 'password' && (
            <MenuItem onClick={() => setChangingPassword(true)}>
              {me.hasPassword ? 'Change password' : 'Set personal password'}
            </MenuItem>
          )}
          {session?.authMode === 'password' && me.role === 'admin' && (
            <MenuItem onClick={() => setSwitching(true)}>Switch person</MenuItem>
          )}
          {session?.authMode === 'password' && (
            <MenuItem
              onClick={() => {
                void api('logout', { method: 'POST' }).then(() => loadSession())
              }}
            >
              Sign out
            </MenuItem>
          )}
          {isNativeApp() && (
            <MenuItem onClick={onSwitchServer}>
              Switch workspace
            </MenuItem>
          )}
        </Menu>
      )}
    </form>
    </>
  )

  return (
    <div
      className="app"
      data-theme={shellTheme}
      data-theme-dark={customThemeDark(shellCustom)}
      data-theme-kind={customThemeKind(shellCustom)}
      style={customThemeStyle(shellCustom) as CSSProperties}
    >
      <header className="topbar">
        <a className="brand" href={href('')} onClick={(event) => { event.preventDefault(); go('') }}>
          <WaypointLogotype tone="light" randomSpin />
        </a>
        {globalHeaderLeft}
        {globalHeaderRight}
      </header>
      <main className="main">
        <Suspense fallback={<div className="muted" style={{ padding: 24 }}>Loading…</div>}>
          {route.name === 'home' && <HomePage />}
          {route.name === 'my-work' && <MyWorkPage />}
          {route.name === 'search' && <SearchPage />}
          {route.name === 'people' && <PeoplePage />}
          {route.name === 'profile' && <ProfilePage />}
          {route.name === 'import' && <ImportPage />}
          {route.name === 'jira' && <JiraPage />}
          {route.name === 'admin' && <AdminPage />}
          {route.name === 'board' && <BoardPage boardId={route.boardId} view={route.view} cardId={route.cardId} />}
        </Suspense>
      </main>
      {switching && session?.authMode === 'password' && me?.role === 'admin' && (
        <SwitchPerson
          onClose={() => setSwitching(false)}
          onPick={async (memberId) => {
            const next = await api<{ me: { username: string } | null }>('api/session/identity', { method: 'POST', body: JSON.stringify({ memberId }) })
            rememberUser(next?.me?.username)
            setSwitching(false)
            await loadSession()
          }}
        />
      )}
      <Suspense fallback={null}>
        {aiConnectorsOpen && me && <AiConnectorsDialog onClose={() => setAiConnectorsOpen(false)} isAdmin={me.role === 'admin'} />}
        {changingPassword && session?.authMode === 'password' && me && (
          <ChangePasswordDialog
            hasPassword={!!me.hasPassword}
            onClose={() => setChangingPassword(false)}
            onSaved={async () => {
              await loadSession()
              showToast({ text: 'Password updated' })
            }}
          />
        )}
        {managingInvites && me?.role === 'admin' && (
          <PeopleInvitesDialog onClose={() => setManagingInvites(false)} />
        )}
        {feedbackOpen && me && <FeedbackDialog isAdmin={me.role === 'admin'} onClose={() => setFeedbackOpen(false)} />}
      </Suspense>
      <JoyfulCelebrationPeek />
      {toast && (
        <div
          className={'toast' + (toast.pauseOnInteraction ? ' toast-date-picker' : '')}
          role="status"
          onMouseEnter={() => { if (toast.pauseOnInteraction) setPausedToast(toast) }}
          onMouseLeave={(event) => {
            if (!event.currentTarget.contains(document.activeElement)) setPausedToast(null)
          }}
          onFocus={() => { if (toast.pauseOnInteraction) setPausedToast(toast) }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null) && !event.currentTarget.matches(':hover')) setPausedToast(null)
          }}
        >
          <JoyfulToastMascot text={toast.text} />
          <span>{toast.text}</span>
          {toast.undo && (
            <button
              type="button"
              onClick={() => {
                const undo = toast.undo
                showToast(null)
                void undo?.().catch((err) => showToast({ text: messageOf(err) }))
              }}
            >
              Undo
            </button>
          )}
          {toast.retry && (
            <button
              type="button"
              onClick={() => {
                const retry = toast.retry
                showToast(null)
                void retry?.().catch((err) => showToast({ text: messageOf(err) }))
              }}
            >
              Retry
            </button>
          )}
          {toast.persistent && (
            <button type="button" aria-label="Dismiss notification" onClick={() => showToast(null)}>×</button>
          )}
        </div>
      )}
    </div>
  )

  }

function SwitchPerson({ onClose, onPick }: { onClose: () => void; onPick: (id: string) => Promise<void> }) {
  const allMembers = useStore((s) => s.session?.members)
  const people = useMemo(() => (allMembers ? allMembers.filter((member) => !member.deactivated) : EMPTY_MEMBERS), [allMembers])
  const me = useStore((s) => s.session?.me?.id)
  return (
    <div className="backdrop" onMouseDown={onClose}>
      <div className="dialog" role="dialog" aria-label="Switch person" onMouseDown={(event) => event.stopPropagation()}>
        <header className="dialog-head">
          <h2>Switch person</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">×</button>
        </header>
        <div className="dialog-body">
          <p className="muted">The site password still protects the workspace. This only changes the name on new activity.</p>
          <div className="person-grid">
            {people.map((member) => (
              <button key={member.id} type="button" className="person-button" onClick={() => void onPick(member.id)}>
                <Avatar person={member} />
                <span>
                  {member.displayName}
                  {member.id === me ? <span className="muted"> · current</span> : null}
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

function Notifications() {
  const wrapRef = useRef<HTMLDivElement>(null)
  const notifications = useStore((s) => s.notifications)
  const unread = useStore((s) => s.session?.unreadNotifications ?? 0)
  const loadNotifications = useStore((s) => s.loadNotifications)
  const loadSession = useStore((s) => s.loadSession)
  async function open(note: Notification) {
    await api('api/notifications/read', { method: 'POST', body: JSON.stringify({ ids: [note.id] }) })
    await Promise.all([loadNotifications(), loadSession()])
    if (note.boardId && note.cardId) go(boardPath(note.boardId, `/c/${encodeURIComponent(note.cardId)}`))
    else if (note.boardId) go(boardPath(note.boardId))
  }
  const badge = badgeText(unread)
  return (
    <div className="notif-anchor" ref={wrapRef}>
    <Menu
      align="right"
      buttonClass="icon-btn notif-bell-btn"
      onOpenChange={(open) => {
        if (open) window.dispatchEvent(new CustomEvent(NOTIFICATIONS_OPEN_EVENT))
      }}
      label={
        <span className="notif-bell" aria-label={unread ? '`${unread} unread notifications`' : 'Notifications'} title="Notifications">
          <BellIcon />
          {badge && (
            <span className="notif-badge" aria-hidden="true" data-notif-badge="">
              {badge}
            </span>
          )}
        </span>
      }
    >
      <div className="split" style={{ padding: '4px 8px' }}>
        <strong>Notifications</strong>
        {unread > 0 && (
          <button
            type="button"
            className="text-btn"
            onClick={() => {
              void api('api/notifications/read', { method: 'POST', body: JSON.stringify({ all: true }) }).then(() =>
                Promise.all([loadNotifications(), loadSession()]),
              )
            }}
          >
            Mark all read
          </button>
        )}
      </div>
      <div className="note-list">
        {notifications.length === 0 && <p className="menu-note">Nothing waiting.</p>}
        {notifications.map((note) => (
          <button key={note.id} type="button" className={note.readAt ? 'note' : 'note unread'} onClick={() => void open(note)}>
            <div>{noteLabel(note)}</div>
            <div className="muted">{ago(note.createdAt)}</div>
          </button>
        ))}
      </div>
    </Menu>
    <NotificationBubbles anchorRef={wrapRef} />
    </div>
  )
}

function noteLabel(note: Notification): string {
  const title = note.data.cardTitle || 'a card'
  if (note.type === 'mention') return `You were mentioned on “${title}”`
  const item = note.data.item
  if (note.type === 'assigned') return item ? `You were assigned “${item}” on “${title}”` : `You were assigned to “${title}”`
  if (note.type === 'due_soon') return item ? `“${item}” on “${title}” is due soon` : `“${title}” is due soon`
  if (note.type === 'overdue') return item ? `“${item}” on “${title}” is overdue` : `“${title}” is overdue`
  return `New comment on “${title}”`
}

