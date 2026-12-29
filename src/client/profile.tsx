import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { api } from './api'
import { go } from './route'
import { useStore } from './store'
import { saveHomePreference, useHomePreference, type HomeView } from './homeView'
import { Avatar, messageOf } from './ui'
import { AvatarCropEditor, type CropSource, type SavedCrop } from './avatarCropEditor'

const ROLE_LABEL: Record<string, string> = { admin: 'Admin', member: 'Member', observer: 'Observer' }

export function ProfilePage() {
  const session = useStore((s) => s.session)
  const loadSession = useStore((s) => s.loadSession)
  const me = session?.me
  const [name, setName] = useState(me?.displayName ?? '')
  const [tag, setTag] = useState(me?.username ?? '')
  const [error, setError] = useState('')
  const [saved, setSaved] = useState('')
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const meId = me?.id

  // Keep the form in step when the profile changes elsewhere (another tab, an admin edit).
  useEffect(() => {
    if (!me) return
    setName(me.displayName)
    setTag(me.username)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meId, me?.displayName, me?.username])

  // The photo waiting in the crop editor. Nothing is uploaded until "Save photo".
  const [cropSource, setCropSource] = useState<CropSource | null>(null)
  const [cropError, setCropError] = useState('')
  const cropUrlRef = useRef<string | null>(null)
  // The newly picked photo, sent along with the crop so the server keeps the uncropped original.
  const pendingOriginalRef = useRef<File | null>(null)

  const releaseCropUrl = useCallback(() => {
    if (cropUrlRef.current) URL.revokeObjectURL(cropUrlRef.current)
    cropUrlRef.current = null
  }, [])

  // Revoke any object URL if the page unmounts while the editor is open.
  useEffect(() => releaseCropUrl, [releaseCropUrl])

  const closeEditor = useCallback(() => {
    releaseCropUrl()
    setCropSource(null)
    setCropError('')
    if (fileRef.current) fileRef.current.value = ''
  }, [releaseCropUrl])

  function openEditor(next: CropSource) {
    releaseCropUrl()
    cropUrlRef.current = next.owned ? next.url : null
    setCropError('')
    setCropSource(next)
  }

  function pickFile(file: File | undefined) {
    // Reset right away so picking the same file again still fires a change event.
    if (fileRef.current) fileRef.current.value = ''
    if (!file || !me) return
    setError('')
    setSaved('')
    if (!/^image\/(png|jpeg|webp|gif)$/i.test(file.type)) {
      setError('Choose a PNG, JPEG, WebP or GIF image.')
      return
    }
    if (file.size > 25 * 1024 * 1024) {
      setError('Profile pictures must be 25 MB or smaller.')
      return
    }
    pendingOriginalRef.current = file
    openEditor({ url: URL.createObjectURL(file), owned: true, name: file.name })
  }

  async function adjustCurrent() {
    if (!me?.avatarUrl) return
    setError('')
    setSaved('')
    setBusy(true)
    try {
      // Load the stored uncropped photo and the saved zoom/pan, so earlier edits can be undone.
      const info = (await api(`api/members/${me.id}/avatar-edit`)) as { imageUrl: string; hasOriginal: boolean; crop: SavedCrop | null }
      pendingOriginalRef.current = null
      // Same-origin saved picture; the browser sends the session cookie with the image request.
      openEditor({ url: info.imageUrl, owned: false, name: 'current profile picture', initialCrop: info.crop })
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  async function saveCropped(blob: Blob, crop: SavedCrop) {
    if (!me) return
    setCropError('')
    setBusy(true)
    try {
      const form = new FormData()
      form.append('file', blob, 'profile-picture.png')
      form.append('crop', JSON.stringify(crop))
      const original = pendingOriginalRef.current
      if (original) form.append('original', original, original.name)
      else form.append('recrop', '1')
      await api(`api/members/${me.id}/avatar`, { method: 'POST', body: form })
      pendingOriginalRef.current = null
      await loadSession()
      closeEditor()
      setSaved('Profile picture updated.')
    } catch (err) {
      setCropError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  if (!me) return null

  async function saveProfile(event: FormEvent) {
    event.preventDefault()
    setError('')
    setSaved('')
    setBusy(true)
    try {
      await api('api/profile', {
        method: 'PATCH',
        body: JSON.stringify({ displayName: name.trim(), username: tag.trim().replace(/^@+/, '') }),
      })
      await loadSession()
      setSaved('Profile saved.')
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  async function removePhoto() {
    if (!me) return
    setError('')
    setSaved('')
    setBusy(true)
    try {
      await api(`api/members/${me.id}/avatar`, { method: 'DELETE' })
      await loadSession()
      setSaved('Profile picture removed.')
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  const dirty = name.trim() !== me.displayName || tag.trim().replace(/^@+/, '').toLowerCase() !== me.username

  return (
    <div className="people profile-page">
      <h1 className="board-title">Your profile</h1>
      {error && <p className="banner bad" role="alert">{error}</p>}
      {saved && <p className="banner ok" role="status">{saved}</p>}

      <section className="profile-card" aria-labelledby="profile-photo-title">
        <h2 id="profile-photo-title" className="profile-h2">Profile picture</h2>
        <div className="profile-photo">
          <Avatar person={me} size={96} />
          <div className="profile-photo-actions">
            <input
              ref={fileRef}
              id="profile-photo-input"
              className="sr-only"
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              aria-label="Upload profile picture"
              onChange={(event) => pickFile(event.target.files?.[0])}
            />
            <button type="button" className="primary" disabled={busy} onClick={() => fileRef.current?.click()}>
              {me.avatarUrl ? 'Change picture' : 'Upload picture'}
            </button>
            {me.avatarUrl && (
              <button type="button" className="ghost" disabled={busy} onClick={() => void adjustCurrent()}>Adjust picture</button>
            )}
            {me.avatarUrl && (
              <button type="button" className="ghost" disabled={busy} onClick={() => void removePhoto()}>Remove picture</button>
            )}
            <p className="muted profile-hint">PNG, JPEG, WebP or GIF, up to 25 MB. You can zoom and recenter before saving.</p>
          </div>
        </div>
      </section>

      <form className="profile-card" onSubmit={(event) => void saveProfile(event)}>
        <h2 className="profile-h2">Details</h2>
        <label className="profile-field">
          <span>Display name</span>
          <input aria-label="Display name" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="profile-field">
          <span>Tag</span>
          <span className="profile-tag-input">
            <span aria-hidden="true">@</span>
            <input
              aria-label="Tag"
              value={tag}
              maxLength={37}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(event) => setTag(event.target.value)}
            />
          </span>
          <span className="muted profile-hint">Lowercase letters, with an optional number at the end. People mention you with this tag.</span>
        </label>
        <dl className="profile-readonly">
          <div>
            <dt>Email</dt>
            <dd>{me.email ? <a href={`mailto:${me.email}`}>{me.email}</a> : <span className="muted">No email on file</span>}</dd>
          </div>
          <div>
            <dt>Role</dt>
            <dd>{ROLE_LABEL[me.role] ?? me.role}</dd>
          </div>
        </dl>
        <div className="row profile-actions">
          <button className="primary" type="submit" disabled={busy || !dirty || !name.trim() || !tag.trim()}>Save profile</button>
          <button className="ghost" type="button" onClick={() => go('people')}>Back to People</button>
        </div>
      </form>
      <HomeScreenPreference />
      {cropSource && (
        <AvatarCropEditor
          source={cropSource}
          saving={busy}
          error={cropError}
          onCancel={closeEditor}
          onChooseAnother={() => fileRef.current?.click()}
          onSave={(blob, crop) => void saveCropped(blob, crop)}
        />
      )}
    </div>
  )
}

function HomeScreenPreference() {
  const preference = useHomePreference()
  const [error, setError] = useState('')
  return (
    <section className="profile-card" aria-labelledby="profile-home-title">
      <h2 id="profile-home-title" className="profile-h2">Home screen</h2>
      <label className="profile-field">
        <span>Open this view when you go to Home</span>
        <select
          aria-label="Home screen"
          value={preference}
          onChange={(event) => {
            const ok = saveHomePreference(event.target.value as HomeView)
            setError(ok ? '' : 'Could not save this preference in your browser.')
          }}
        >
          <option value="boards">Boards (default)</option>
          <option value="control-tower">Control Tower</option>
        </select>
      </label>
      {error && <p className="banner bad" role="alert">{error}</p>}
    </section>
  )
}
