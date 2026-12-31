import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { AgentProposal, Member } from '../shared/types'
import { api } from './api'
import { DiffPreview } from './approvalsDrawer'
import { JoyfulGateHaltScene, triggerMascotCelebration } from './joyfulLine'
import { ago } from './format'
import { useStore } from './store'
import { Dialog } from './ui'
import { formatReviewDetail, homeProposalReview, sanitizeReviewText } from './homeProposalReview'
import { formatFieldLabel, startBeforeDue } from './controlTowerFormat'
import { canApproveProposalInline, canDecideProposal, plainProposalSummary, proposalMetadata, proposalSentence } from './homeProposalText'

function available(el: HTMLElement | null | undefined): el is HTMLElement {
  return !!el && el.isConnected && !el.matches(':disabled') && el.getClientRects().length > 0
}

function dialogFocusable(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(
    'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex], [contenteditable="true"]',
  )).filter((el) => {
    if (!available(el) || el.tabIndex < 0) return false
    const style = getComputedStyle(el)
    return style.visibility !== 'hidden' && style.visibility !== 'collapse'
  })
}

function HomeProposalDialog({
  proposalId,
  opener,
  resolved,
  onClose,
  children,
}: {
  proposalId: string
  opener: RefObject<HTMLElement | null>
  resolved: RefObject<boolean>
  onClose: () => void
  children: ReactNode
}) {
  const content = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose

  useLayoutEffect(() => {
    const dialog = content.current?.closest<HTMLElement>('[role="dialog"]')
    if (!dialog) return
    const source = opener.current
    dialog.setAttribute('tabindex', '-1')

    const initial = content.current?.querySelector<HTMLElement>('.home-detail-close') ?? dialogFocusable(dialog)[0] ?? dialog
    initial.focus()

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close.current()
        return
      }
      if (event.key !== 'Tab') return
      const items = dialogFocusable(dialog)
      event.stopPropagation()
      if (items.length === 0) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      const current = document.activeElement
      if (!dialog.contains(current)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      } else if (event.shiftKey && (current === first || current === dialog)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (current === last || current === dialog)) {
        event.preventDefault()
        first.focus()
      }
    }
    const onFocus = (event: FocusEvent) => {
      if (event.target instanceof Node && !dialog.contains(event.target)) {
        ;(dialogFocusable(dialog)[0] ?? dialog).focus()
      }
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('focusin', onFocus)

    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('focusin', onFocus)
      const sourceRow = source?.closest<HTMLElement>('.home-approval')
      if (!resolved.current && available(source) && !sourceRow?.classList.contains('is-removing')) {
        source.focus()
        return
      }
      const rows = Array.from(document.querySelectorAll<HTMLElement>('.simple-home .home-approval'))
      const index = rows.findIndex((row) => row.dataset.proposalId === proposalId)
      const ordered = index >= 0 ? [...rows.slice(index + 1), ...rows.slice(0, index)] : rows
      for (const row of ordered) {
        if (row.dataset.proposalId === proposalId || row.classList.contains('is-removing')) continue
        const next = row.querySelector<HTMLElement>('.home-approval-text')
        if (available(next)) {
          next.focus()
          return
        }
      }
      const boards = document.getElementById('home-boards-title')
      if (available(boards)) boards.focus()
    }
  }, [proposalId, opener, resolved])

  return (
    <Dialog title="Review proposed change" onClose={onClose} wide>
      <div className="home-proposal-detail" ref={content}>{children}</div>
    </Dialog>
  )
}

function endpoint(p: AgentProposal, action: 'approve' | 'reject' | 'undo') {
  return 'api/proposals/' + encodeURIComponent(p.id) + '/' + action
}

function reviewSummary(summary: string): string {
  return sanitizeReviewText(summary)
    .split(/(https?:\/\/[^\s"<>“”]+)/g)
    .map((part) => /^https?:\/\//.test(part) ? part : part.replace(/\S+|\s+/g, (chunk) => {
      const leading = chunk.match(/^\s*/)?.[0] ?? ''
      const trailing = chunk.match(/\s*$/)?.[0] ?? ''
      const word = chunk.trim()
      if (!word) return chunk
      return leading + plainProposalSummary(word) + trailing
    }))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
}

function readableDiff(data: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!data) return null
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [
    key, value !== null && typeof value === 'object' ? formatReviewDetail(value) : value,
  ]))
}

function HomeReviewDetails({ proposal, members }: { proposal: AgentProposal; members: Member[] }) {
  const review = homeProposalReview(proposal, members)
  const additional = startBeforeDue(Object.entries(review.additional), ([key]) => key)
  return (
    <div className="home-review-content">
      <DiffPreview before={readableDiff(review.before)} after={readableDiff(review.after)} />
      {additional.length > 0 && (
        <dl className="home-review-details" aria-label="Additional proposed details">
          {additional.map(([key, value]) => (
            <div className="home-review-detail" key={key}>
              <dt>{formatFieldLabel(key)}</dt>
              <dd>{formatReviewDetail(value)}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}

export function HomeApprovals({ onChanged }: { onChanged: () => void }) {
  const session = useStore((s) => s.session)
  const boards = useStore((s) => s.boards)
  const showToast = useStore((s) => s.showToast)
  const me = session?.me
  const [proposals, setProposals] = useState<AgentProposal[]>([])
  const [pendingCount, setPendingCount] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<Record<string, boolean>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [removing, setRemoving] = useState<Record<string, boolean>>({})
  const [detail, setDetail] = useState<AgentProposal | null>(null)
  const detailState = useRef<AgentProposal | null>(null)
  detailState.current = detail
  const sequence = useRef(0)
  const inFlight = useRef(new Set<string>())
  const finished = useRef(new Set<string>())
  const timers = useRef(new Set<number>())
  const mounted = useRef(true)
  const heading = useRef<HTMLButtonElement>(null)
  const finalFocus = useRef(false)
  const wasShown = useRef(false)
  const detailOpener = useRef<HTMLElement | null>(null)
  const detailResolved = useRef(false)
  const openDetail = (p: AgentProposal, element: HTMLElement) => {
    detailOpener.current = element
    detailResolved.current = false
    setDetail(p)
  }

  const denied = !me || me.memberType === 'agent' || me.role === 'viewer' || me.role === 'observer'

  const load = useCallback(async () => {
    if (denied) return
    const request = ++sequence.current
    try {
      const data = await api<{ proposals: AgentProposal[]; pendingCount: number }>('api/proposals?status=pending&limit=50')
      if (!mounted.current || request !== sequence.current) return
      const list = (data.proposals ?? []).filter((p) => p.status === 'pending' && !finished.current.has(p.id))
      list.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      setProposals(list)
      setPendingCount(Math.max(0, (data.pendingCount ?? list.length) - ((data.proposals ?? []).length - list.length)))
    } catch {
      if (!mounted.current || request !== sequence.current) return
      setProposals([])
      setPendingCount(0)
    }
  }, [denied])

  useEffect(() => {
    mounted.current = true
    void load()
    const refresh = () => void load()
    window.addEventListener('waypoint-proposals', refresh)
    window.addEventListener('focus', refresh)
    const currentTimers = timers.current
    return () => {
      mounted.current = false
      sequence.current++
      window.removeEventListener('waypoint-proposals', refresh)
      window.removeEventListener('focus', refresh)
      for (const timer of currentTimers) window.clearTimeout(timer)
      currentTimers.clear()
    }
  }, [load])

  const remove = (id: string) => {
    setProposals((current) => current.filter((p) => p.id !== id))
    setPendingCount((current) => Math.max(0, current - 1))
    setRemoving((current) => {
      const next = { ...current }
      delete next[id]
      return next
    })
    finished.current.delete(id)
    void load()
  }

  const decide = async (p: AgentProposal, action: 'approve' | 'reject') => {
    if (inFlight.current.has(p.id) || finished.current.has(p.id)) return
    const initialFocus = document.activeElement
    const startedFocused = !!initialFocus?.closest('.home-approval')
    const startedInDialog = Boolean(initialFocus?.closest('[role="dialog"]')?.querySelector('.home-proposal-detail'))
    inFlight.current.add(p.id)
    setBusy((current) => ({ ...current, [p.id]: true }))
    setErrors((current) => ({ ...current, [p.id]: '' }))
    try {
      await api(endpoint(p, action), { method: 'POST', body: JSON.stringify({}) })
    } catch {
      inFlight.current.delete(p.id)
      if (mounted.current) {
        setBusy((current) => ({ ...current, [p.id]: false }))
        setErrors((current) => ({ ...current, [p.id]: "Couldn't save that decision. Try again." }))
      }
      return
    }

    finished.current.add(p.id)
    sequence.current++
    if (detailState.current?.id === p.id) detailResolved.current = true
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const active = document.activeElement
    const wasFocused = !!active?.closest('.home-approval') ||
      (startedFocused && (!active || active === document.body || !active.isConnected))
    finalFocus.current = wasFocused || startedInDialog ||
      Boolean(active?.closest('[role="dialog"]')?.querySelector('.home-proposal-detail'))
    if (mounted.current) {
      setDetail((current) => (current?.id === p.id ? null : current))
      if (reduced) {
        remove(p.id)
      } else {
        setRemoving((current) => ({ ...current, [p.id]: true }))
        const timer = window.setTimeout(() => {
          timers.current.delete(timer)
          if (!mounted.current) return
          remove(p.id)
          const remaining = Array.from(document.querySelectorAll<HTMLElement>('.simple-home .home-approval'))
            .some((row) => row.dataset.proposalId !== p.id && !row.classList.contains('is-removing'))
          if (wasFocused && (document.activeElement === document.body || !document.activeElement?.isConnected)) {
            if (remaining) heading.current?.focus()
            else document.getElementById('home-boards-title')?.focus()
          }
        }, 160)
        timers.current.add(timer)
      }
    } else {
      finished.current.delete(p.id)
    }
    inFlight.current.delete(p.id)

    if (action === 'approve') {
      triggerMascotCelebration('approved')
      showToast({
        text: "Approved. " + p.agentName + "'s change is applied.",
        undo: async () => {
          await api(endpoint(p, 'undo'), { method: 'POST', body: JSON.stringify({}) })
          onChanged()
          void load()
          showToast({ text: 'Change undone.' })
        },
      })
      onChanged()
    } else {
      showToast({ text: "Rejected. " + p.agentName + "'s change was not applied." })
    }
  }

  const closeDetail = useCallback(() => setDetail(null), [])
  const decidable = proposals.filter((p) => canDecideProposal(p, me, boards))
  const hiddenCount = proposals.length - decidable.length
  const count = Math.max(decidable.length, pendingCount - hiddenCount)
  const visible = expanded ? decidable : decidable.slice(0, 3)
  const shown = !denied && visible.length > 0

  useEffect(() => {
    const track = (event: Event) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest('.simple-home .home-approvals')) {
        if (event.type === 'focusin') finalFocus.current = true
        return
      }
      if (target.closest('[role="dialog"]')?.querySelector('.home-proposal-detail')) return
      finalFocus.current = false
    }
    document.addEventListener('focusin', track)
    document.addEventListener('pointerdown', track, true)
    return () => {
      document.removeEventListener('focusin', track)
      document.removeEventListener('pointerdown', track, true)
    }
  }, [])

  useLayoutEffect(() => {
    if (wasShown.current && !shown) {
      setOpen(false)
      setExpanded(false)
      const active = document.activeElement
      const lost = !active || active === document.body || !active.isConnected
      if (finalFocus.current && lost) {
        const boards = document.getElementById('home-boards-title')
        if (available(boards)) boards.focus()
      }
      finalFocus.current = false
    }
    wasShown.current = shown
  }, [shown])

  const actions = (p: AgentProposal, fullDetail: boolean) => {
    const disabled = !!busy[p.id]
    if (!canApproveProposalInline(p) && !fullDetail) {
      return (
        <button type="button" className="home-btn home-secondary" disabled={disabled} onClick={(event) => openDetail(p, event.currentTarget)}>
          Review
        </button>
      )
    }
    return (
      <>
        <button type="button" className="home-btn home-approve" disabled={disabled} onClick={() => void decide(p, 'approve')}>
          Approve
        </button>
        <button type="button" className="home-btn home-reject" disabled={disabled} onClick={() => void decide(p, 'reject')}>
          Reject
        </button>
      </>
    )
  }

  return (
    <>
      {!denied && visible.length > 0 && (
        <section className="home-approvals" aria-labelledby="home-approvals-title">
          <h2 className="home-approvals-heading">
            <button
              type="button"
              ref={heading}
              className="home-approvals-toggle"
              aria-expanded={open}
              aria-controls="home-approvals-panel"
              aria-label={'Needs your approval, ' + String(count) + (count === 1 ? ' item' : ' items')}
              onClick={() => setOpen((v) => !v)}
            >
              <svg className="home-approvals-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                <circle cx="12" cy="12" r="10" />
                <path d="M12 8v4M12 16h.01" />
              </svg>
              <span id="home-approvals-title" className="home-approvals-label">Needs your approval</span>
              <span className="home-approval-count">{count}</span>
              <span className="home-approvals-preview">{proposalSentence(decidable.find((p) => !removing[p.id]) ?? decidable[0], session?.members ?? [])}</span>
              <span className="home-approvals-action">
                <span className="home-approvals-action-text">{open ? 'Hide' : 'Show'}</span>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </span>
            </button>
          </h2>
          <div id="home-approvals-panel" className="home-approvals-body" hidden={!open}>
              <JoyfulGateHaltScene pendingCount={count} height={74} />
              <ul id="home-approval-list" className="home-approval-list">
                {visible.map((p) => {
                  const person = session?.members.find((m) => m.id === p.agentMemberId)
                  const initials = person?.initials || p.agentName.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase()
                  return (
                    <li key={p.id} data-proposal-id={p.id} className={'home-approval' + (removing[p.id] ? ' is-removing' : '')}>
                      <span className="home-agent" aria-hidden="true">
                        {initials}
                        <span className="home-agent-ai">AI</span>
                      </span>
                      <button type="button" className="home-approval-text" onClick={(event) => openDetail(p, event.currentTarget)}>
                        <span className="home-approval-sentence">{proposalSentence(p, session?.members ?? [])}</span>
                        <span className="home-approval-meta">{proposalMetadata(p, ago(p.createdAt))}</span>
                        {errors[p.id] && <span className="home-approval-error" role="alert">{errors[p.id]}</span>}
                      </button>
                      <div className="home-approval-actions">{actions(p, false)}</div>
                    </li>
                  )
                })}
              </ul>
            {count > 3 && decidable.length > 3 && (
              <div className="home-approvals-more">
                <button type="button" className="home-link" aria-expanded={expanded} aria-controls="home-approval-list" onClick={() => setExpanded((v) => !v)}>
                  {expanded ? 'Show less' : 'See all ' + String(count)}
                </button>
              </div>
            )}
          </div>
        </section>
      )}
      {detail && (
        <HomeProposalDialog proposalId={detail.id} opener={detailOpener} resolved={detailResolved} onClose={closeDetail}>
            <p><strong>{proposalSentence(detail, session?.members ?? [])}</strong></p>
            <p className="home-approval-meta">{reviewSummary(detail.summary || '')}</p>
            <p className="home-approval-meta">{proposalMetadata(detail, ago(detail.createdAt))}</p>
            <HomeReviewDetails proposal={detail} members={session?.members ?? []} />
            {errors[detail.id] && <p className="home-approval-error" role="alert">{errors[detail.id]}</p>}
            <div className="home-detail-actions">
              {actions(detail, true)}
              <button type="button" className="home-btn home-secondary home-detail-close" onClick={closeDetail}>Close</button>
            </div>
        </HomeProposalDialog>
      )}
    </>
  )
}
