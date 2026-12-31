import { useState } from 'react'
import type { Member, Role } from '../shared/types'
import { api } from './api'
import { go } from './route'
import { useStore } from './store'
import { JoyfulBoardWalker } from './joyfulLine'
import { Avatar, messageOf } from './ui'

const ROLE_LABEL: Record<Role, string> = { admin: 'Admin', member: 'Member', viewer: 'Viewer', observer: 'Observer' }

export function PeoplePage() {
  const session = useStore((s) => s.session)
  const loadSession = useStore((s) => s.loadSession)
  const me = session?.me
  const admin = me?.role === 'admin'
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const people = session?.members ?? []

  async function save(id: string, patch: Record<string, unknown>) {
    setError('')
    try {
      await api(`api/members/${id}`, { method: 'PATCH', body: JSON.stringify(patch) })
      await loadSession()
    } catch (err) {
      setError(messageOf(err))
    }
  }

  return (
    <div className="people">
      <div className="people-head">
        <h1 className="board-title">People</h1>
      </div>
      {admin ? (
        <p className="muted people-intro">
          Team directory. Names here are who cards can be assigned to. Use the role and status controls to manage access;
          each person edits their own name, tag and photo on their Profile.
        </p>
      ) : (
        <p className="muted people-intro">Team directory</p>
      )}
      {error && <p className="banner bad">{error}</p>}
      <JoyfulBoardWalker className="jl-walker-section" role="human" scale={0.23} height={38} />
      <ul className="people-list">
        {people.map((person) => (
          <PersonRow key={person.id} person={person} admin={!!admin} self={person.id === me?.id} onSave={save} />
        ))}
      </ul>
      {admin && (
        <form
          className="row"
          style={{ marginTop: 16 }}
          onSubmit={(event) => {
            event.preventDefault()
            void api<Member>('api/members', { method: 'POST', body: JSON.stringify({ displayName: name }) })
              .then(() => {
                setName('')
                return loadSession()
              })
              .catch((err) => setError(messageOf(err)))
          }}
        >
          <input aria-label="New person" placeholder="Add a person" value={name} onChange={(event) => setName(event.target.value)} />
          <button className="primary" type="submit" disabled={!name.trim()}>Add</button>
        </form>
      )}
    </div>
  )
}

function PersonRow({
  person,
  admin,
  self,
  onSave,
}: {
  person: Member
  admin: boolean
  self: boolean
  onSave: (id: string, patch: Record<string, unknown>) => Promise<void>
}) {
  return (
    <li className={`person-row${person.deactivated ? ' inactive' : ''}`}>
      <Avatar person={person} size={44} />
      <div className="person-main">
        <div className="person-line1">
          <span className="person-name">{person.displayName}</span>
          {self && (
            <button
              type="button"
              className="person-edit-pencil"
              aria-label="Edit my profile"
              title="Edit my profile"
              onClick={() => go('profile')}
            >
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
            </button>
          )}
          <span className="person-tag">(@{person.username})</span>
          {self && <span className="person-you">You</span>}
          {person.deactivated && <span className="person-inactive">inactive</span>}
        </div>
        <div className="person-line2">
          {person.email ? (
            <a className="person-email" href={`mailto:${person.email}`}>{person.email}</a>
          ) : (
            <span className="muted person-noemail">No email on file</span>
          )}
        </div>
      </div>
      <div className="person-side">
        {admin ? (
          <>
            <select aria-label={`Role for ${person.displayName}`} value={person.role} onChange={(event) => void onSave(person.id, { role: event.target.value as Role })}>
              <option value="member">Member</option>
              <option value="observer">Observer</option>
              <option value="admin">Admin</option>
            </select>
            <button type="button" className="ghost" onClick={() => void onSave(person.id, { deactivated: !person.deactivated })}>
              {person.deactivated ? 'Reactivate' : 'Deactivate'}
            </button>
          </>
        ) : (
          <span className={`role-badge role-${person.role}`}>{ROLE_LABEL[person.role] ?? person.role}</span>
        )}
      </div>
    </li>
  )
}
