import { getBranding } from '../shared/branding'
const appName = () => getBranding().appName
import { useEffect, useMemo, useRef, useState } from 'react'
import { LABEL_COLOR_KEYS, LABEL_COLORS, labelHex, onColor } from '../shared/palette'
import { SURFACE_SWATCHES } from '../shared/color'
import { parseMiroUrl } from '../shared/miro'
import type { Attachment, CardDetail, CardRelation, Comment, CustomFieldDef, CustomFieldType, CustomFieldValue, JiraLink, Member, SearchResult } from '../shared/types'
import { api, asset } from './api'
import { ago } from './format'
import { ActivityFeed } from './activityFeed'
import { renderMarkdown } from './markdown'
import { boardPath, go } from './route'
import { EMPTY_ACTIVE_WORK, EMPTY_MEMBERS, memberName, useStore } from './store'
import { AgentBadge, Avatar, memberById, MentionField, messageOf } from './ui'
import { AttachmentViewer, attachmentForHref } from './attachmentViewer'
import { DatePickerField, reloadCardDates, type DatePatch } from './datePicker'
import { toggleCheckItem } from './checkToggle'

export function CardSheet({ cardId, boardId, onClose }: { cardId: string; boardId: string; onClose: () => void }) {
  const card = useStore((s) => (s.card?.id === cardId ? s.card : null))
  const loadCard = useStore((s) => s.loadCard)
  const loadBoard = useStore((s) => s.loadBoard)
  const closeCard = useStore((s) => s.closeCard)
  const members = useStore((s) => s.session?.members) ?? EMPTY_MEMBERS
  const snapshot = useStore((s) => (s.snapshot?.board.id === boardId ? s.snapshot : null))
  const showToast = useStore((s) => s.showToast)
  const [error, setError] = useState('')

  useEffect(() => {
    let gone = false
    setError('')
    void loadCard(cardId).catch((err) => {
      if (!gone) setError(messageOf(err))
    })
    return () => {
      gone = true
    }
  }, [cardId, loadCard])

  const [viewerId, setViewerId] = useState<string | null>(null)
  const viewerRef = useRef<string | null>(null)
  viewerRef.current = viewerId
  useEffect(() => {
    setViewerId(null)
  }, [cardId])
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || (event.target as HTMLElement | null)?.closest('.mention-pop')) return
      if (viewerRef.current) {
        setViewerId(null)
        return
      }
      closeRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  useEffect(() => () => closeCard(), [closeCard])

  async function refresh() {
    await Promise.all([loadCard(cardId), loadBoard(boardId)])
  }

  return (
    <div className="backdrop" onMouseDown={onClose}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label={card?.title ?? 'Card'} onMouseDown={(event) => event.stopPropagation()}>
        <header className="sheet-head">
          <p className="muted" style={{ margin: 0 }}>
            {card ? `${card.board.title} · ${card.list.title}` : 'Card'}
          </p>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close card">
            ×
          </button>
        </header>
        <div
          className="sheet-scroll"
          onClick={(event) => {
            const anchor = (event.target as HTMLElement | null)?.closest('a')
            if (!anchor || anchor.closest('.attach-viewer') || !card) return
            const hit = attachmentForHref(card.attachments, anchor.href)
            if (!hit) return
            event.preventDefault()
            setViewerId(hit.id)
          }}
        >
          {error && <p className="banner bad">{error}</p>}
          {!card && !error && <p>Opening the card…</p>}
          {card && (
            <Detail
              card={card}
              members={members}
              lists={snapshot?.lists ?? []}
              labels={snapshot?.labels ?? []}
              customFields={snapshot?.customFields ?? []}
              onRefresh={refresh}
              onError={(text) => showToast({ text })}
              onClose={onClose}
              viewerId={viewerId}
              setViewerId={setViewerId}
            />
          )}
        </div>
      </div>
    </div>
  )
}

function Detail({
  card,
  members,
  lists,
  labels,
  customFields,
  onRefresh,
  onError,
  onClose,
  viewerId,
  setViewerId,
}: {
  card: CardDetail
  members: Member[]
  lists: { id: string; title: string; color?: string | null }[]
  labels: { id: string; name: string; color: string }[]
  customFields: CustomFieldDef[]
  onRefresh: () => Promise<void>
  onError: (text: string) => void
  onClose: () => void
  viewerId: string | null
  setViewerId: (id: string | null) => void
}) {
  const me = useStore((s) => s.session?.me)
  const canEdit = card.board.canEdit && !card.archivedAt && !card.list.archivedAt
  const names = new Set(members.map((member) => member.username))
  const [title, setTitle] = useState(card.title)
  const [description, setDescription] = useState(card.description)
  const [editing, setEditing] = useState(false)
  const [preview, setPreview] = useState(false)
  const [moving, setMoving] = useState(false)
  const [linkUrl, setLinkUrl] = useState('')
  const [linkName, setLinkName] = useState('')
  const [miro, setMiro] = useState(card.miroUrl ?? '')
  const [embed, setEmbed] = useState(false)
  const [undoStack, setUndoStack] = useState<ChecklistUndo[]>([])
  const [undoBusy, setUndoBusy] = useState(false)
  const [workActionInput, setWorkActionInput] = useState('')
  const [workBusy, setWorkBusy] = useState(false)
  const applyActiveWorkUpsert = useStore((s) => s.applyActiveWorkUpsert)
  const applyActiveWorkStop = useStore((s) => s.applyActiveWorkStop)
  const activeWorkList = useStore((s) => s.snapshot?.activeWork)
  const cardActiveSessions = useMemo(() => {
    if (!activeWorkList || activeWorkList.length === 0) return EMPTY_ACTIVE_WORK
    const nowIso = new Date().toISOString()
    return activeWorkList.filter((w) => w.cardId === card.id && w.expiresAt > nowIso)
  }, [activeWorkList, card.id])
  const myActiveWork = me ? cardActiveSessions.find((w) => w.actorMemberId === me.id) ?? null : null

  async function handleStartWork() {
    if (!canEdit || workBusy) return
    const text = workActionInput.trim() || `Working on ${card.title}`
    setWorkBusy(true)
    try {
      const res = await api<{ activeWork: import('../shared/types').ActiveWorkSession }>(`api/cards/${card.id}/active-work`, {
        method: 'POST',
        body: JSON.stringify({ actionText: text }),
      })
      if (res?.activeWork) applyActiveWorkUpsert(res.activeWork)
      setWorkActionInput('')
    } catch (err) {
      onError(messageOf(err))
    } finally {
      setWorkBusy(false)
    }
  }

  async function handleStopWork() {
    if (!canEdit || workBusy || !me) return
    setWorkBusy(true)
    try {
      await api(`api/cards/${card.id}/active-work`, { method: 'DELETE' })
      applyActiveWorkStop(card.board.id, card.id, me.id)
    } catch (err) {
      onError(messageOf(err))
    } finally {
      setWorkBusy(false)
    }
  }

  useEffect(() => {
    setTitle(card.title)
    setMiro(card.miroUrl ?? '')
  }, [card.id, card.title, card.list.id, card.miroUrl])
  useEffect(() => {
    if (!editing) setDescription(card.description)
  }, [card.id, card.description, editing])

  async function removeCheckItem(checklistId: string, itemId: string) {
    try {
      const res = await api<{ snapshot: ChecklistUndo['snapshot'] }>(`api/check-items/${itemId}`, { method: 'DELETE' })
      if (res?.snapshot) {
        const snap = res.snapshot
        setUndoStack((stack) => [...stack, { kind: 'item', checklistId, label: snap.text, snapshot: snap }])
      }
      await onRefresh()
    } catch (err) {
      onError(messageOf(err))
    }
  }

  async function removeChecklist(checklistId: string) {
    try {
      const res = await api<{ snapshot: ChecklistUndo['snapshot'] }>(`api/checklists/${checklistId}`, { method: 'DELETE' })
      if (res?.snapshot) {
        const snap = res.snapshot as unknown as { title: string }
        setUndoStack((stack) => [...stack, { kind: 'checklist', checklistId, label: snap.title, snapshot: res.snapshot }])
      }
      await onRefresh()
    } catch (err) {
      onError(messageOf(err))
    }
  }

  async function undoChecklistDelete() {
    const entry = undoStack[undoStack.length - 1]
    if (!entry || undoBusy) return
    setUndoBusy(true)
    try {
      if (entry.kind === 'item') {
        await api(`api/checklists/${entry.checklistId}/items/restore`, { method: 'POST', body: JSON.stringify({ snapshot: entry.snapshot }) })
      } else {
        await api(`api/cards/${card.id}/checklists/restore`, { method: 'POST', body: JSON.stringify({ snapshot: entry.snapshot }) })
      }
      setUndoStack((stack) => stack.slice(0, -1))
      await onRefresh()
    } catch (err) {
      onError(messageOf(err))
    } finally {
      setUndoBusy(false)
    }
  }

  async function patch(body: Record<string, unknown>) {
    try {
      await api(`api/cards/${card.id}`, { method: 'PATCH', body: JSON.stringify(body) })
      await onRefresh()
    } catch (err) {
      onError(messageOf(err))
    }
  }

  async function pasteImage(file: File): Promise<string> {
    const body = new FormData()
    body.append('file', file)
    const attachment = await api<Attachment>(`api/cards/${card.id}/attachments`, { method: 'POST', body })
    await onRefresh()
    return `![${attachment.name}](${attachment.url})`
  }

  const parsed = parseMiroUrl(card.miroUrl)

  return (
    <>
      {card.cover ? (
        <img className={card.coverSize === 'compact' ? 'cover-hero compact' : 'cover-hero'} src={asset(card.cover.url)} alt="" />
      ) : card.coverColor ? (
        <div className={card.coverSize === 'compact' ? 'cover-hero color compact' : 'cover-hero color'} style={{ background: card.coverColor }} />
      ) : null}
      {(card.archivedAt || card.list.archivedAt) && (
        <p className="banner">
          This card is archived.
          {card.board.canEdit && (
            <button type="button" className="text-btn" onClick={() => void api(`api/cards/${card.id}/restore`, { method: 'POST' }).then(onRefresh)}>
              Restore it
            </button>
          )}
        </p>
      )}
      <div className="sheet-grid">
        <div>
          <input
            className="sheet-title"
            aria-label="Card title"
            value={title}
            disabled={!canEdit}
            onChange={(event) => setTitle(event.target.value)}
            onBlur={() => {
              if (title.trim() && title.trim() !== card.title) void patch({ title: title.trim() })
            }}
          />
          {(cardActiveSessions.length > 0 || canEdit) && (
            <section className="card-active-work-panel" aria-label="Live active work">
              <div className="card-active-work-head">
                <span className="card-active-work-title">
                  <span className={cardActiveSessions.length > 0 ? 'pm-live-dot' : 'pm-live-dot idle'} aria-hidden="true" />
                  Live Activity
                </span>
                {canEdit && myActiveWork ? (
                  <button type="button" className="ghost card-work-btn" disabled={workBusy} onClick={() => void handleStopWork()}>
                    Stop working
                  </button>
                ) : canEdit ? (
                  <div className="card-work-start-row">
                    <input
                      type="text"
                      className="card-work-input"
                      placeholder="What are you working on? (optional)"
                      value={workActionInput}
                      onChange={(e) => setWorkActionInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void handleStartWork()
                        }
                      }}
                    />
                    <button type="button" className="primary card-work-btn" disabled={workBusy} onClick={() => void handleStartWork()}>
                      Working on this
                    </button>
                  </div>
                ) : null}
              </div>
              {cardActiveSessions.length > 0 && (
                <div className="card-active-work-list">
                  {cardActiveSessions.map((w) => (
                    <div key={w.id} className="card-active-work-row">
                      <span className="pm-live-dot" aria-hidden="true" />
                      <strong>{w.actorName}</strong>
                      {w.actorType === 'agent' && <span className="gantt-ai-chip">✦ AI</span>}
                      <span className="card-active-work-text">{w.actionText}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
          <section>
            <div className="split">
              <h3>Description</h3>
              {canEdit && (
                <button type="button" className="text-btn" onClick={() => setEditing((value) => !value)}>
                  {editing ? 'Done' : card.description ? 'Edit' : 'Add a description'}
                </button>
              )}
            </div>
            {editing ? (
              <div className="stack">
                <div className="row">
                  <button type="button" className={preview ? 'text-btn' : 'ghost'} onClick={() => setPreview(false)}>Write</button>
                  <button type="button" className={preview ? 'ghost' : 'text-btn'} onClick={() => setPreview(true)}>Preview</button>
                </div>
                {preview ? (
                  <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(description, names) }} />
                ) : (
                  <MentionField multiline rows={8} value={description} onChange={setDescription} members={members} placeholder="Markdown, and @name to mention someone" />
                )}
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    void patch({ description })
                    setEditing(false)
                  }}
                >
                  Save description
                </button>
              </div>
            ) : card.description ? (
              <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(card.description, names) }} />
            ) : (
              <p className="muted">No description yet.</p>
            )}
          </section>

          {(customFields.length > 0 || canEdit) && (
            <CustomFieldsSection
              boardId={card.board.id}
              cardId={card.id}
              fields={customFields}
              values={card.customValues ?? {}}
              canEdit={canEdit}
              onRefresh={onRefresh}
              onError={onError}
            />
          )}
          {canEdit && undoStack.length > 0 && (
            <ChecklistUndoBanner entry={undoStack[undoStack.length - 1]} count={undoStack.length} busy={undoBusy} onUndo={() => void undoChecklistDelete()} onDismiss={() => setUndoStack([])} />
          )}
          {card.checklists.map((list) => {
            const done = list.items.filter((item) => item.checked).length
            return (
              <section className="checklist" key={list.id}>
                <div className="split checklist-head">
                  <strong>{list.title}</strong>
                  <span className="checklist-head-actions">
                    {canEdit && undoStack.length > 0 && (
                      <button
                        type="button"
                        className="checklist-undo-btn"
                        disabled={undoBusy}
                        title={`Undo: ${undoLabel(undoStack[undoStack.length - 1])}`}
                        onClick={() => void undoChecklistDelete()}
                      >
                        ↶ Undo
                      </button>
                    )}
                    <span className="muted">
                      {done}/{list.items.length}
                    </span>
                  </span>
                </div>
                <div className="progress" aria-hidden="true">
                  <span style={{ width: list.items.length ? `${(done / list.items.length) * 100}%` : '0%' }} />
                </div>
                {list.items.map((item) => (
                  <div key={item.id} className={item.checked ? 'check-row done' : 'check-row'}>
                    <label className="check-main">
                      <input
                        type="checkbox"
                        aria-label={item.text}
                        checked={item.checked}
                        disabled={!canEdit}
                        onChange={(event) => {
                          toggleCheckItem(card.id, item.id, event.target.checked, onRefresh, onError)
                        }}
                      />
                      <span>{item.text}</span>
                    </label>
                    <div className="check-meta">
                      <select
                        aria-label={`Owner for ${item.text}`}
                        disabled={!canEdit}
                        value={item.assigneeId ?? ''}
                        onChange={(event) => {
                          void api(`api/check-items/${item.id}`, { method: 'PATCH', body: JSON.stringify({ assigneeId: event.target.value || null }) })
                            .then(onRefresh)
                            .catch((err) => onError(messageOf(err)))
                        }}
                      >
                        <option value="">No owner</option>
                        {item.assigneeId && item.assigneeInactive && !members.some((member) => member.id === item.assigneeId) && (
                          <option value={item.assigneeId}>Assigned person (no access)</option>
                        )}
                        {members.filter((member) => !member.deactivated).map((member) => (
                          <option key={member.id} value={member.id}>{member.displayName}{member.memberType === 'agent' ? ' [AGENT]' : ''}{item.assigneeId === member.id && item.assigneeInactive ? ' (no access)' : ''}</option>
                        ))}
                      </select>
                      {canEdit && (
                        <button
                          type="button"
                          className="icon-btn check-remove"
                          aria-label={`Delete checklist item ${item.text}`}
                          title="Delete this item (you can undo)"
                          onClick={() => void removeCheckItem(list.id, item.id)}
                        >
                          ×
                        </button>
                      )}
                    </div>
                  </div>
                ))}
                {canEdit && <AddItem checklistId={list.id} onRefresh={onRefresh} onError={onError} />}
                {canEdit && (
                  <button type="button" className="text-btn" onClick={() => void removeChecklist(list.id)}>
                    Remove checklist
                  </button>
                )}
              </section>
            )
          })}
          {canEdit && <AddChecklist cardId={card.id} onRefresh={onRefresh} onError={onError} />}

          <section>
            <h3>Comments</h3>
            <CommentThreads card={card} members={members} names={names} me={me?.id ?? null} canEdit={canEdit} onPasteImage={pasteImage} onRefresh={onRefresh} onError={onError} />
          </section>

          <section
            onClick={(event) => {
              const anchor = (event.target as HTMLElement | null)?.closest('a')
              if (!anchor || anchor.closest('.attach-viewer')) return
              const hit = attachmentForHref(card.attachments, anchor.getAttribute('href') || '')
              if (!hit) return
              event.preventDefault()
              setViewerId(hit.id)
            }}
          >
            <h3>Attachments</h3>
            {viewerId && card.attachments.some((file) => file.id === viewerId) && (
              <AttachmentViewer
                files={card.attachments}
                index={card.attachments.findIndex((file) => file.id === viewerId)}
                onIndex={(next) => setViewerId(card.attachments[next]?.id ?? null)}
                onClose={() => setViewerId(null)}
              />
            )}
            <div className="attach-grid">
              {card.attachments.map((file) => (
                <AttachmentTile key={file.id} file={file} canEdit={canEdit} isCover={card.coverAttachmentId === file.id} onPatch={patch} onRefresh={onRefresh} onError={onError} onOpen={() => setViewerId(file.id)} />
              ))}
            </div>
            {card.attachments.length === 0 && <p className="muted">No files yet. Paste an image into a comment, or add one here.</p>}
            {canEdit && (
              <div className="stack">
                <label className="ghost" style={{ display: 'inline-block', width: 'fit-content' }}>
                  Add images or files
                  <input
                    type="file"
                    multiple
                    hidden
                    onChange={(event) => {
                      const files = [...(event.target.files ?? [])]
                      event.target.value = ''
                      void (async () => {
                        for (const file of files) {
                          const body = new FormData()
                          body.append('file', file)
                          await api(`api/cards/${card.id}/attachments`, { method: 'POST', body })
                        }
                        await onRefresh()
                      })().catch((err) => onError(messageOf(err)))
                    }}
                  />
                </label>
                <div className="row">
                  <input aria-label="Link address" placeholder="https://…" value={linkUrl} onChange={(event) => setLinkUrl(event.target.value)} />
                  <input aria-label="Link name" placeholder="Name" value={linkName} onChange={(event) => setLinkName(event.target.value)} />
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => {
                      void api(`api/cards/${card.id}/links`, { method: 'POST', body: JSON.stringify({ url: linkUrl, name: linkName || undefined }) })
                        .then(() => {
                          setLinkUrl('')
                          setLinkName('')
                          return onRefresh()
                        })
                        .catch((err) => onError(messageOf(err)))
                    }}
                  >
                    Add link
                  </button>
                </div>
              </div>
            )}
          </section>
          <CardLinks card={card} canEdit={canEdit} onRefresh={onRefresh} onError={onError} />
        </div>
        <aside className="stack">
          <div className="side-block">
            <strong>Due</strong>
            <DatePickerField
              field="due"
              group={`card-${card.id}`}
              startAt={card.startAt}
              dueAt={card.dueAt}
              dueComplete={card.dueComplete}
              isMilestone={card.isMilestone}
              cardTitle={card.title}
              canEdit={canEdit}
              save={async (body: DatePatch) => {
                await api(`api/cards/${card.id}`, { method: 'PATCH', body: JSON.stringify(body) })
                await onRefresh()
              }}
              reload={() => reloadCardDates(card.id)}
            />
            {card.dueAt && (
              <label className="check">
                <input type="checkbox" disabled={!canEdit} checked={card.dueComplete} onChange={(event) => void patch({ dueComplete: event.target.checked })} />
                Complete
              </label>
            )}
          </div>
          <div className="side-block">
            <strong>Start</strong>
            <DatePickerField
              field="start"
              group={`card-${card.id}`}
              startAt={card.startAt}
              dueAt={card.dueAt}
              dueComplete={card.dueComplete}
              isMilestone={card.isMilestone}
              cardTitle={card.title}
              canEdit={canEdit}
              save={async (body: DatePatch) => {
                await api(`api/cards/${card.id}`, { method: 'PATCH', body: JSON.stringify(body) })
                await onRefresh()
              }}
              reload={() => reloadCardDates(card.id)}
            />
          </div>
          <CoverControls card={card} canEdit={canEdit} onPatch={patch} />
          <JiraPanel card={card} canEdit={canEdit} onRefresh={onRefresh} onError={onError} />
          {canEdit && (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                void api(`api/cards/${card.id}/template`, { method: 'POST' })
                  .then(() => onRefresh())
                  .then(() => onError('Saved as a template on this board'))
                  .catch((err) => onError(messageOf(err)))
              }}
            >
              Save as template
            </button>
          )}
          <div className="side-block">
            <strong>People</strong>
            <div className="stack">
              {card.memberIds.map((id) => {
                const person = memberById(members, id)
                if (!person) return null
                return (
                  <div key={id} className="split">
                    <span className={card.inactiveMemberIds?.includes(id) ? 'row inactive-assignee' : 'row'}><Avatar person={person} size={24} /> {person.displayName}{person.memberType === 'agent' && <AgentBadge />}{card.inactiveMemberIds?.includes(id) ? ' (no access)' : ''}</span>
                    {canEdit && (
                      <button type="button" className="text-btn" onClick={() => void api(`api/cards/${card.id}/members/${id}`, { method: 'DELETE' }).then(onRefresh).catch((err) => onError(messageOf(err)))}>
                        Remove
                      </button>
                    )}
                  </div>
                )
              })}
              {canEdit && (
                <select
                  aria-label="Assign a person"
                  value=""
                  onChange={(event) => {
                    const memberId = event.target.value
                    if (!memberId) return
                    void api(`api/cards/${card.id}/members`, { method: 'POST', body: JSON.stringify({ memberId }) }).then(onRefresh).catch((err) => onError(messageOf(err)))
                  }}
                >
                  <option value="">Assign…</option>
                  {members.filter((member) => !member.deactivated && !card.memberIds.includes(member.id)).map((member) => (
                    <option key={member.id} value={member.id}>{member.displayName}{member.memberType === 'agent' ? ' [AGENT]' : ''}</option>
                  ))}
                </select>
              )}
            </div>
          </div>
          <div className="side-block">
            <strong>Move</strong>
            <div className="move-list-buttons" role="group" aria-label="Move to list">
              {(lists.some((list) => list.id === card.list.id) ? lists : [...lists, { id: card.list.id, title: card.list.title, color: null }]).map((list) => {
                const current = list.id === card.list.id
                return (
                  <button
                    key={list.id}
                    type="button"
                    className={current ? 'move-list-btn is-current' : 'move-list-btn'}
                    aria-current={current ? 'true' : undefined}
                    aria-label={current ? `${list.title} (current list)` : `Move to ${list.title}`}
                    title={current ? 'Current list' : `Move to ${list.title}`}
                    disabled={!canEdit || current || moving}
                    onClick={() => {
                      if (current || moving) return
                      setMoving(true)
                      void api(`api/cards/${card.id}/move`, { method: 'POST', body: JSON.stringify({ listId: list.id, index: 0 }) })
                        .then(onRefresh)
                        .catch((err) => onError(messageOf(err)))
                        .finally(() => setMoving(false))
                    }}
                  >
                    {list.color && <span className="move-list-dot" style={{ background: list.color }} aria-hidden="true" />}
                    <span className="move-list-name">{list.title}</span>
                    {current && <span className="move-list-here">Current</span>}
                  </button>
                )
              })}
            </div>
          </div>
          <div className="side-block">
            <strong>Miro</strong>
            <input aria-label="Miro link" disabled={!canEdit} value={miro} placeholder="https://miro.com/app/board/…" onChange={(event) => setMiro(event.target.value)} onBlur={() => {
              if ((miro.trim() || null) !== (card.miroUrl || null)) void patch({ miroUrl: miro.trim() || null })
            }} />
            {parsed && (
              <>
                <a href={parsed.boardUrl} target="_blank" rel="noreferrer">Open the Miro board</a>
                <button type="button" className="text-btn" onClick={() => setEmbed((value) => !value)}>{embed ? 'Hide embed' : 'Show embed'}</button>
                {embed && (
                  <>
                    <iframe className="miro-frame" title="Miro board" src={parsed.embedUrl} />
                    <p className="muted">If this stays blank, open the link. Signing in to Miro is separate from {appName()}.</p>
                  </>
                )}
              </>
            )}
          </div>
          <div className="side-block">
            <strong>Labels</strong>
            <div className="row">
              {labels.map((label) => {
                const on = card.labelIds.includes(label.id)
                return (
                  <button
                    key={label.id}
                    type="button"
                    className="chip"
                    style={{ background: on ? labelHex(label.color) : undefined, color: on ? onColor(labelHex(label.color)) : undefined }}
                    disabled={!canEdit}
                    onClick={() => void api(`api/cards/${card.id}/labels`, { method: 'POST', body: JSON.stringify({ labelId: label.id, on: !on }) }).then(onRefresh)}
                  >
                    {label.name || LABEL_COLORS[label.color]?.name || label.color}
                  </button>
                )
              })}
            </div>
            {canEdit && <AddLabel boardId={card.boardId} onRefresh={onRefresh} onError={onError} />}
          </div>
          {canEdit && (
            <div className="side-block">
              <button
                type="button"
                className="danger-btn"
                onClick={() => {
                  void api(`api/cards/${card.id}/archive`, { method: 'POST' })
                    .then(onRefresh)
                    .then(onClose)
                    .catch((err) => onError(messageOf(err)))
                }}
              >
                Archive card
              </button>
            </div>
          )}
          <div className="side-block">
            <strong>On this card</strong>
            <ActivityFeed entries={card.activity.slice(0, 20)} members={members} nameOf={memberName} compact />
          </div>
        </aside>
      </div>
    </>
  )
}

interface ChecklistUndo {
  kind: 'item' | 'checklist'
  checklistId: string
  label: string
  snapshot: { text: string } & Record<string, unknown>
}

function undoLabel(entry: ChecklistUndo): string {
  return entry.kind === 'item' ? `Deleted item "${entry.label}"` : `Deleted checklist "${entry.label}"`
}

function ChecklistUndoBanner({
  entry,
  count,
  busy,
  onUndo,
  onDismiss,
}: {
  entry: ChecklistUndo
  count: number
  busy: boolean
  onUndo: () => void
  onDismiss: () => void
}) {
  return (
    <div className="checklist-undo" role="status" aria-live="polite">
      <span className="checklist-undo-text">
        {undoLabel(entry)}
        {count > 1 ? ` (${count} to undo)` : ''}
      </span>
      <button type="button" className="checklist-undo-btn" disabled={busy} onClick={onUndo}>
        ↶ Undo
      </button>
      <button type="button" className="checklist-undo-dismiss" aria-label="Dismiss undo" title="Dismiss" onClick={onDismiss}>
        ×
      </button>
    </div>
  )
}

function AddItem({ checklistId, onRefresh, onError }: { checklistId: string; onRefresh: () => Promise<void>; onError: (text: string) => void }) {
  const [text, setText] = useState('')
  return (
    <form
      className="row"
      onSubmit={(event) => {
        event.preventDefault()
        if (!text.trim()) return
        void api(`api/checklists/${checklistId}/items`, { method: 'POST', body: JSON.stringify({ text }) })
          .then(() => {
            setText('')
            return onRefresh()
          })
          .catch((err) => onError(messageOf(err)))
      }}
    >
      <input aria-label="Check item" placeholder="Add an item" value={text} onChange={(event) => setText(event.target.value)} />
      <button className="ghost" type="submit">Add</button>
    </form>
  )
}

function AddChecklist({ cardId, onRefresh, onError }: { cardId: string; onRefresh: () => Promise<void>; onError: (text: string) => void }) {
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('Checklist')
  if (!open) return <button type="button" className="ghost" onClick={() => setOpen(true)}>Add a checklist</button>
  return (
    <form
      className="row"
      onSubmit={(event) => {
        event.preventDefault()
        void api(`api/cards/${cardId}/checklists`, { method: 'POST', body: JSON.stringify({ title }) })
          .then(() => {
            setOpen(false)
            return onRefresh()
          })
          .catch((err) => onError(messageOf(err)))
      }}
    >
      <input aria-label="Checklist title" value={title} onChange={(event) => setTitle(event.target.value)} />
      <button className="primary" type="submit">Add</button>
    </form>
  )
}

function CommentBox({
  members,
  onSubmit,
  onPasteImage,
  onError,
  initialBody = '',
  submitLabel = 'Comment',
  placeholder = 'Write a comment. @name mentions someone. Paste an image to attach it.',
  autoFocus = false,
  onCancel,
}: {
  members: Member[]
  onSubmit: (body: string) => Promise<void>
  onPasteImage: (file: File) => Promise<string>
  onError: (text: string) => void
  initialBody?: string
  submitLabel?: string
  placeholder?: string
  autoFocus?: boolean
  onCancel?: () => void
}) {
  const [body, setBody] = useState(initialBody)
  return (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault()
        if (!body.trim()) return
        void onSubmit(body)
          .then(() => setBody(''))
          .catch((err) => onError(messageOf(err)))
      }}
    >
      <MentionField
        multiline
        rows={3}
        value={body}
        onChange={setBody}
        members={members}
        placeholder={placeholder}
        onPasteImage={onPasteImage}
        autoFocus={autoFocus}
        caretAtEnd={autoFocus}
        onSubmit={() => {
          if (!body.trim()) return
          void onSubmit(body).then(() => setBody('')).catch((err) => onError(messageOf(err)))
        }}
      />
      <div className="row">
        <button className="primary" type="submit" disabled={!body.trim()}>{submitLabel}</button>
        {onCancel && (
          <button className="text-btn" type="button" onClick={onCancel}>Cancel</button>
        )}
      </div>
    </form>
  )
}

interface ReplyTarget {
  /** The comment whose Reply button was clicked (the one being answered). */
  commentId: string
  /** Top-level comment that owns the thread the reply composer appears under. */
  rootId: string
  handle: string | null
  name: string
}

/**
 * Comments grouped into one-level threads: top-level comments oldest first, each followed by its replies
 * oldest first. A reply whose parent is gone (deleted) shows as a top-level comment.
 */
function CommentThreads({
  card,
  members,
  names,
  me,
  canEdit,
  onPasteImage,
  onRefresh,
  onError,
}: {
  card: CardDetail
  members: Member[]
  names: Set<string>
  me: string | null
  canEdit: boolean
  onPasteImage: (file: File) => Promise<string>
  onRefresh: () => Promise<void>
  onError: (text: string) => void
}) {
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null)
  const chronological = [...card.comments].reverse()
  const byId = new Map(card.comments.map((comment) => [comment.id, comment]))
  const rootOf = (comment: Comment): string | null => {
    let parentId = comment.parentCommentId ?? null
    const seen = new Set<string>([comment.id])
    while (parentId) {
      const parent = byId.get(parentId)
      if (!parent || seen.has(parent.id)) return parent ? null : null
      seen.add(parent.id)
      if (!parent.parentCommentId) return parent.id
      parentId = parent.parentCommentId
    }
    return null
  }
  const roots: Comment[] = []
  const replies = new Map<string, Comment[]>()
  for (const comment of chronological) {
    const root = rootOf(comment)
    if (root) {
      const list = replies.get(root) ?? []
      list.push(comment)
      replies.set(root, list)
    } else roots.push(comment)
  }
  // If the thread being replied to disappeared (its comments were removed), drop the reply composer.
  const activeReply = replyTo && byId.has(replyTo.rootId) ? replyTo : null

  function startReply(comment: Comment) {
    const author = members.find((member) => member.id === comment.memberId)
    setReplyTo({
      commentId: comment.id,
      rootId: rootOf(comment) ?? comment.id,
      handle: author?.username ?? null,
      name: comment.authorName || author?.displayName || 'Someone',
    })
  }

  const rowProps = { members, names, me, canEdit, onRefresh, onError, onReply: canEdit ? startReply : undefined }

  return (
    <>
      {roots.map((root) => {
        const thread = replies.get(root.id) ?? []
        const replying = activeReply?.rootId === root.id
        return (
          <div className="comment-thread" key={root.id}>
            <CommentRow {...rowProps} comment={root} replying={activeReply?.commentId === root.id} />
            {(thread.length > 0 || replying) && (
              <div className="comment-replies">
                {thread.map((reply) => (
                  <CommentRow {...rowProps} key={reply.id} comment={reply} reply replying={activeReply?.commentId === reply.id} />
                ))}
                {replying && activeReply && (
                  <div className="comment-reply-box">
                    <p className="comment-reply-banner">
                      Replying to <strong>{activeReply.handle ? '@' + activeReply.handle : activeReply.name}</strong>
                    </p>
                    <CommentBox
                      key={activeReply.commentId}
                      members={members}
                      onPasteImage={onPasteImage}
                      initialBody={activeReply.handle ? '@' + activeReply.handle + ' ' : ''}
                      submitLabel="Reply"
                      placeholder="Write a reply. @name mentions someone. Paste an image to attach it."
                      autoFocus
                      onCancel={() => setReplyTo(null)}
                      onSubmit={async (body) => {
                        await api(`api/cards/${card.id}/comments`, {
                          method: 'POST',
                          body: JSON.stringify({ body, parentCommentId: activeReply.commentId }),
                        })
                        setReplyTo(null)
                        await onRefresh()
                      }}
                      onError={onError}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        )
      })}
      {canEdit && (
        <CommentBox
          members={members}
          onPasteImage={onPasteImage}
          onSubmit={async (body) => {
            await api(`api/cards/${card.id}/comments`, { method: 'POST', body: JSON.stringify({ body }) })
            await onRefresh()
          }}
          onError={onError}
        />
      )}
    </>
  )
}

function CommentRow({
  comment,
  members,
  names,
  me,
  canEdit,
  onRefresh,
  onError,
  onReply,
  reply = false,
  replying = false,
}: {
  comment: Comment
  members: Member[]
  names: Set<string>
  me: string | null
  canEdit: boolean
  onRefresh: () => Promise<void>
  onError: (text: string) => void
  onReply?: (comment: Comment) => void
  reply?: boolean
  replying?: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [body, setBody] = useState(comment.body)
  const author = members.find((member) => member.id === comment.memberId)
  const mine = comment.memberId === me
  return (
    <article className={reply ? 'comment comment-reply' : 'comment'} data-comment-id={comment.id}>
      {author ? <Avatar person={author} /> : <span className="avatar" style={{ background: '#393939' }}>?</span>}
      <div>
        <div className="split">
          <strong>{comment.authorName || author?.displayName || 'Someone'}</strong>
          <span className="muted">{ago(comment.createdAt)}{comment.editedAt ? ' · edited' : ''}</span>
        </div>
        {editing ? (
          <form
            className="stack"
            onSubmit={(event) => {
              event.preventDefault()
              void api(`api/comments/${comment.id}`, { method: 'PATCH', body: JSON.stringify({ body }) })
                .then(() => {
                  setEditing(false)
                  return onRefresh()
                })
                .catch((err) => onError(messageOf(err)))
            }}
          >
            <MentionField multiline value={body} onChange={setBody} members={members} />
            <div className="row">
              <button className="primary" type="submit">Save</button>
              <button className="text-btn" type="button" onClick={() => setEditing(false)}>Cancel</button>
            </div>
          </form>
        ) : (
          <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(comment.body, names) }} />
        )}
        {!editing && (onReply || mine || canEdit) && (
          <div className="row comment-actions">
            {onReply && (
              <button type="button" className="text-btn comment-reply-btn" aria-pressed={replying} onClick={() => onReply(comment)}>
                Reply
              </button>
            )}
            {mine && <button type="button" className="text-btn" onClick={() => { setBody(comment.body); setEditing(true) }}>Edit</button>}
            {(mine || canEdit) && (
              <button type="button" className="text-btn" onClick={() => void api(`api/comments/${comment.id}`, { method: 'DELETE' }).then(onRefresh).catch((err) => onError(messageOf(err)))}>
                Remove
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  )
}

function CoverControls({ card, canEdit, onPatch }: { card: CardDetail; canEdit: boolean; onPatch: (body: Record<string, unknown>) => Promise<void> }) {
  return (
    <div className="side-block">
      <strong>Cover</strong>
      <div className="row">
        <button type="button" className="ghost" disabled={!canEdit} onClick={() => void onPatch({ coverSize: 'banner' })}>Banner</button>
        <button type="button" className="ghost" disabled={!canEdit} onClick={() => void onPatch({ coverSize: 'compact' })}>Compact</button>
        {(card.cover || card.coverColor) && (
          <button type="button" className="text-btn" disabled={!canEdit} onClick={() => void onPatch({ coverAttachmentId: null, coverColor: null })}>
            Remove cover
          </button>
        )}
      </div>
      <div className="colors" aria-label="Cover colors">
        {SURFACE_SWATCHES.map((hex) => (
          <button
            key={hex}
            type="button"
            className={card.coverColor === hex && !card.cover ? 'swatch on' : 'swatch'}
            style={{ background: hex }}
            aria-label={`Cover ${hex}`}
            disabled={!canEdit}
            onClick={() => void onPatch({ coverColor: hex, coverAttachmentId: null })}
          />
        ))}
      </div>
    </div>
  )
}

function CardLinks({ card, canEdit, onRefresh, onError }: { card: CardDetail; canEdit: boolean; onRefresh: () => Promise<void>; onError: (text: string) => void }) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchResult[]>([])
  useEffect(() => {
    if (query.trim().length < 2) {
      setHits([])
      return
    }
    const handle = window.setTimeout(() => {
      void api<{ results: SearchResult[] }>(`api/search?q=${encodeURIComponent(query.trim())}`)
        .then((data) => setHits(data.results.filter((hit) => hit.card.id !== card.id).slice(0, 6)))
        .catch(() => setHits([]))
    }, 180)
    return () => window.clearTimeout(handle)
  }, [query, card.id])
  function open(relation: CardRelation) {
    go(boardPath(relation.card.boardId, `/c/${encodeURIComponent(relation.card.id)}`))
  }
  return (
    <section className="link-panel">
      <h3>Linked cards</h3>
      {card.links.length === 0 && card.backlinks.length === 0 && <p className="muted">No card links yet.</p>}
      {card.links.map((relation) => (
        <div key={relation.id} className="row">
          <button type="button" className="text-btn" onClick={() => open(relation)}>{relation.card.boardTitle} · {relation.card.title}</button>
          {canEdit && (
            <button type="button" className="icon-btn" aria-label={`Remove link to ${relation.card.title}`} onClick={() => void api(`api/relations/${relation.id}`, { method: 'DELETE' }).then(onRefresh).catch((err) => onError(messageOf(err)))}>×</button>
          )}
        </div>
      ))}
      {card.backlinks.length > 0 && <p className="muted">Linked from</p>}
      {card.backlinks.map((relation) => (
        <button key={relation.id} type="button" className="text-btn" onClick={() => open(relation)}>{relation.card.boardTitle} · {relation.card.title}</button>
      ))}
      {canEdit && (
        <div className="stack">
          <input aria-label="Find a card to link" placeholder="Find a card" value={query} onChange={(event) => setQuery(event.target.value)} />
          {hits.map((hit) => (
            <button
              key={hit.card.id}
              type="button"
              className="text-btn"
              onClick={() => {
                void api(`api/cards/${card.id}/relations`, { method: 'POST', body: JSON.stringify({ cardId: hit.card.id }) })
                  .then(() => {
                    setQuery('')
                    setHits([])
                    return onRefresh()
                  })
                  .catch((err) => onError(messageOf(err)))
              }}
            >
              {hit.boardTitle} · {hit.card.title}
            </button>
          ))}
        </div>
      )}
    </section>
  )
}

function JiraPanel({ card, canEdit, onRefresh, onError }: { card: CardDetail; canEdit: boolean; onRefresh: () => Promise<void>; onError: (text: string) => void }) {
  const enabled = useStore((s) => s.session?.jira)
  const [key, setKey] = useState('')
  const [projectKey, setProjectKey] = useState('')
  const [issueType, setIssueType] = useState('Task')
  const [types, setTypes] = useState<Array<{ id: string; name: string }>>([])
  if (!enabled) return null
  return (
    <div className="side-block jira-panel">
      <strong>Jira</strong>
      {card.jiraLinks.map((link) => (
        <JiraRow key={link.id} link={link} canEdit={canEdit} onRefresh={onRefresh} onError={onError} />
      ))}
      {canEdit && (
        <>
          <div className="row">
            <input aria-label="Jira issue key" placeholder="CAB-12 or issue URL" value={key} onChange={(event) => setKey(event.target.value)} />
            <button
              type="button"
              className="ghost"
              onClick={() => {
                void api(`api/cards/${card.id}/jira`, { method: 'POST', body: JSON.stringify({ key }) })
                  .then(() => {
                    setKey('')
                    return onRefresh()
                  })
                  .catch((err) => onError(messageOf(err)))
              }}
            >
              Link
            </button>
          </div>
          <div className="row">
            <input aria-label="Jira project key" placeholder="Project" value={projectKey} onChange={(event) => {
              setProjectKey(event.target.value.toUpperCase())
              setTypes([])
            }} />
            <button
              type="button"
              className="text-btn"
              onClick={() => {
                void api<{ types: Array<{ id: string; name: string }> }>(`api/jira/projects/${encodeURIComponent(projectKey)}/types`)
                  .then((data) => {
                    setTypes(data.types)
                    if (data.types[0]) setIssueType(data.types[0].name)
                  })
                  .catch((err) => onError(messageOf(err)))
              }}
            >
              Types
            </button>
          </div>
          {types.length > 0 && (
            <div className="row">
              <select aria-label="Jira issue type" value={issueType} onChange={(event) => setIssueType(event.target.value)}>
                {types.map((type) => <option key={type.id} value={type.name}>{type.name}</option>)}
              </select>
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  void api(`api/cards/${card.id}/jira`, { method: 'POST', body: JSON.stringify({ projectKey, issueType }) })
                    .then(onRefresh)
                    .catch((err) => onError(messageOf(err)))
                }}
              >
                Create issue
              </button>
            </div>
          )}
          {card.jiraLinks.length > 0 && (
            <button type="button" className="text-btn" onClick={() => void api(`api/cards/${card.id}/jira/refresh`, { method: 'POST' }).then(onRefresh).catch((err) => onError(messageOf(err)))}>
              Refresh from Jira
            </button>
          )}
        </>
      )}
    </div>
  )
}

function JiraRow({ link, canEdit, onRefresh, onError }: { link: JiraLink; canEdit: boolean; onRefresh: () => Promise<void>; onError: (text: string) => void }) {
  return (
    <div className="jira-issue">
      <div className="split">
        {link.url ? <a href={link.url} target="_blank" rel="noreferrer">{link.issueKey}</a> : <strong>{link.issueKey}</strong>}
        {canEdit && <button type="button" className="icon-btn" aria-label={`Unlink ${link.issueKey}`} onClick={() => void api(`api/jira-links/${link.id}`, { method: 'DELETE' }).then(onRefresh).catch((err) => onError(messageOf(err)))}>×</button>}
      </div>
      <div>{link.summary}</div>
      <div className="muted">{[link.status, link.assignee, link.priority, link.dueAt].filter(Boolean).join(' · ')}</div>
    </div>
  )
}

function AttachmentTile({
  file,
  canEdit,
  isCover,
  onPatch,
  onRefresh,
  onError,
  onOpen,
}: {
  file: Attachment
  canEdit: boolean
  isCover: boolean
  onPatch: (body: Record<string, unknown>) => Promise<void>
  onRefresh: () => Promise<void>
  onError: (text: string) => void
  onOpen: () => void
}) {
  return (
    <div className="attach-tile">
      {file.isImage && file.thumbUrl ? (
        <button type="button" className="attach-thumb" onClick={onOpen} aria-label={'View ' + file.name}>
          <img src={asset(file.thumbUrl)} alt="" />
        </button>
      ) : null}
      <p>
        <a
          href={file.kind === 'link' ? file.url : asset(file.url)}
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
            event.preventDefault()
            onOpen()
          }}
        >
          {file.name}
        </a>
        {file.external && <span className="muted"> · link only</span>}
        {file.size ? <span className="muted"> · {Math.max(1, Math.round(file.size / 1024))} KB</span> : null}
      </p>
      {canEdit && (
        <div className="row" style={{ padding: '0 8px 8px' }}>
          {file.isImage && !file.external && (
            <button type="button" className="text-btn" onClick={() => void onPatch(isCover ? { coverAttachmentId: null } : { coverAttachmentId: file.id })}>
              {isCover ? 'Remove cover' : 'Use as cover'}
            </button>
          )}
          <button
            type="button"
            className="text-btn"
            onClick={() => {
              void api(`api/attachments/${file.id}`, { method: 'DELETE' })
                .then(onRefresh)
                .catch((err) => onError(messageOf(err)))
            }}
          >
            Remove
          </button>
        </div>
      )}
    </div>
  )
}

function AddLabel({ boardId, onRefresh, onError }: { boardId: string; onRefresh: () => Promise<void>; onError: (text: string) => void }) {
  const [color, setColor] = useState('green')
  const [name, setName] = useState('')
  return (
    <form
      className="row"
      onSubmit={(event) => {
        event.preventDefault()
        void api(`api/boards/${boardId}/labels`, { method: 'POST', body: JSON.stringify({ color, name }) })
          .then(onRefresh)
          .then(() => setName(''))
          .catch((err) => onError(messageOf(err)))
      }}
    >
      <select aria-label="Label color" value={color} onChange={(event) => setColor(event.target.value)}>
        {LABEL_COLOR_KEYS.map((key) => (
          <option key={key} value={key}>{LABEL_COLORS[key].name}</option>
        ))}
      </select>
      <input aria-label="Label name" placeholder="Optional name" value={name} onChange={(event) => setName(event.target.value)} />
      <button className="ghost" type="submit">Add</button>
    </form>
  )
}


function CustomFieldsSection({
  boardId,
  cardId,
  fields,
  values,
  canEdit,
  onRefresh,
  onError,
}: {
  boardId: string
  cardId: string
  fields: CustomFieldDef[]
  values: Record<string, CustomFieldValue>
  canEdit: boolean
  onRefresh: () => Promise<void>
  onError: (text: string) => void
}) {
  const [adding, setAdding] = useState(false)
  const [newName, setNewName] = useState('')
  const [newType, setNewType] = useState<CustomFieldType>('text')
  const [newOptions, setNewOptions] = useState('')

  async function saveValue(fieldId: string, value: CustomFieldValue) {
    try {
      await api('api/cards/' + encodeURIComponent(cardId) + '/custom-fields/' + encodeURIComponent(fieldId), {
        method: 'PUT',
        body: JSON.stringify({ value }),
      })
      await onRefresh()
    } catch (err) {
      onError(messageOf(err))
    }
  }

  async function createField(event: React.FormEvent) {
    event.preventDefault()
    if (!newName.trim()) return
    try {
      const options = newOptions
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      await api('api/boards/' + encodeURIComponent(boardId) + '/custom-fields', {
        method: 'POST',
        body: JSON.stringify({ name: newName.trim(), fieldType: newType, options }),
      })
      setNewName('')
      setNewOptions('')
      setAdding(false)
      await onRefresh()
    } catch (err) {
      onError(messageOf(err))
    }
  }

  return (
    <section className="stack" style={{ marginTop: 12 }}>
      <div className="split">
        <h3>Custom fields</h3>
        {canEdit && (
          <button type="button" className="text-btn" onClick={() => setAdding((v) => !v)}>
            {adding ? 'Cancel' : '+ Add field'}
          </button>
        )}
      </div>
      {adding && (
        <form className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }} onSubmit={(e) => void createField(e)}>
          <input
            placeholder="Field name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            style={{ flex: 1, minWidth: 140 }}
          />
          <select value={newType} onChange={(e) => setNewType(e.target.value as CustomFieldType)}>
            <option value="text">Text</option>
            <option value="number">Number</option>
            <option value="date">Date</option>
            <option value="checkbox">Checkbox</option>
            <option value="select">Select</option>
            <option value="multi_select">Multi-select</option>
            <option value="people">People</option>
            <option value="url">URL</option>
          </select>
          {(newType === 'select' || newType === 'multi_select') && (
            <input
              placeholder="Options (comma-separated)"
              value={newOptions}
              onChange={(e) => setNewOptions(e.target.value)}
              style={{ flex: 1, minWidth: 160 }}
            />
          )}
          <button type="submit" className="primary">Add</button>
        </form>
      )}
      {fields.length === 0 ? (
        <p className="muted" style={{ margin: 0 }}>No custom fields on this board yet.</p>
      ) : (
        <div className="stack" style={{ gap: 8 }}>
          {fields.map((field) => (
            <CustomFieldRow
              key={field.id}
              field={field}
              value={values[field.id] ?? null}
              canEdit={canEdit}
              onSave={(val) => void saveValue(field.id, val)}
            />
          ))}
        </div>
      )}
    </section>
  )
}

function CustomFieldRow({
  field,
  value,
  canEdit,
  onSave,
}: {
  field: CustomFieldDef
  value: CustomFieldValue
  canEdit: boolean
  onSave: (val: CustomFieldValue) => void
}) {
  const initialText = Array.isArray(value) ? value.join(', ') : value === null || value === undefined ? '' : String(value)
  const [draft, setDraft] = useState(initialText)
  useEffect(() => {
    setDraft(initialText)
  }, [initialText])

  if (field.fieldType === 'checkbox') {
    return (
      <label className="split" style={{ alignItems: 'center' }}>
        <span className="field-label">{field.name}</span>
        <input
          type="checkbox"
          checked={value === true}
          disabled={!canEdit}
          onChange={(e) => onSave(e.target.checked)}
        />
      </label>
    )
  }

  if (field.fieldType === 'select' && field.options.length > 0) {
    return (
      <label className="split" style={{ alignItems: 'center', gap: 12 }}>
        <span className="field-label">{field.name}</span>
        <select
          value={typeof value === 'string' ? value : ''}
          disabled={!canEdit}
          onChange={(e) => onSave(e.target.value || null)}
        >
          <option value="">—</option>
          {field.options.map((opt) => (
            <option key={opt} value={opt}>{opt}</option>
          ))}
        </select>
      </label>
    )
  }

  return (
    <label className="split" style={{ alignItems: 'center', gap: 12 }}>
      <span className="field-label">{field.name}</span>
      <input
        type={field.fieldType === 'number' ? 'number' : field.fieldType === 'date' ? 'date' : field.fieldType === 'url' ? 'url' : 'text'}
        value={field.fieldType === 'date' && draft.length >= 10 ? draft.slice(0, 10) : draft}
        disabled={!canEdit}
        placeholder={field.fieldType === 'multi_select' || field.fieldType === 'people' ? 'Comma-separated' : '—'}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft === initialText) return
          if (!draft.trim()) {
            onSave(null)
            return
          }
          if (field.fieldType === 'number') {
            const n = Number(draft)
            if (Number.isFinite(n)) onSave(n)
          } else if (field.fieldType === 'multi_select' || field.fieldType === 'people') {
            onSave(draft.split(',').map((s) => s.trim()).filter(Boolean))
          } else {
            onSave(draft.trim())
          }
        }}
        style={{ maxWidth: 260 }}
      />
    </label>
  )
}
