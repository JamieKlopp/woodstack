import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  AgentProposal,
  ApprovalGateKey,
  ApprovalPolicyGates,
  BoardApprovalPolicy,
  ProposalActionType,
  ProposalStatus,
} from '../shared/types'
import { api } from './api'
import { ago } from './format'
import { diffValuesChanged, formatDiffTitle, formatDiffValue, formatFieldLabel, isDateValue, startBeforeDue } from './controlTowerFormat'
import { JoyfulApprovedScene, JoyfulEmptyScene, JoyfulGateHaltScene, triggerMascotCelebration } from './joyfulLine'
import { Dialog, messageOf } from './ui'

export const GATE_LABELS: Array<{ key: ApprovalGateKey; title: string; hint: string }> = [
  { key: 'schedule_shift', title: 'Schedule & Date Shifts', hint: 'Changing start/due dates, milestones, or task dependencies' },
  { key: 'move_done_blocked', title: 'Move to Done / Blocked', hint: 'Moving cards into Done/Complete/Blocked lists or marking complete' },
  { key: 'delete_card', title: 'Delete or Archive Cards', hint: 'Deleting or archiving any card on the board' },
  { key: 'bulk_update', title: 'Bulk Updates', hint: 'Batch updates or multi-card schedule applies' },
]

const ACTION_LABEL: Record<ProposalActionType, string> = {
  schedule_shift: 'Schedule Shift',
  move_done_blocked: 'Done / Blocked',
  delete_card: 'Delete / Archive',
  bulk_update: 'Bulk Update',
  agent_write: 'Agent Write',
}

export function DiffPreview({
  before,
  after,
  compact = false,
}: {
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  compact?: boolean
}) {
  const keys = useMemo(() => {
    const set = new Set<string>()
    if (before) for (const k of Object.keys(before)) if (!k.startsWith('_')) set.add(k)
    if (after) for (const k of Object.keys(after)) if (!k.startsWith('_')) set.add(k)
    return startBeforeDue([...set], (key) => key)
  }, [before, after])

  if (keys.length === 0) return null

  const changedKeys = keys.filter((key) => diffValuesChanged(before?.[key], after?.[key]))
  const hideUnchanged = compact && changedKeys.length > 0 && changedKeys.length < keys.length
  const shown = hideUnchanged ? changedKeys : keys

  const row = (key: string) => {
    const b = before?.[key]
    const a = after?.[key]
    const changed = diffValuesChanged(b, a)
    const bv = isDateValue(b, key) ? (b as string) : null
    const av = isDateValue(a, key) ? (a as string) : null
    return (
      <div key={key} className={`proposal-diff-row${changed ? ' is-changed' : ''}`}>
        <span className="proposal-diff-key" title={key}>
          {formatFieldLabel(key)}
        </span>
        <span className="proposal-diff-before" title={formatDiffTitle(b, key)}>
          {bv ? <time dateTime={bv}>{formatDiffValue(b, key)}</time> : formatDiffValue(b, key)}
        </span>
        <span className="proposal-diff-after" title={formatDiffTitle(a, key)}>
          {av ? <time dateTime={av}>{formatDiffValue(a, key)}</time> : formatDiffValue(a, key)}
        </span>
      </div>
    )
  }

  return (
    <div className={"proposal-diff" + (compact ? " proposal-diff-compact" : "")} role="region" aria-label="Before and after diff">
      <div className="proposal-diff-head">
        <span>Field</span>
        <span>Before</span>
        <span>After</span>
      </div>
      {shown.map(row)}
      {hideUnchanged && (
        <details className="proposal-diff-unchanged">
          <summary>{keys.length - changedKeys.length} unchanged {keys.length - changedKeys.length === 1 ? 'field' : 'fields'}</summary>
          {keys.filter((key) => !changedKeys.includes(key)).map(row)}
        </details>
      )}
    </div>
  )
}

export function ApprovalsModal({
  boardId,
  canEdit,
  canAdmin,
  onClose,
  onBoardChanged,
}: {
  boardId: string
  canEdit: boolean
  canAdmin: boolean
  onClose: () => void
  onBoardChanged?: () => void
}) {
  const [tab, setTab] = useState<'pending' | 'approved' | 'rejected' | 'all'>('pending')
  const [proposals, setProposals] = useState<AgentProposal[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [showPolicy, setShowPolicy] = useState(false)
  const [policy, setPolicy] = useState<BoardApprovalPolicy | null>(null)
  const [policyMode, setPolicyMode] = useState<'inherit' | 'custom'>('inherit')
  const [policyGates, setPolicyGates] = useState<ApprovalPolicyGates>({
    schedule_shift: true,
    move_done_blocked: true,
    delete_card: true,
    bulk_update: true,
  })
  const [savingPolicy, setSavingPolicy] = useState(false)
  const [policySaved, setPolicySaved] = useState('')
  const [justApproved, setJustApproved] = useState(false)

  const load = useCallback(async () => {
    setError('')
    try {
      const [pRes, polRes] = await Promise.all([
        api<{ proposals: AgentProposal[] }>(`api/boards/${encodeURIComponent(boardId)}/proposals?status=all&limit=100`),
        api<{ policy: BoardApprovalPolicy }>(`api/boards/${encodeURIComponent(boardId)}/approval-policy`),
      ])
      setProposals(pRes.proposals ?? [])
      setPolicy(polRes.policy)
      setPolicyMode(polRes.policy.mode)
      setPolicyGates(polRes.policy.gates)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setLoading(false)
    }
  }, [boardId])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const onEvent = () => void load()
    window.addEventListener('waypoint-proposals', onEvent)
    return () => window.removeEventListener('waypoint-proposals', onEvent)
  }, [load])

  const counts = useMemo(() => {
    let pending = 0
    let approved = 0
    let rejected = 0
    for (const p of proposals) {
      if (p.status === 'pending') pending++
      else if (p.status === 'approved' || p.status === 'undone') approved++
      else if (p.status === 'rejected') rejected++
    }
    return { pending, approved, rejected, all: proposals.length }
  }, [proposals])

  const visible = useMemo(() => {
    if (tab === 'all') return proposals
    if (tab === 'approved') return proposals.filter((p) => p.status === 'approved' || p.status === 'undone')
    return proposals.filter((p) => p.status === tab)
  }, [proposals, tab])

  async function decide(proposalId: string, action: 'approve' | 'reject' | 'undo') {
    setBusyId(proposalId)
    setError('')
    try {
      await api(`api/proposals/${encodeURIComponent(proposalId)}/${action}`, {
        method: 'POST',
        body: JSON.stringify({ note: notes[proposalId] ?? '' }),
      })
      await load()
      if (action === 'approve') {
        setJustApproved(true)
        triggerMascotCelebration('approved')
        window.setTimeout(() => setJustApproved(false), 4500)
      }
      if (action === 'approve' || action === 'undo') onBoardChanged?.()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusyId(null)
    }
  }

  async function saveBoardPolicy() {
    setSavingPolicy(true)
    setError('')
    setPolicySaved('')
    try {
      const res = await api<{ policy: BoardApprovalPolicy }>(`api/boards/${encodeURIComponent(boardId)}/approval-policy`, {
        method: 'PUT',
        body: JSON.stringify({ mode: policyMode, gates: policyGates }),
      })
      setPolicy(res.policy)
      setPolicyMode(res.policy.mode)
      setPolicyGates(res.policy.gates)
      setPolicySaved('Saved board approval gates.')
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setSavingPolicy(false)
    }
  }

  return (
    <Dialog title="Agent Approvals & Exception Queue" onClose={onClose} wide>
      <div className="approvals-modal">
        <div className="approvals-toolbar">
          <div className="approvals-tabs" role="tablist" aria-label="Proposal status filter">
            {(
              [
                ['pending', `Pending (${counts.pending})`],
                ['approved', `Approved (${counts.approved})`],
                ['rejected', `Rejected (${counts.rejected})`],
                ['all', `All (${counts.all})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                className={tab === key ? 'primary' : 'ghost'}
                onClick={() => setTab(key)}
              >
                {label}
              </button>
            ))}
          </div>
          {canAdmin && (
            <button type="button" className="ghost" onClick={() => setShowPolicy((v) => !v)}>
              {showPolicy ? 'Hide Gate Settings' : 'Gate Settings'}
            </button>
          )}
        </div>

        {showPolicy && canAdmin && policy && (
          <div className="approvals-policy-box">
            <div className="approvals-policy-head">
              <strong>Board Approval Gates</strong>
              <label className="approvals-policy-mode">
                <span>Policy:</span>
                <select
                  value={policyMode}
                  onChange={(e) => setPolicyMode(e.target.value === 'custom' ? 'custom' : 'inherit')}
                >
                  <option value="inherit">Inherit workspace policy</option>
                  <option value="custom">Custom gates for this board</option>
                </select>
              </label>
            </div>
            <div className="gate-grid">
              {GATE_LABELS.map((g) => {
                const checked = policyMode === 'inherit' ? policy.effectiveGates[g.key] : policyGates[g.key]
                return (
                  <label key={g.key} className="gate-check">
                    <input
                      type="checkbox"
                      disabled={policyMode === 'inherit'}
                      checked={checked}
                      onChange={(e) => setPolicyGates((prev) => ({ ...prev, [g.key]: e.target.checked }))}
                    />
                    <span>
                      <strong>{g.title}</strong>
                      <small className="muted">{g.hint}</small>
                    </span>
                  </label>
                )
              })}
            </div>
            <div className="approvals-policy-actions">
              <button type="button" className="primary" disabled={savingPolicy} onClick={() => void saveBoardPolicy()}>
                {savingPolicy ? 'Saving…' : 'Save Board Gates'}
              </button>
              {policySaved && <span className="muted">{policySaved}</span>}
            </div>
          </div>
        )}

        {error && <p className="err">{error}</p>}
        {justApproved && <JoyfulApprovedScene />}
        {!loading && !justApproved && tab === 'pending' && counts.pending > 0 && (
          <JoyfulGateHaltScene pendingCount={counts.pending} />
        )}
        {loading && <p className="muted">Loading agent proposals…</p>}
        {!loading && visible.length === 0 && !justApproved && (
          <div className="approvals-empty jl-empty-box">
            <JoyfulEmptyScene variant="approvals-clear" />
            <p className="muted" style={{ margin: 0 }}>
              {tab === 'pending'
                ? 'No pending AI agent proposals on this board.'
                : 'No proposals in this view yet.'}
            </p>
          </div>
        )}

        <div className="approvals-list">
          {visible.map((p) => (
            <article key={p.id} className={`proposal-card status-${p.status}`}>
              <header className="proposal-card-head">
                <div className="proposal-who">
                  <strong>{p.agentName}</strong>
                  <span className="agent-pill">AGENT</span>
                  <span className="proposal-cat">{ACTION_LABEL[p.actionType] ?? p.actionType}</span>
                  <span className={`proposal-status st-${p.status as ProposalStatus}`}>{p.status}</span>
                </div>
                <time className="muted proposal-time" dateTime={p.createdAt} title={new Date(p.createdAt).toLocaleString()}>
                  {ago(p.createdAt)}
                </time>
              </header>

              <p className="proposal-summary">{p.summary}</p>
              <DiffPreview before={p.before} after={p.after} />

              {p.status === 'pending' && canEdit && (
                <div className="proposal-actions">
                  <input
                    className="proposal-note-input"
                    aria-label="Optional decision note"
                    placeholder="Optional note…"
                    value={notes[p.id] ?? ''}
                    onChange={(e) => setNotes((prev) => ({ ...prev, [p.id]: e.target.value }))}
                  />
                  <button
                    type="button"
                    className="primary"
                    disabled={busyId === p.id}
                    onClick={() => void decide(p.id, 'approve')}
                  >
                    {busyId === p.id ? 'Applying…' : 'Approve'}
                  </button>
                  <button
                    type="button"
                    className="ghost danger-text"
                    disabled={busyId === p.id}
                    onClick={() => void decide(p.id, 'reject')}
                  >
                    Reject
                  </button>
                </div>
              )}

              {p.status !== 'pending' && (
                <footer className="proposal-decision">
                  <span className="muted">
                    {p.status === 'approved' && `Approved by ${p.decidedByName ?? 'Human'}`}
                    {p.status === 'rejected' && `Rejected by ${p.decidedByName ?? 'Human'}`}
                    {p.status === 'undone' && `Approved by ${p.decidedByName ?? 'Human'} · Undone by ${p.undoneByName ?? 'Human'}`}
                    {p.decidedAt ? ` · ${ago(p.decidedAt)}` : ''}
                    {p.decisionNote ? ` — “${p.decisionNote}”` : ''}
                  </span>
                  {p.status === 'approved' && canEdit && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={busyId === p.id}
                      onClick={() => void decide(p.id, 'undo')}
                    >
                      {busyId === p.id ? 'Undoing…' : 'Undo'}
                    </button>
                  )}
                </footer>
              )}
            </article>
          ))}
        </div>
      </div>
    </Dialog>
  )
}
