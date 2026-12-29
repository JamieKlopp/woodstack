import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { AgentProposal } from '../shared/types'
import { api } from './api'
import { DiffPreview } from './approvalsDrawer'
import { ago } from './format'
import { useStore } from './store'
import { Dialog } from './ui'
import { canDecideProposal, isDestructiveProposal, plainProposalSummary, proposalMetadata, proposalSentence } from './homeProposalText'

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

export function HomeApprovals({ onChanged }: { onChanged: () => void }) {
  const session = useStore((s) => s.session)
  const boards = useStore((s) => s.boards)
  const showToast = useStore((s) => s.showToast)
  const me = session?.me
  const [proposals, setProposals] = useState<AgentProposal[]>([])
  const [pendingCount, setPendingCount] = useState(0)
  const [expanded, setExpanded] = useState(false)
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
  const heading = useRef<HTMLHeadingElement>(null)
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
    const wasFocused = !!document.activeElement?.closest('.home-approval')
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
          if (wasFocused && (document.activeElement === document.body || !document.activeElement?.isConnected)) {
            heading.current?.focus()
          }
        }, 160)
        timers.current.add(timer)
      }
    } else {
      finished.current.delete(p.id)
    }
    inFlight.current.delete(p.id)

    if (action === 'approve') {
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

  const actions = (p: AgentProposal, fullDetail: boolean) => {
    const disabled = !!busy[p.id]
    if (isDestructiveProposal(p) && !fullDetail) {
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
          <div className="home-approvals-head">
            <div className="home-approvals-title">
              <h2 id="home-approvals-title" ref={heading} tabIndex={-1}>Needs your approval</h2>
              <span className="home-approval-count">{count}</span>
            </div>
            {count > 3 && decidable.length > 3 && (
              <button type="button" className="home-link" aria-expanded={expanded} aria-controls="home-approval-list" onClick={() => setExpanded((v) => !v)}>
                {expanded ? 'Show less' : 'See all ' + String(count)}
              </button>
            )}
          </div>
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
                    <span className="home-approval-sentence">{proposalSentence(p)}</span>
                    <span className="home-approval-meta">{proposalMetadata(p, ago(p.createdAt))}</span>
                    {errors[p.id] && <span className="home-approval-error" role="alert">{errors[p.id]}</span>}
                  </button>
                  <div className="home-approval-actions">{actions(p, false)}</div>
                </li>
              )
            })}
          </ul>
        </section>
      )}
      {detail && (
        <HomeProposalDialog proposalId={detail.id} opener={detailOpener} resolved={detailResolved} onClose={closeDetail}>
            <p><strong>{proposalSentence(detail)}</strong></p>
            <p className="home-approval-meta">{plainProposalSummary(detail.summary)}</p>
            <p className="home-approval-meta">{proposalMetadata(detail, ago(detail.createdAt))}</p>
            <DiffPreview before={detail.before} after={detail.after} />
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
