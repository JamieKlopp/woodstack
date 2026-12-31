import { useCallback, useEffect, useState } from 'react'
import type { AgentPolicyMode, ApprovalPolicyGates, Member, Role, WorkspaceApprovalPolicy } from '../shared/types'
import { GATE_LABELS } from './approvalsDrawer'
import { AgentConnectGuide } from './agentConnectGuide'
import { JoyfulCreatorStage, JoyfulEmptyScene, JoyfulWaitingLounge, triggerMascotCelebration } from './joyfulLine'
import { api } from './api'
import { ago } from './format'
import { useStore } from './store'
import { AgentBadge, Avatar, Field, messageOf } from './ui'

const EMPTY_BOARD_IDS: string[] = []

interface AgentTokenInfo {
  id: string
  memberId: string
  name: string
  prefix: string
  scopes: ('read' | 'write')[]
  lastUsedAt: string | null
  expiresAt: string | null
  revokedAt: string | null
  createdAt: string
  allowedBoardIds?: string[] | null
  workspaceScope?: 'workspace' | 'boards'
}

interface AgentMemberView {
  member: Member
  owner: { id: string; displayName: string; username: string } | null
  tokens: AgentTokenInfo[]
  assignedCards: number
}

interface HumanOption {
  id: string
  displayName: string
  username: string
}

export function AgentsAdminPanel({
  users,
  onChanged,
}: {
  users: HumanOption[]
  onChanged?: () => void
}) {
  const showToast = useStore((s) => s.showToast)
  const loadSession = useStore((s) => s.loadSession)
  const [agents, setAgents] = useState<AgentMemberView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [revealedToken, setRevealedToken] = useState<{
    agentName: string
    token: string
    provider?: string | null
    addedBoards?: Array<{ id: string; title: string }>
  } | null>(null)

  // Create form state
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [provider, setProvider] = useState('')
  const [model, setModel] = useState('')
  const [role, setRole] = useState<Role>('member')
  const [ownerMemberId, setOwnerMemberId] = useState('')
  const [mintInitial, setMintInitial] = useState(true)
  const [joinBoardIds, setJoinBoardIds] = useState<string[]>([])
  const [scopeTokenToBoards, setScopeTokenToBoards] = useState(false)
  const [busy, setBusy] = useState(false)
  const [policyMode, setPolicyMode] = useState<AgentPolicyMode>('inherit')
  const [wsGates, setWsGates] = useState<ApprovalPolicyGates>({
    schedule_shift: true,
    move_done_blocked: true,
    delete_card: true,
    bulk_update: true,
  })
  const [savingPolicy, setSavingPolicy] = useState(false)
  const [boards, setBoards] = useState<{ id: string; title: string }[]>([])
  const [mintBoards, setMintBoards] = useState<Record<string, string[]>>({})
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const [res, polRes] = await Promise.all([
        api<{ agents: AgentMemberView[] }>('api/admin/agents'),
        api<{ policy: WorkspaceApprovalPolicy }>('api/admin/approval-policy').catch(() => null),
      ])
      const boardRes = await api<{ boards?: { id: string; title: string }[] } | { id: string; title: string }[]>('api/boards').catch(() => null)
      const boardList = Array.isArray(boardRes) ? boardRes : (boardRes?.boards ?? [])
      const mappedBoards = boardList.map((b) => ({ id: b.id, title: b.title }))
      setBoards(mappedBoards)
      if (mappedBoards.length === 1) {
        setJoinBoardIds((prev) => (prev.length === 0 ? [mappedBoards[0].id] : prev))
      }
      setAgents(res.agents)
      if (polRes?.policy?.gates) setWsGates(polRes.policy.gates)
      setError('')
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function handleCreate() {
    if (!name.trim()) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await api<{
        agent: AgentMemberView
        token?: string
        addedBoards?: Array<{ id: string; title: string }>
      }>('api/admin/agents', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          role,
          agentMeta: {
            ...(provider.trim() ? { provider: provider.trim() } : {}),
            ...(model.trim() ? { model: model.trim() } : {}),
            ...(ownerMemberId ? { ownerMemberId } : {}),
            approvalPolicy: { mode: policyMode },
          },
          mintToken: mintInitial,
          tokenScopes: role === 'viewer' || role === 'observer' ? ['read'] : ['read', 'write'],
          boardIds: joinBoardIds,
          scopeTokenToBoards,
        }),
      })
      const addedBoards = res.addedBoards ?? []
      if (res.token) {
        setRevealedToken({
          agentName: res.agent.member.displayName,
          token: res.token,
          provider: res.agent.member.agentMeta?.provider ?? provider.trim(),
          addedBoards,
        })
      }
      setName('')
      setProvider('')
      setModel('')
      setRole('member')
      setOwnerMemberId('')
      setPolicyMode('inherit')
      setScopeTokenToBoards(false)
      setCreating(false)
      const boardText = addedBoards.length
        ? ` — already part of ${addedBoards.map((b) => `“${b.title}”`).join(', ')}!`
        : '!'
      const funMessage = `🎉 ${res.agent.member.displayName} joined the team${boardText}`
      setNotice(funMessage)
      showToast({ text: funMessage })
      triggerMascotCelebration('joined', `${res.agent.member.displayName} joined.`)
      await Promise.all([load(), loadSession()])
      onChanged?.()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleMintToken(agent: AgentMemberView, scopes: ('read' | 'write')[], allowedBoardIds: string[] = []) {
    setBusy(true)
    setError('')
    try {
      const res = await api<{ token: string; info: AgentTokenInfo }>(`api/admin/agents/${agent.member.id}/tokens`, {
        method: 'POST',
        body: JSON.stringify({
          name: `${agent.member.displayName} (${scopes.includes('write') ? 'read+write' : 'read-only'})`,
          scopes,
          ...(allowedBoardIds.length ? { allowedBoardIds, workspaceScope: 'boards' } : {}),
        }),
      })
      setRevealedToken({
        agentName: agent.member.displayName,
        token: res.token,
        provider: agent.member.agentMeta?.provider ?? null,
      })
      setNotice(`Created a new Access Key for ${agent.member.displayName}.`)
      await load()
      onChanged?.()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleRevokeToken(agentId: string, tokenId: string) {
    setBusy(true)
    setError('')
    try {
      await api(`api/admin/agents/${agentId}/tokens/${tokenId}`, { method: 'DELETE' })
      setNotice('Revoked agent token.')
      await load()
      onChanged?.()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleToggleActive(agent: AgentMemberView) {
    setBusy(true)
    setError('')
    try {
      const nextActive = agent.member.status !== 'active'
      await api(`api/admin/agents/${agent.member.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ active: nextActive }),
      })
      setNotice(nextActive ? `Reactivated ${agent.member.displayName}.` : `Deactivated ${agent.member.displayName}.`)
      await load()
      onChanged?.()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleDeleteAgent(agent: AgentMemberView) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await api(`api/admin/users/${agent.member.id}`, {
        method: 'DELETE',
        body: JSON.stringify({ confirmUsername: agent.member.username }),
      })
      setConfirmDeleteId(null)
      if (revealedToken?.agentName === agent.member.displayName) setRevealedToken(null)
      const msg = `Deleted AI agent ${agent.member.displayName} (@${agent.member.username}).`
      setNotice(msg)
      showToast({ text: msg })
      await Promise.all([load(), loadSession()])
      onChanged?.()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleSaveWorkspaceGates() {
    setSavingPolicy(true)
    setError('')
    setNotice('')
    try {
      const res = await api<{ policy: WorkspaceApprovalPolicy }>('api/admin/approval-policy', {
        method: 'PUT',
        body: JSON.stringify({ gates: wsGates }),
      })
      setWsGates(res.policy.gates)
      setNotice('Saved workspace agent approval gates.')
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setSavingPolicy(false)
    }
  }

  async function handleAgentPolicyChange(item: AgentMemberView, nextMode: AgentPolicyMode) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await api(`api/admin/agents/${item.member.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          agentMeta: {
            ...(item.member.agentMeta ?? {}),
            approvalPolicy: { mode: nextMode },
          },
        }),
      })
      setNotice(`Updated approval policy for ${item.member.displayName}.`)
      await load()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="adm-agents adm-agents-featured">
      <div className="adm-agents-head">
        <div>
          <h2>AI Agents</h2>
          <p className="muted">
            Add AI assistants as first-class teammates on your boards — with their own profile, approval gates, and plain-English setup keys.
          </p>
        </div>
        <button
          type="button"
          className={creating ? 'btn primary ws-para-btn is-active' : 'btn primary ws-para-btn'}
          aria-expanded={creating}
          onClick={() => setCreating((v) => !v)}
        >
          <span className="ws-unslant">{creating ? 'Cancel' : '+ Add AI Agent'}</span>
        </button>
      </div>

      {error && <p className="banner bad">{error}</p>}
      {notice && <p className="banner">{notice}</p>}

      {revealedToken && (
        <AgentConnectGuide
          agentName={revealedToken.agentName}
          token={revealedToken.token}
          provider={revealedToken.provider}
          addedBoards={revealedToken.addedBoards}
          onDismiss={() => setRevealedToken(null)}
        />
      )}

      {creating && (
        <div className="adm-agent-form">
          <JoyfulCreatorStage
            name={name}
            role={role}
            policyMode={policyMode}
            boardCount={joinBoardIds.length}
            busy={busy}
          />
          <p className="muted" style={{ margin: '0 0 10px', fontSize: 13 }}>
            Create a team profile &amp; access key for an AI assistant (like ChatGPT, Grok Bot, Claude, or Antigravity). Right after you click Create, you&apos;ll get step-by-step instructions to connect it.
          </p>
          <div className="adm-agent-form-grid">
            <Field label="Teammate name">
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Graphic Designer, Release Planner" />
            </Field>
            <Field label="Role">
              <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
                <option value="member">Member (read + edit boards)</option>
                <option value="viewer">Viewer (read-only)</option>
              </select>
            </Field>
            <Field label="Which AI app? (optional)">
              <input value={provider} onChange={(e) => setProvider(e.target.value)} placeholder="e.g. OpenAI / ChatGPT, Grok, Claude, Antigravity" />
            </Field>
            <Field label="Model (optional)">
              <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="e.g. gpt-5, grok-4, claude-sonnet-4" />
            </Field>
            <Field label="Approval policy">
              <select value={policyMode} onChange={(e) => setPolicyMode(e.target.value as AgentPolicyMode)}>
                <option value="inherit">Inherit workspace / board policy</option>
                <option value="all_writes">Require approval for all writes</option>
                <option value="trusted">Trusted (no approval gates)</option>
              </select>
            </Field>
            <Field label="Human owner (optional)">
              <select value={ownerMemberId} onChange={(e) => setOwnerMemberId(e.target.value)}>
                <option value="">No specific owner</option>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.displayName} (@{u.username})
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {boards.length > 0 && (
            <div className="adm-agent-boards-pick">
              <span className="field-label">Add to these boards right away</span>
              <div className="row" style={{ gap: 10, marginTop: 4 }}>
                {boards.map((b) => {
                  const checked = joinBoardIds.includes(b.id)
                  return (
                    <label key={b.id} className="adm-agent-check" style={{ margin: 0 }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setJoinBoardIds((prev) =>
                            e.target.checked ? [...prev, b.id] : prev.filter((id) => id !== b.id),
                          )
                        }
                      />
                      <span>{b.title}</span>
                    </label>
                  )
                })}
              </div>
              {joinBoardIds.length > 0 && mintInitial && (
                <label className="adm-agent-check" style={{ marginTop: 6 }}>
                  <input
                    type="checkbox"
                    checked={scopeTokenToBoards}
                    onChange={(e) => setScopeTokenToBoards(e.target.checked)}
                  />
                  <span>Limit this agent&apos;s Access Key strictly to the selected board{joinBoardIds.length === 1 ? '' : 's'}</span>
                </label>
              )}
            </div>
          )}
          <label className="adm-agent-check">
            <input type="checkbox" checked={mintInitial} onChange={(e) => setMintInitial(e.target.checked)} />
            Create an Access Key right away so I can connect my AI app
          </label>
          <div className="adm-agent-form-actions">
            <button type="button" className="btn primary" disabled={busy || !name.trim()} onClick={() => void handleCreate()}>
              {busy ? 'Creating…' : 'Create AI Teammate'}
            </button>
          </div>
        </div>
      )}

      <div className="approvals-policy-box adm-ws-gates">
        <div className="approvals-policy-head">
          <strong>Workspace Agent Approval Gates</strong>
          <span className="muted">High-impact actions by AI agents pause for human approval</span>
        </div>
        <div className="gate-grid">
          {GATE_LABELS.map((g) => (
            <label key={g.key} className="gate-check">
              <input
                type="checkbox"
                checked={wsGates[g.key]}
                onChange={(e) => setWsGates((prev) => ({ ...prev, [g.key]: e.target.checked }))}
              />
              <span>
                <strong>{g.title}</strong>
                <small className="muted">{g.hint}</small>
              </span>
            </label>
          ))}
        </div>
        <div className="approvals-policy-actions">
          <button type="button" className="btn primary" disabled={savingPolicy} onClick={() => void handleSaveWorkspaceGates()}>
            {savingPolicy ? 'Saving…' : 'Save Workspace Gates'}
          </button>
        </div>
      </div>

      {loading ? (
        <p className="muted">Loading AI agents…</p>
      ) : agents.length === 0 ? (
        <div className="empty jl-empty-box">
          <JoyfulEmptyScene variant="agents" />
          <p className="muted" style={{ margin: 0 }}>No AI agent members yet. Create one to add your first AI teammate onto your boards.</p>
        </div>
      ) : (
        <>
          {!creating && (
            <JoyfulWaitingLounge
              agentNames={agents.filter((a) => a.member.status === 'active').map((a) => a.member.displayName)}
            />
          )}
          <div className="adm-agents-list">
          {agents.map((item) => {
            const activeTokens = item.tokens.filter((t) => !t.revokedAt)
            const isActive = item.member.status === 'active'
            return (
              <div key={item.member.id} className={isActive ? 'adm-agent-card' : 'adm-agent-card is-inactive'}>
                <div className="adm-agent-card-top">
                  <div className="adm-agent-who">
                    <Avatar person={item.member} size={32} />
                    <div>
                      <div className="adm-agent-name-row">
                        <strong>{item.member.displayName}</strong>
                        <AgentBadge />
                        <span className={'adm-badge role-' + item.member.role}>{item.member.role}</span>
                        {!isActive && <span className="adm-badge status-suspended">Deactivated</span>}
                      </div>
                      <div className="muted adm-agent-sub">
                        @{item.member.username}
                        {item.member.agentMeta?.provider ? ` · ${item.member.agentMeta.provider}` : ''}
                        {item.member.agentMeta?.model ? ` (${item.member.agentMeta.model})` : ''}
                        {item.owner ? ` · Owner: ${item.owner.displayName}` : ''}
                        {item.assignedCards > 0 ? ` · ${item.assignedCards} card${item.assignedCards === 1 ? '' : 's'}` : ''}
                      </div>
                    </div>
                  </div>
                  <div className="adm-agent-actions">
                    <select
                      aria-label={`Approval policy for ${item.member.displayName}`}
                      value={item.member.agentMeta?.approvalPolicy?.mode ?? 'inherit'}
                      disabled={busy}
                      onChange={(e) => void handleAgentPolicyChange(item, e.target.value as AgentPolicyMode)}
                    >
                      <option value="inherit">Inherit gates</option>
                      <option value="all_writes">Gate all writes</option>
                      <option value="trusted">Trusted (no gates)</option>
                      {item.member.agentMeta?.approvalPolicy?.mode === 'custom' && (
                        <option value="custom">Custom gates</option>
                      )}
                    </select>
                    {isActive && boards.length > 0 && (
                      <select
                        multiple
                        aria-label={`Limit new token for ${item.member.displayName} to boards`}
                        title="Optional: limit the next minted token to selected boards (leave empty for all boards)"
                        value={mintBoards[item.member.id] ?? EMPTY_BOARD_IDS}
                        disabled={busy}
                        onChange={(e) => {
                          const picked = Array.from(e.target.selectedOptions).map((o) => o.value)
                          setMintBoards((prev) => ({ ...prev, [item.member.id]: picked }))
                        }}
                      >
                        {boards.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.title}
                          </option>
                        ))}
                      </select>
                    )}
                    {isActive && (
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() =>
                          void handleMintToken(
                            item,
                            item.member.role === 'viewer' || item.member.role === 'observer' ? ['read'] : ['read', 'write'],
                            mintBoards[item.member.id] ?? EMPTY_BOARD_IDS,
                          )
                        }
                      >
                        Mint token
                      </button>
                    )}
                    <button type="button" className="text-btn" disabled={busy} onClick={() => void handleToggleActive(item)}>
                      {isActive ? 'Deactivate' : 'Reactivate'}
                    </button>
                    <button
                      type="button"
                      className="danger-btn"
                      disabled={busy}
                      onClick={() => setConfirmDeleteId((cur) => (cur === item.member.id ? null : item.member.id))}
                    >
                      Delete
                    </button>
                  </div>
                </div>
                {confirmDeleteId === item.member.id && (
                  <div className="adm-agent-delete-confirm" role="alert">
                    <span>
                      Permanently delete <strong>{item.member.displayName}</strong> (<code>@{item.member.username}</code>) and revoke all access keys? Comments and history stay signed with their name.
                    </span>
                    <div className="row">
                      <button type="button" className="ghost" disabled={busy} onClick={() => setConfirmDeleteId(null)}>
                        Cancel
                      </button>
                      <button type="button" className="danger-solid" disabled={busy} onClick={() => void handleDeleteAgent(item)}>
                        {busy ? 'Deleting…' : 'Delete permanently'}
                      </button>
                    </div>
                  </div>
                )}
                {activeTokens.length > 0 && (
                  <ul className="adm-agent-tokens">
                    {activeTokens.map((t) => (
                      <li key={t.id}>
                        <span>
                          <code>{t.prefix}…</code> · {t.name} ({t.scopes.join(', ')})
                          {t.allowedBoardIds ? ` · boards: ${t.allowedBoardIds.map((id) => boards.find((b) => b.id === id)?.title ?? id).join(', ')}` : ' · all boards'} ·{' '}
                          <span className="muted">{t.lastUsedAt ? `used ${ago(t.lastUsedAt)}` : 'never used'}</span>
                        </span>
                        <button type="button" className="text-btn" disabled={busy} onClick={() => void handleRevokeToken(item.member.id, t.id)}>
                          Revoke
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )
          })}
          </div>
        </>
      )}
    </section>
  )
}
