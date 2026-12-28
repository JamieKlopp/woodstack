import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  apiUrl,
  applyNativeAuth,
  eventsUrl,
  getServerUrl,
  getSessionToken,
  getWorkspaceSessionToken,
  loadServerSettings,
  resetServerStateForTests,
  SERVER_URL_KEY,
  SESSION_TOKEN_KEY,
  setNativeAppForTests,
  setSessionToken,
  WORKSPACE_TOKENS_KEY,
} from '../src/client/serverUrl'
import {
  ACTIVE_WORKSPACE_KEY,
  addWorkspace,
  deriveWorkspaceName,
  getActiveWorkspace,
  getRememberedWorkspaceUser,
  getWorkspaces,
  loadWorkspaces,
  rememberWorkspaceUser,
  removeWorkspace,
  resetWorkspacesForTests,
  switchWorkspace,
  workspaceInitials,
  WORKSPACES_KEY,
} from '../src/client/workspaces'
import { useStore } from '../src/client/store'

function makeStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear() {
      map.clear()
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null
    },
    key(index: number) {
      return [...map.keys()][index] ?? null
    },
    removeItem(key: string) {
      map.delete(key)
    },
    setItem(key: string, value: string) {
      map.set(key, String(value))
    },
  }
}

const originalFetch = globalThis.fetch

beforeEach(() => {
  vi.stubGlobal('localStorage', makeStorage())
  setNativeAppForTests(true)
  resetServerStateForTests()
  resetWorkspacesForTests()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  setNativeAppForTests(null)
  resetServerStateForTests()
  resetWorkspacesForTests()
  vi.unstubAllGlobals()
})

describe('multi-workspace registry & legacy migration', () => {
  it('migrates a legacy single serverUrl and sessionToken into the multi-workspace registry', async () => {
    localStorage.setItem(SERVER_URL_KEY, 'https://hq.woodstack.ai/')
    localStorage.setItem(SESSION_TOKEN_KEY, 'tok_legacy_hq_12345')

    await loadServerSettings()
    const list = await loadWorkspaces()

    expect(getServerUrl()).toBe('https://hq.woodstack.ai')
    expect(getSessionToken()).toBe('tok_legacy_hq_12345')
    expect(getWorkspaceSessionToken('https://hq.woodstack.ai')).toBe('tok_legacy_hq_12345')
    expect(list).toHaveLength(1)
    expect(list[0].id).toBe('https://hq.woodstack.ai')
    expect(list[0].name).toBe('HQ')
    expect(localStorage.getItem(ACTIVE_WORKSPACE_KEY)).toBe('https://hq.woodstack.ai')
    expect(JSON.parse(localStorage.getItem(WORKSPACES_KEY) || '[]')).toHaveLength(1)
    expect(JSON.parse(localStorage.getItem(WORKSPACE_TOKENS_KEY) || '{}')).toEqual({
      'https://hq.woodstack.ai': 'tok_legacy_hq_12345',
    })
  })

  it('derives crisp names and initials for Woodstack Cloud and self-hosted URLs', () => {
    expect(deriveWorkspaceName('https://hq.woodstack.ai')).toBe('HQ')
    expect(deriveWorkspaceName('https://atlas-robotics-lab.woodstack.ai')).toBe('Atlas Robotics Lab')
    expect(deriveWorkspaceName('https://nova-cloud-systems.woodstack.ai')).toBe('Nova Cloud Systems')
    expect(deriveWorkspaceName('https://boards.acme.example')).toBe('boards.acme.example')
    expect(workspaceInitials('HQ')).toBe('HQ')
    expect(workspaceInitials('Nova Cloud Systems')).toBe('NC')
    expect(workspaceInitials('Atlas')).toBe('AT')
  })

  it('normalizes, deduplicates, switches, and removes workspaces cleanly', async () => {
    await loadServerSettings()
    await loadWorkspaces()

    const r1 = await addWorkspace('https://hq.woodstack.ai/', { skipProbe: true, name: 'Woodstack HQ' })
    expect(r1.ok).toBe(true)
    const r2 = await addWorkspace('hq.woodstack.ai', { skipProbe: true, name: 'Woodstack HQ Updated' })
    expect(r2.ok).toBe(true)
    expect(getWorkspaces()).toHaveLength(1)
    expect(getActiveWorkspace()?.id).toBe('https://hq.woodstack.ai')
    expect(getActiveWorkspace()?.name).toBe('Woodstack HQ Updated')

    const r3 = await addWorkspace('https://nova-cloud-systems.woodstack.ai/', {
      skipProbe: true,
      name: 'Nova Cloud',
    })
    expect(r3.ok).toBe(true)
    expect(getWorkspaces()).toHaveLength(2)
    expect(getServerUrl()).toBe('https://nova-cloud-systems.woodstack.ai')

    // Switch back to HQ
    await switchWorkspace('https://hq.woodstack.ai')
    expect(getServerUrl()).toBe('https://hq.woodstack.ai')
    expect(apiUrl('api/boards')).toBe('https://hq.woodstack.ai/api/boards')

    // Removing the active workspace switches cleanly to the remaining saved workspace
    const rem1 = await removeWorkspace('https://hq.woodstack.ai')
    expect(rem1.nextActive?.id).toBe('https://nova-cloud-systems.woodstack.ai')
    expect(getServerUrl()).toBe('https://nova-cloud-systems.woodstack.ai')
    expect(getWorkspaces()).toHaveLength(1)

    // Removing the last workspace clears the active server URL
    const rem2 = await removeWorkspace('https://nova-cloud-systems.woodstack.ai')
    expect(rem2.nextActive).toBeNull()
    expect(getServerUrl()).toBe('')
    expect(getWorkspaces()).toHaveLength(0)
  })
})

describe('strict per-workspace session & token isolation', () => {
  it('never leaks Workspace A token or remembered username to Workspace B, and purges on remove', async () => {
    await loadServerSettings()
    await loadWorkspaces()

    // Sign into Workspace A
    await addWorkspace('https://hq.woodstack.ai', { skipProbe: true, name: 'HQ' })
    await setSessionToken('tok_workspace_A_secret')
    rememberWorkspaceUser('alice@hq.example')

    const headersA = new Headers()
    applyNativeAuth(headersA)
    expect(headersA.get('authorization')).toBe('Bearer tok_workspace_A_secret')
    expect(eventsUrl()).toBe('https://hq.woodstack.ai/api/events?access_token=tok_workspace_A_secret')
    expect(getRememberedWorkspaceUser()).toBe('alice@hq.example')

    // Add and switch to Workspace B (unauthenticated yet)
    await addWorkspace('https://summit-field-ops.woodstack.ai', { skipProbe: true, name: 'Summit Field Ops' })
    expect(getServerUrl()).toBe('https://summit-field-ops.woodstack.ai')
    expect(getSessionToken()).toBe('')
    expect(getRememberedWorkspaceUser()).toBe('')

    const headersBEmpty = new Headers()
    applyNativeAuth(headersBEmpty)
    expect(headersBEmpty.get('authorization')).toBeNull()
    expect(eventsUrl()).toBe('https://summit-field-ops.woodstack.ai/api/events')

    // Sign into Workspace B with its own token
    await setSessionToken('tok_workspace_B_secret')
    rememberWorkspaceUser('bob@summit.example')
    const headersB = new Headers()
    applyNativeAuth(headersB)
    expect(headersB.get('authorization')).toBe('Bearer tok_workspace_B_secret')
    expect(getRememberedWorkspaceUser()).toBe('bob@summit.example')

    // Switch back to Workspace A: A's token and username are restored, never B's
    await switchWorkspace('https://hq.woodstack.ai')
    expect(getSessionToken()).toBe('tok_workspace_A_secret')
    expect(getRememberedWorkspaceUser()).toBe('alice@hq.example')
    const headersARestored = new Headers()
    applyNativeAuth(headersARestored)
    expect(headersARestored.get('authorization')).toBe('Bearer tok_workspace_A_secret')

    // Removing Workspace A permanently purges A's token and username, and switches cleanly to B
    await removeWorkspace('https://hq.woodstack.ai')
    expect(getWorkspaceSessionToken('https://hq.woodstack.ai')).toBe('')
    expect(getRememberedWorkspaceUser('https://hq.woodstack.ai')).toBe('')
    expect(getServerUrl()).toBe('https://summit-field-ops.woodstack.ai')
    expect(getSessionToken()).toBe('tok_workspace_B_secret')

    const persistedTokens = JSON.parse(localStorage.getItem(WORKSPACE_TOKENS_KEY) || '{}')
    expect(persistedTokens['https://hq.woodstack.ai']).toBeUndefined()
    expect(persistedTokens['https://summit-field-ops.woodstack.ai']).toBe('tok_workspace_B_secret')
  })

  it('clears cached store state via resetForWorkspaceSwitch()', () => {
    useStore.setState({
      status: 'ready',
      error: 'stale',
      boards: [{ id: 'b1', title: 'Secret Tenant A Board' } as never],
      notifications: [{ id: 'n1' } as never],
      toast: { text: 'Stale toast' },
    })

    useStore.getState().resetForWorkspaceSwitch()

    const after = useStore.getState()
    expect(after.status).toBe('loading')
    expect(after.error).toBe('')
    expect(after.session).toBeNull()
    expect(after.boards).toEqual([])
    expect(after.customThemes).toEqual([])
    expect(after.snapshot).toBeNull()
    expect(after.card).toBeNull()
    expect(after.notifications).toEqual([])
    expect(after.toast).toBeNull()
  })
})

describe('/healthz validation and branding discovery when adding a workspace', () => {
  it('validates /healthz and populates instanceLabel & instanceLogoUrl from /api/branding', async () => {
    await loadServerSettings()
    await loadWorkspaces()

    const calls: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url === 'https://atlas-robotics-lab.woodstack.ai/healthz') {
        return new Response(JSON.stringify({ ok: true, app: 'woodstack', version: '1.0.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === 'https://atlas-robotics-lab.woodstack.ai/api/branding') {
        return new Response(
          JSON.stringify({ instanceLabel: 'Atlas Robotics Lab', instanceLogoUrl: '/api/branding/logo' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('Not found', { status: 404 })
    }) as typeof fetch

    const res = await addWorkspace('atlas-robotics-lab.woodstack.ai/')
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.workspace.id).toBe('https://atlas-robotics-lab.woodstack.ai')
      expect(res.workspace.name).toBe('Atlas Robotics Lab')
      expect(res.workspace.logoUrl).toBe('https://atlas-robotics-lab.woodstack.ai/api/branding/logo')
    }
    expect(calls).toEqual([
      'https://atlas-robotics-lab.woodstack.ai/healthz',
      'https://atlas-robotics-lab.woodstack.ai/api/branding',
    ])
  })

  it('rejects servers whose /healthz fails or does not return ok:true', async () => {
    await loadServerSettings()
    await loadWorkspaces()

    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ ok: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const badJson = await addWorkspace('https://not-woodstack.example')
    expect(badJson.ok).toBe(false)
    expect(getWorkspaces()).toHaveLength(0)

    globalThis.fetch = vi.fn(async () => new Response('Bad Gateway', { status: 502 })) as typeof fetch
    const badStatus = await addWorkspace('https://down.example')
    expect(badStatus.ok).toBe(false)
    expect(getWorkspaces()).toHaveLength(0)
  })
})
