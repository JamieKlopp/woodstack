import { useCallback, useEffect, useMemo, useState } from 'react'
import type { MemberStatus, Role } from '../shared/types'
import { ApiError, api } from './api'
import { ago } from './format'
import { go } from './route'
import { useStore } from './store'
import { Avatar, Dialog, Field, messageOf } from './ui'
import { PeopleInvitesDialog } from './invites'
import { BrandingPanel } from './brandingAdmin'
import { AgentsAdminPanel } from './agentsAdmin'
import { AuditLogPanel } from './auditLogPanel'
import { SsoAdminPanel } from './ssoAdmin'
import { RateLimitsPanel } from './rateLimitsAdmin'

interface BoardAccess { boardId: string; title: string; role: Role; visibility: string; archived: boolean; addedAt: string }
interface AdminUser {
  id: string
  username: string
  displayName: string
  initials: string
  color: string
  email: string | null
  role: Role
  status: MemberStatus
  createdAt: string
  updatedAt: string | null
  external: boolean
  boards: BoardAccess[]
  assignedCards: number
}
interface AdminBoard { id: string; title: string; visibility: string; archived: boolean; template: boolean }
interface AuditEntry { id: number; actorName: string | null; action: string; targetName: string | null; summary: string; createdAt: string }

const WS_ROLE_LABEL: Record<Role, string> = { admin: 'Workspace Admin', member: 'Member', viewer: 'Viewer', observer: 'Observer' }
const BOARD_ROLE_LABEL: Record<Role, string> = { admin: 'Board Admin', member: 'Member', viewer: 'Viewer', observer: 'Observer' }
const ROLES: Role[] = ['admin', 'member', 'viewer', 'observer']

function RoleBadge({ role, board = false }: { role: Role; board?: boolean }) {
  return <span className={'adm-badge role-' + role}>{board ? BOARD_ROLE_LABEL[role] : WS_ROLE_LABEL[role]}</span>
}
function StatusBadge({ status }: { status: MemberStatus }) {
  return <span className={'adm-badge status-' + status}>{status === 'active' ? 'Active' : 'Suspended'}</span>
}

export function AdminPage() {
  const me = useStore((s) => s.session?.me)
  const loadSession = useStore((s) => s.loadSession)
  const [users, setUsers] = useState<AdminUser[]>([])
  const [boards, setBoards] = useState<AdminBoard[]>([])
  const [auditLog, setAudit] = useState<AuditEntry[]>([])
  const [state, setState] = useState<'loading' | 'ready' | 'denied' | 'error'>('loading')
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [roleFilter, setRoleFilter] = useState<'' | Role>('')
  const [statusFilter, setStatusFilter] = useState<'' | MemberStatus>('')
  const [adding, setAdding] = useState(false)
  const [inviting, setInviting] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [notice, setNotice] = useState('')

  const refresh = useCallback(async () => {
    try {
      const [u, a] = await Promise.all([
        api<{ users: AdminUser[]; boards: AdminBoard[] }>('api/admin/users'),
        api<{ entries: AuditEntry[] }>('api/admin/audit?limit=50'),
      ])
      setUsers(u.users)
      setBoards(u.boards)
      setAudit(a.entries)
      setState('ready')
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) setState('denied')
      else {
        setError(messageOf(err))
        setState('error')
      }
    }
  }, [])
  useEffect(() => {
    void refresh()
  }, [refresh])

  const after = useCallback(
    async (message?: string) => {
      if (message) setNotice(message)
      await refresh()
      await loadSession()
    },
    [refresh, loadSession],
  )

  const stats = useMemo(
    () => ({
      total: users.length,
      active: users.filter((u) => u.status === 'active').length,
      suspended: users.filter((u) => u.status === 'suspended').length,
      admins: users.filter((u) => u.role === 'admin' && u.status === 'active').length,
    }),
    [users],
  )
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return users.filter(
      (u) =>
        (!roleFilter || u.role === roleFilter) &&
        (!statusFilter || u.status === statusFilter) &&
        (!q || u.displayName.toLowerCase().includes(q) || u.username.includes(q) || (u.email ?? '').includes(q)),
    )
  }, [users, query, roleFilter, statusFilter])
  const editing = users.find((u) => u.id === editingId) ?? null

  return (
    <div className="admin-page">
      <div className="adm-head">
        <div>
          <a className="adm-back" href="/" onClick={(event) => { event.preventDefault(); go('') }}>← Back to boards</a>
          <h1 className="board-title">Admin Console</h1>
          <p className="muted adm-sub">Manage AI teammates, workspace people, roles, SSO, and governance.</p>
        </div>
        {state === 'ready' && (
          <div className="row" style={{ gap: 8 }}>
            <button type="button" onClick={() => setInviting(true)}>Invite by link</button>
            <button type="button" className="primary" onClick={() => setAdding(true)}>+ Add user</button>
          </div>
        )}
      </div>
      {state === 'loading' && <p className="muted">Loading users…</p>}
      {state === 'denied' && <p className="banner bad">Only workspace admins can open the Admin Console.</p>}
      {state === 'error' && <p className="banner bad">{error}</p>}
      {notice && (
        <p className="banner adm-notice" role="status">
          {notice} <button type="button" className="text-btn" onClick={() => setNotice('')}>Dismiss</button>
        </p>
      )}
      {state === 'ready' && (
        <>
          <AgentsAdminPanel users={users} onChanged={() => void refresh()} />
          <section className="adm-people-section">
            <div className="adm-section-head">
              <h2>People &amp; Workspace Roles</h2>
              <p className="muted">Add people, change emails, set workspace and board roles, suspend or delete accounts.</p>
            </div>
            <div className="adm-stats">
              <Stat label="Total users" value={stats.total} />
              <Stat label="Active" value={stats.active} />
              <Stat label="Suspended" value={stats.suspended} />
              <Stat label="Workspace admins" value={stats.admins} />
            </div>
            <div className="adm-toolbar">
              <input aria-label="Search users" placeholder="Search name, username or email" value={query} onChange={(e) => setQuery(e.target.value)} />
              <select aria-label="Filter by role" value={roleFilter} onChange={(e) => setRoleFilter(e.target.value as '' | Role)}>
                <option value="">All roles</option>
                {ROLES.map((r) => <option key={r} value={r}>{WS_ROLE_LABEL[r]}</option>)}
              </select>
              <select aria-label="Filter by status" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as '' | MemberStatus)}>
                <option value="">All statuses</option>
                <option value="active">Active</option>
                <option value="suspended">Suspended</option>
              </select>
            </div>
            <div className="adm-table-wrap">
              <table className="adm-table">
                <thead>
                  <tr><th>Name</th><th>Email</th><th>Workspace role</th><th>Status</th><th>Boards</th><th aria-label="Actions" /></tr>
                </thead>
                <tbody>
                  {shown.map((u) => (
                    <tr key={u.id} className={u.status === 'suspended' ? 'is-suspended' : undefined}>
                      <td>
                        <span className="adm-person">
                          <Avatar person={u} />
                          <span>
                            <strong>{u.displayName}</strong>{u.id === me?.id && <span className="muted"> (you)</span>}
                            <span className="muted adm-user">@{u.username}</span>
                          </span>
                        </span>
                      </td>
                      <td className="adm-email">{u.email ?? <span className="muted">No email</span>}</td>
                      <td><RoleBadge role={u.role} /></td>
                      <td><StatusBadge status={u.status} /></td>
                      <td>{u.boards.length}</td>
                      <td className="adm-actions">
                        <button type="button" className="ghost" onClick={() => setEditingId(u.id)} aria-label={'Manage ' + u.displayName}>Manage</button>
                      </td>
                    </tr>
                  ))}
                  {shown.length === 0 && (
                    <tr><td colSpan={6} className="muted">No users match.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
          <SsoAdminPanel onChanged={() => void refresh()} />
          <BrandingPanel onChanged={() => void refresh()} />
          <RateLimitsPanel />
          <section className="adm-audit-unified">
            <h2>Audit Log (Humans &amp; AI Agents)</h2>
            <p className="muted">Inspect every human action, AI agent action, proposal, approval, and rejection across the workspace.</p>
            <AuditLogPanel members={useStore.getState().session?.members ?? []} boards={boards} />
          </section>
          <section className="adm-audit">
            <h2>Admin activity</h2>
            {auditLog.length === 0 && <p className="muted">No admin changes yet.</p>}
            <ul>
              {auditLog.map((e) => (
                <li key={e.id}>
                  <span className="adm-audit-what">{e.summary}</span>
                  <span className="muted adm-audit-meta">{e.actorName ?? 'Someone'} · {ago(e.createdAt)} · <time dateTime={e.createdAt}>{new Date(e.createdAt).toLocaleString()}</time></span>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
      {adding && <AddUserDialog boards={boards} onClose={() => setAdding(false)} onDone={(u) => { setAdding(false); void after('Added ' + u.displayName + '.') }} />}
      {editing && (
        <EditUserDialog
          key={editing.id}
          user={editing}
          boards={boards}
          self={editing.id === me?.id}
          onClose={() => setEditingId(null)}
          onChanged={(message) => void after(message)}
          onDeleted={(message) => { setEditingId(null); void after(message) }}
          onDeleteFailed={() => void after()}
        />
      )}
    </div>
  )
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="adm-stat">
      <span className="adm-stat-value">{value}</span>
      <span className="adm-stat-label">{label}</span>
    </div>
  )
}

function AddUserDialog({ boards, onClose, onDone }: { boards: AdminBoard[]; onClose: () => void; onDone: (u: AdminUser) => void }) {
  const [displayName, setName] = useState('')
  const [email, setEmail] = useState('')
  const [username, setUsername] = useState('')
  const [role, setRole] = useState<Role>('member')
  const [access, setAccess] = useState<Record<string, Role>>({})
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const open = boards.filter((b) => !b.archived)
  async function submit() {
    setBusy(true)
    setError('')
    try {
      const user = await api<AdminUser>('api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          displayName,
          email,
          username: username.trim() || undefined,
          role,
          boards: Object.entries(access).map(([boardId, r]) => ({ boardId, role: r })),
        }),
      })
      onDone(user)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title="Add user" onClose={onClose} wide>
      <form className="adm-form" onSubmit={(e) => { e.preventDefault(); void submit() }}>
        {error && <p className="banner bad">{error}</p>}
        <div className="adm-grid">
          <Field label="Full name"><input required value={displayName} onChange={(e) => setName(e.target.value)} autoFocus /></Field>
          <Field label="Email address"><input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" /></Field>
          <Field label="Username"><input value={username} onChange={(e) => setUsername(e.target.value)} placeholder={email.split('@')[0] || 'auto from email'} /></Field>
          <Field label="Workspace role">
            <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
              {ROLES.map((r) => <option key={r} value={r}>{WS_ROLE_LABEL[r]}</option>)}
            </select>
          </Field>
        </div>
        <fieldset className="adm-boards-pick">
          <legend>Board access (optional)</legend>
          {open.length === 0 && <p className="muted">No boards yet.</p>}
          {open.map((b) => (
            <div key={b.id} className="adm-board-pick-row">
              <label className="row">
                <input
                  type="checkbox"
                  checked={b.id in access}
                  onChange={(e) => setAccess((cur) => {
                    const next = { ...cur }
                    if (e.target.checked) next[b.id] = 'member'
                    else delete next[b.id]
                    return next
                  })}
                />
                <span>{b.title}</span>
                {b.visibility === 'private' && <span className="muted">private</span>}
              </label>
              {b.id in access && (
                <select aria-label={'Role on ' + b.title} value={access[b.id]} onChange={(e) => setAccess((cur) => ({ ...cur, [b.id]: e.target.value as Role }))}>
                  {ROLES.map((r) => <option key={r} value={r}>{BOARD_ROLE_LABEL[r]}</option>)}
                </select>
              )}
            </div>
          ))}
        </fieldset>
        <div className="row adm-form-actions">
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={busy || !displayName.trim() || !email.trim()}>{busy ? 'Adding…' : 'Add user'}</button>
        </div>
      </form>
    </Dialog>
  )
}

function EditUserDialog({
  user,
  boards,
  self,
  onClose,
  onChanged,
  onDeleted,
  onDeleteFailed,
}: {
  user: AdminUser
  boards: AdminBoard[]
  self: boolean
  onClose: () => void
  onChanged: (message: string) => void
  onDeleted: (message: string) => void
  onDeleteFailed: () => void
}) {
  const [displayName, setName] = useState(user.displayName)
  const [email, setEmail] = useState(user.email ?? '')
  const [username, setUsername] = useState(user.username)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [addBoard, setAddBoard] = useState('')
  const [addRole, setAddRole] = useState<Role>('member')
  const [newPassword, setNewPassword] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [confirmText, setConfirmText] = useState('')

  async function run(fn: () => Promise<unknown>, message: string) {
    setBusy(true)
    setError('')
    try {
      await fn()
      onChanged(message)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }
  const patch = (body: Record<string, unknown>, message: string) =>
    run(() => api('api/admin/users/' + user.id, { method: 'PATCH', body: JSON.stringify(body) }), message)
  const profileDirty = displayName.trim() !== user.displayName || email.trim().toLowerCase() !== (user.email ?? '') || username.trim().toLowerCase() !== user.username
  const onBoards = new Set(user.boards.map((b) => b.boardId))
  const addable = boards.filter((b) => !onBoards.has(b.id) && !b.archived)

  return (
    <Dialog title={'Manage ' + user.displayName} onClose={onClose} wide>
      <div className="adm-form">
        {error && <p className="banner bad">{error}</p>}
        <section>
          <h3>Profile</h3>
          <form
            className="adm-grid"
            onSubmit={(e) => {
              e.preventDefault()
              void patch({ displayName: displayName.trim(), email: email.trim(), username: username.trim() }, 'Saved profile for ' + displayName.trim() + '.')
            }}
          >
            <Field label="Full name"><input value={displayName} onChange={(e) => setName(e.target.value)} /></Field>
            <Field label="Email address"><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
            <Field label="Username"><input value={username} onChange={(e) => setUsername(e.target.value)} /></Field>
            <div className="adm-save"><button type="submit" className="primary" disabled={busy || !profileDirty}>Save profile</button></div>
          </form>
          <p className="muted adm-meta">Created {new Date(user.createdAt).toLocaleDateString()}{user.updatedAt ? ' · updated ' + ago(user.updatedAt) : ''} · assigned to {user.assignedCards} card{user.assignedCards === 1 ? '' : 's'}</p>
        </section>
        <section>
          <h3>Workspace access</h3>
          <div className="adm-grid">
            <Field label="Workspace role">
              <select value={user.role} disabled={busy || (self && user.role === 'admin')} onChange={(e) => void patch({ role: e.target.value }, user.displayName + ' is now ' + WS_ROLE_LABEL[e.target.value as Role] + '.')}>
                {ROLES.map((r) => <option key={r} value={r}>{WS_ROLE_LABEL[r]}</option>)}
              </select>
            </Field>
            <Field label="Status">
              <select value={user.status} disabled={busy || self} onChange={(e) => void patch({ status: e.target.value }, user.displayName + (e.target.value === 'suspended' ? ' is suspended.' : ' is active again.'))}>
                <option value="active">Active</option>
                <option value="suspended">Suspended</option>
              </select>
            </Field>
          </div>
          <p className="muted adm-meta">
            Workspace Admins manage every board and this console. Members work on workspace boards and boards they are added to. Observers can view but not edit, unless given a board role. Suspended people cannot sign in as themselves.
            {self && ' You cannot demote or suspend yourself.'}
          </p>
        </section>
        <section>
          <h3>Board access</h3>
          {user.boards.length === 0 && <p className="muted">Not on any board.</p>}
          {user.boards.length > 0 && (
            <table className="adm-table adm-board-table">
              <thead><tr><th>Board</th><th>Board role</th><th aria-label="Remove" /></tr></thead>
              <tbody>
                {user.boards.map((b) => (
                  <tr key={b.boardId}>
                    <td>{b.title}{b.archived && <span className="muted"> (archived)</span>}{b.visibility === 'private' && <span className="muted"> · private</span>}</td>
                    <td>
                      <select aria-label={'Board role on ' + b.title} value={b.role} disabled={busy} onChange={(e) => void run(() => api('api/admin/users/' + user.id + '/boards/' + b.boardId, { method: 'PUT', body: JSON.stringify({ role: e.target.value }) }), user.displayName + ' is now ' + BOARD_ROLE_LABEL[e.target.value as Role] + ' on ' + b.title + '.')}>
                        {ROLES.map((r) => <option key={r} value={r}>{BOARD_ROLE_LABEL[r]}</option>)}
                      </select>
                    </td>
                    <td className="adm-actions">
                      <button type="button" className="ghost" disabled={busy} onClick={() => void run(() => api('api/admin/users/' + user.id + '/boards/' + b.boardId, { method: 'DELETE' }), 'Removed ' + user.displayName + ' from ' + b.title + '.')}>Remove</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {addable.length > 0 && user.status === 'active' && (
            <div className="row adm-add-board">
              <select aria-label="Add to board" value={addBoard} onChange={(e) => setAddBoard(e.target.value)}>
                <option value="">Add to a board…</option>
                {addable.map((b) => <option key={b.id} value={b.id}>{b.title}</option>)}
              </select>
              <select aria-label="Board role" value={addRole} onChange={(e) => setAddRole(e.target.value as Role)}>
                {ROLES.map((r) => <option key={r} value={r}>{BOARD_ROLE_LABEL[r]}</option>)}
              </select>
              <button
                type="button"
                className="primary"
                disabled={busy || !addBoard}
                onClick={() => {
                  const title = boards.find((b) => b.id === addBoard)?.title ?? 'the board'
                  void run(() => api('api/admin/users/' + user.id + '/boards/' + addBoard, { method: 'PUT', body: JSON.stringify({ role: addRole }) }), 'Added ' + user.displayName + ' to ' + title + '.').then(() => setAddBoard(''))
                }}
              >
                Add
              </button>
            </div>
          )}
        </section>
        <section className="adm-section">
          <h3>Account password</h3>
          <p className="muted">Set or reset a personal sign-in password (at least 8 characters) so {user.displayName} can sign in with their email and password.</p>
          <div className="adm-add-board">
            <input
              type="password"
              aria-label={'Set password for ' + user.displayName}
              placeholder="New password (min 8 chars)"
              value={newPassword}
              disabled={busy}
              onChange={(e) => setNewPassword(e.target.value)}
            />
            <button
              type="button"
              className="primary"
              disabled={busy || newPassword.length < 8}
              onClick={() => {
                void run(
                  () => api('api/admin/members/' + user.id + '/password', { method: 'POST', body: JSON.stringify({ password: newPassword }) }),
                  'Updated password for ' + user.displayName + '.',
                ).then(() => setNewPassword(''))
              }}
            >
              Set password
            </button>
          </div>
        </section>
        <section className="danger-zone">
          <h3>Delete user</h3>
          {self ? (
            <p className="muted">You cannot delete your own account.</p>
          ) : !confirming ? (
            <>
              <p className="muted">Permanently removes {user.displayName}. Their comments and history stay, signed with their name. They are taken off every card and board. This cannot be undone.</p>
              <button type="button" className="danger-btn ghost" onClick={() => setConfirming(true)}>Delete user…</button>
            </>
          ) : (
            <form
              className="adm-confirm"
              onSubmit={(e) => {
                e.preventDefault()
                setBusy(true)
                setError('')
                api<{ boardsRemoved: number; cardsUnassigned: number }>('api/admin/users/' + user.id, { method: 'DELETE', body: JSON.stringify({ confirmUsername: confirmText.trim() }) })
                  .then((r) => onDeleted('Deleted ' + user.displayName + ' (removed from ' + r.boardsRemoved + ' boards, ' + r.cardsUnassigned + ' cards).'))
                  .catch((err) => {
                    setError(messageOf(err))
                    // The delete may have gone through even if the answer never arrived (dropped connection, or a second click).
                    // Reload the list: a user who is gone closes this dialog, one who is not shows the real error.
                    onDeleteFailed()
                  })
                  .finally(() => setBusy(false))
              }}
            >
              <p className="banner bad">This permanently deletes {user.displayName}. Type the username <strong>{user.username}</strong> (not the full name) to confirm.</p>
              <input aria-label="Type the username to confirm" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} autoFocus />
              <div className="row">
                <button type="button" className="ghost" onClick={() => { setConfirming(false); setConfirmText('') }}>Cancel</button>
                <button type="submit" className="danger-solid" disabled={busy || confirmText.trim().replace(/^@+/, '').trim().toLowerCase() !== user.username}>Delete permanently</button>
              </div>
            </form>
          )}
        </section>
      </div>
    </Dialog>
  )
}
