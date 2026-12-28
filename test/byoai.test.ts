import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, asUser, json, makeApp, type TestApp } from './helpers'
import { getAiPmJob, resetAiPmState } from '../src/server/services/aiPm'
import { decryptSecret } from '../src/server/services/aiProviders'
import { parseAiPlan } from '../src/server/services/aiPlan'

interface Seen {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}

interface Mock {
  server: Server
  base: string
  seen: Seen[]
  respond: (req: Seen) => { status: number; body: unknown }
}

const mocks: Mock[] = []
let current: TestApp | null = null

afterEach(async () => {
  current?.cleanup()
  current = null
  resetAiPmState()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const m of mocks.splice(0)) await new Promise<void>((r) => m.server.close(() => r()))
})

async function startMock(respond: Mock['respond']): Promise<Mock> {
  const seen: Seen[] = []
  const mock: Mock = { server: null as unknown as Server, base: '', seen, respond }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const s: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body }
      seen.push(s)
      const out = mock.respond(s)
      res.writeHead(out.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out.body))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  mock.server = server
  mock.base = 'http://127.0.0.1:' + port
  mocks.push(mock)
  return mock
}

const PLAN = {
  summary: 'Launch plan drafted',
  lists: [
    {
      title: 'Planning',
      cards: [
        {
          title: 'Define scope',
          description: 'Agree on launch scope',
          startDate: '2027-01-04',
          dueDate: '2027-01-06',
          priority: 'high',
          checklist: ['Interview stakeholders', 'Write scope doc'],
        },
        { title: 'Draft budget', startDate: '2027-01-04', dueDate: '2027-01-05', priority: 'low' },
      ],
    },
    {
      title: 'Build',
      cards: [
        { title: 'Build landing page', dueDate: '2027-01-12', checklist: ['Copy', 'Design'] },
        { title: 'QA pass', startDate: '2027-01-12', dueDate: '2027-01-14' },
        { title: 'Launch', startDate: '2027-01-15', dueDate: '2027-01-15' },
      ],
    },
  ],
  dependencies: [
    { fromTitle: 'Define scope', toTitle: 'Build landing page', type: 'FS' },
    { fromTitle: 'Define scope', toTitle: 'Draft budget', type: 'SS', lagDays: 1 },
    { fromTitle: 'Build landing page', toTitle: 'QA pass', type: 'FF' },
    { fromTitle: 'QA pass', toTitle: 'Launch', type: 'SF', lagDays: -1 },
  ],
}

const FENCE = String.fromCharCode(96, 96, 96)
const FENCED_PLAN = 'Here is the plan:\n' + FENCE + 'json\n' + JSON.stringify(PLAN) + '\n' + FENCE

function modelReply(provider: string, text: string) {
  if (provider === 'gemini') return { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }
  if (provider === 'anthropic') return { content: [{ type: 'text', text }] }
  return { choices: [{ message: { role: 'assistant', content: text } }] }
}

function put(body: unknown): RequestInit {
  return { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
}

async function setup(env: NodeJS.ProcessEnv = {}) {
  vi.stubEnv('WAYPOINT_ENCRYPTION_KEY', 'test-encryption-secret')
  for (const k of ['WAYPOINT_AI_PROVIDER', 'WAYPOINT_AI_API_KEY', 'WAYPOINT_AI_MODEL', 'WAYPOINT_AI_BASE_URL', 'WAYPOINT_AI_WEBHOOK_URL', 'WAYPOINT_AI_WEBHOOK_SECRET']) {
    if (!(k in env)) vi.stubEnv(k, '')
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v ?? '')
  const t = (current = makeApp())
  const admin = await asUser(t.app, t.password, 'Admin User', 'admin.user')
  const board = await api(t.app, admin, '/api/boards', json({ title: 'Launch', template: 'blank' }))
  expect(board.status).toBe(201)
  return { t, admin, boardId: board.data.id as string }
}

async function waitForJob(jobId: string) {
  for (let i = 0; i < 100; i++) {
    const job = getAiPmJob(jobId)
    if (job && (job.status === 'done' || job.status === 'error')) return job
    await new Promise((r) => setTimeout(r, 25))
  }
  return getAiPmJob(jobId)!
}

function bearer(token: string) {
  return { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
}

describe('BYOAI settings storage', () => {
  it('migrates to schema version 17 with the ai_provider_settings table', async () => {
    const { t } = await setup()
    expect(t.ctx.db.get<{ version: number }>('SELECT version FROM schema_version')?.version).toBe(26)
    const cols = t.ctx.db.all<{ name: string }>('PRAGMA table_info(ai_provider_settings)').map((c) => c.name)
    expect(cols).toEqual(['id', 'provider', 'model', 'base_url', 'api_key_enc', 'api_key_hint', 'enabled', 'updated_at', 'updated_by'])
  })

  it('encrypts the API key at rest and never returns it from GET', async () => {
    const { t, admin } = await setup()
    const key = 'sk-test-secret-key-a1b2'
    const saved = await api(t.app, admin, '/api/ai/settings', put({ provider: 'openai', apiKey: key }))
    expect(saved.status).toBe(200)
    expect(saved.data).toMatchObject({ provider: 'openai', model: 'gpt-4o-mini', hasApiKey: true, apiKeyHint: '…a1b2', enabled: true })
    expect(saved.text).not.toContain(key)

    const row = t.ctx.db.get<{ api_key_enc: string; api_key_hint: string }>('SELECT api_key_enc, api_key_hint FROM ai_provider_settings')!
    expect(row.api_key_enc).toMatch(/^v1\./)
    expect(row.api_key_enc).not.toContain(key)
    expect(JSON.stringify(t.ctx.db.all('SELECT * FROM ai_provider_settings'))).not.toContain(key)
    expect(decryptSecret(row.api_key_enc)).toBe(key)
    expect(row.api_key_hint).toBe('…a1b2')

    const got = await api(t.app, admin, '/api/ai/settings')
    expect(got.status).toBe(200)
    expect(got.text).not.toContain(key)
    expect(got.text).not.toContain(row.api_key_enc)
    expect(got.data.providers.map((p: any) => p.id)).toEqual(['none', 'gemini', 'openai', 'anthropic', 'xai', 'ollama', 'webhook'])

    const keep = await api(t.app, admin, '/api/ai/settings', put({ provider: 'openai', model: 'gpt-4o' }))
    expect(keep.data).toMatchObject({ model: 'gpt-4o', hasApiKey: true })
    expect(t.ctx.db.get<{ api_key_enc: string }>('SELECT api_key_enc FROM ai_provider_settings')!.api_key_enc).toBe(row.api_key_enc)
    const cleared = await api(t.app, admin, '/api/ai/settings', put({ clearApiKey: true }))
    expect(cleared.data).toMatchObject({ hasApiKey: false, apiKeyHint: null, configured: false })
  })

  it('rejects invalid providers and non-http base URLs', async () => {
    const { t, admin } = await setup()
    expect((await api(t.app, admin, '/api/ai/settings', put({ provider: 'skynet' }))).status).toBe(400)
    expect((await api(t.app, admin, '/api/ai/settings', put({ provider: 'ollama', baseUrl: 'file:///etc/passwd' }))).status).toBe(400)
    expect((await api(t.app, admin, '/api/ai/settings', put({ provider: 'ollama', baseUrl: 'javascript:alert(1)' }))).status).toBe(400)
  })

  it('uses environment variables only when no settings are saved', async () => {
    const { t, admin } = await setup({ WAYPOINT_AI_PROVIDER: 'xai', WAYPOINT_AI_API_KEY: 'xai-env-key-zz99' })
    const env = await api(t.app, admin, '/api/ai/settings')
    expect(env.data).toMatchObject({ provider: 'xai', model: 'grok-3-mini', envFallback: true, hasApiKey: true, apiKeyHint: '…zz99', configured: true })
    expect(env.text).not.toContain('xai-env-key-zz99')
    await api(t.app, admin, '/api/ai/settings', put({ provider: 'none' }))
    const after = await api(t.app, admin, '/api/ai/settings')
    expect(after.data).toMatchObject({ provider: 'none', envFallback: false, configured: false })
  })
})

describe('BYOAI access control', () => {
  it('lets only admins edit, gives members a minimal status, and blocks API tokens', async () => {
    const { t, admin } = await setup()
    const member = await asUser(t.app, t.password, 'Regular Member', 'regular.member')
    const row = t.ctx.db.get<{ role: string }>("SELECT role FROM members WHERE username = 'regular.member'")!
    expect(row.role).not.toBe('admin')

    await api(t.app, admin, '/api/ai/settings', put({ provider: 'gemini', apiKey: 'gem-key-1234' }))

    const minimal = await api(t.app, member, '/api/ai/settings')
    expect(minimal.status).toBe(200)
    expect(minimal.data).toEqual({ configured: true, provider: 'gemini' })
    const status = await api(t.app, member, '/api/ai/status')
    expect(status.data).toEqual({ configured: true, provider: 'gemini' })

    expect((await api(t.app, member, '/api/ai/settings', put({ provider: 'openai' }))).status).toBe(403)
    expect((await api(t.app, member, '/api/ai/settings/test', json({}))).status).toBe(403)
    expect((await t.app.request('/api/ai/settings')).status).toBe(401)

    const token = (await api(t.app, admin, '/api/tokens', json({ name: 'agent', scopes: ['read', 'write'] }))).data.token as string
    expect((await t.app.request('/api/ai/settings', { headers: bearer(token) })).status).toBe(403)
    expect((await t.app.request('/api/ai/status', { headers: bearer(token) })).status).toBe(403)
    expect((await t.app.request('/api/ai/settings', { ...put({ provider: 'none' }), headers: bearer(token) })).status).toBe(403)
    expect((await t.app.request('/api/ai/settings/test', { ...json({}), headers: bearer(token) })).status).toBe(403)
    expect(t.ctx.db.get<{ provider: string }>('SELECT provider FROM ai_provider_settings')!.provider).toBe('gemini')
  })
})

describe('BYOAI providers', () => {
  const cases: { provider: 'gemini' | 'openai' | 'anthropic' | 'xai' | 'ollama'; key: string | null; model: string }[] = [
    { provider: 'gemini', key: 'AIza-gemini-key-g001', model: 'gemini-2.5-flash' },
    { provider: 'openai', key: 'sk-openai-key-o002', model: 'gpt-4o-mini' },
    { provider: 'anthropic', key: 'sk-ant-key-a003', model: 'claude-sonnet-4-5' },
    { provider: 'xai', key: 'xai-key-x004', model: 'grok-3-mini' },
    { provider: 'ollama', key: null, model: 'llama3.2' },
  ]

  for (const c of cases) {
    it(c.provider + ': tests the connection and builds the board from the model plan', async () => {
      const mock = await startMock((req) => {
        if (req.method === 'GET') {
          if (c.provider === 'ollama') return { status: 200, body: { data: [{ id: 'llama3.2:latest' }] } }
          return { status: 200, body: { id: c.model } }
        }
        return { status: 200, body: modelReply(c.provider, FENCED_PLAN) }
      })
      const { t, admin, boardId } = await setup()

      const settings: Record<string, unknown> = { provider: c.provider }
      if (c.key) settings.apiKey = c.key
      if (c.provider === 'ollama') settings.baseUrl = mock.base + '/v1/'
      const saved = await api(t.app, admin, '/api/ai/settings', put(settings))
      expect(saved.status).toBe(200)
      expect(saved.data.model).toBe(c.model)

      // Hosted providers use fixed vendor URLs, so route those fetch calls to the local mock server.
      const realFetch = globalThis.fetch
      const vendorHosts = ['generativelanguage.googleapis.com', 'api.openai.com', 'api.anthropic.com', 'api.x.ai']
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(((input: any, init?: any) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        if (vendorHosts.includes(url.hostname)) {
          expect(url.search).toBe('')
          return realFetch(mock.base + url.pathname, init)
        }
        return realFetch(input, init)
      }) as typeof fetch)

      const test = await api(t.app, admin, '/api/ai/settings/test', json({}))
      expect(test.status).toBe(200)
      expect(test.data).toMatchObject({ ok: true, provider: c.provider, model: c.model })
      expect(typeof test.data.latencyMs).toBe('number')
      if (c.key) expect(test.text).not.toContain(c.key)

      const probe = mock.seen.find((s) => s.method === 'GET')!
      expect(probe).toBeTruthy()
      if (c.provider === 'gemini') {
        expect(probe.url).toBe('/v1beta/models/gemini-2.5-flash')
        expect(probe.headers['x-goog-api-key']).toBe(c.key)
      } else if (c.provider === 'anthropic') {
        expect(probe.url).toBe('/v1/models/claude-sonnet-4-5')
        expect(probe.headers['x-api-key']).toBe(c.key)
        expect(probe.headers['anthropic-version']).toBe('2023-06-01')
      } else if (c.provider === 'ollama') {
        expect(probe.url).toBe('/v1/models')
        expect(probe.headers.authorization).toBeUndefined()
      } else {
        expect(probe.url).toBe('/v1/models/' + c.model)
        expect(probe.headers.authorization).toBe('Bearer ' + c.key)
      }

      const submitted = await api(t.app, admin, '/api/boards/' + boardId + '/ai-pm', json({ prompt: 'Plan a product launch' }))
      expect(submitted.status).toBe(202)
      const job = await waitForJob(submitted.data.job.id)
      expect(job.message).toBe(job.status === 'done' ? job.message : 'job failed: ' + job.message)
      expect(job.status).toBe('done')
      expect(job.createdCount).toBe(5)
      expect(job.dependencyCount).toBe(4)
      expect(job.summary).toContain('Launch plan drafted')

      const gen = mock.seen.find((s) => s.method === 'POST')!
      const payload = JSON.parse(gen.body)
      if (c.provider === 'gemini') {
        expect(gen.url).toBe('/v1beta/models/gemini-2.5-flash:generateContent')
        expect(gen.headers['x-goog-api-key']).toBe(c.key)
        expect(gen.url).not.toContain('key=')
        expect(payload.systemInstruction.parts[0].text).toContain('"fromTitle"')
        expect(payload.contents[0].parts[0].text).toContain('Plan a product launch')
        expect(payload.generationConfig.responseMimeType).toBe('application/json')
      } else if (c.provider === 'anthropic') {
        expect(gen.url).toBe('/v1/messages')
        expect(gen.headers['x-api-key']).toBe(c.key)
        expect(gen.headers['anthropic-version']).toBe('2023-06-01')
        expect(payload.model).toBe('claude-sonnet-4-5')
        expect(payload.system).toContain('JSON')
        expect(payload.messages[0].content).toContain('Plan a product launch')
      } else {
        expect(gen.url).toBe('/v1/chat/completions')
        expect(gen.headers.authorization).toBe(c.key ? 'Bearer ' + c.key : undefined)
        expect(payload.model).toBe(c.model)
        expect(payload.messages[0].role).toBe('system')
        expect(payload.messages[1].content).toContain('Plan a product launch')
      }
      spy.mockRestore()

      const lists = t.ctx.db.all<{ id: string; title: string }>('SELECT id, title FROM lists WHERE board_id = ? AND archived_at IS NULL', [boardId])
      const planning = lists.find((l) => l.title === 'Planning')
      const build = lists.find((l) => l.title === 'Build')
      expect(planning && build).toBeTruthy()
      const cards = t.ctx.db.all<{ id: string; title: string; list_id: string; description: string; start_at: string | null }>(
        'SELECT id, title, list_id, description, start_at FROM cards WHERE board_id = ?',
        [boardId],
      )
      expect(cards).toHaveLength(5)
      const scope = cards.find((x) => x.title === 'Define scope')!
      expect(scope.list_id).toBe(planning!.id)
      expect(scope.description).toBe('Agree on launch scope')
      expect(scope.start_at).toBeTruthy()
      expect(cards.find((x) => x.title === 'Launch')!.list_id).toBe(build!.id)

      const items = t.ctx.db.all<{ text: string }>(
        'SELECT ci.text FROM check_items ci JOIN checklists cl ON cl.id = ci.checklist_id WHERE cl.card_id = ? ORDER BY ci.position',
        [scope.id],
      )
      expect(items.map((i) => i.text)).toEqual(['Interview stakeholders', 'Write scope doc'])
      const label = t.ctx.db.get<{ name: string }>(
        'SELECT l.name FROM labels l JOIN card_labels cl ON cl.label_id = l.id WHERE cl.card_id = ?',
        [scope.id],
      )
      expect(label?.name).toBe('High')

      const deps = t.ctx.db.all<{ p: string; s: string; dep_type: string; lag_days: number }>(
        'SELECT pc.title AS p, sc.title AS s, d.dep_type, d.lag_days FROM card_dependencies d ' +
          'JOIN cards pc ON pc.id = d.predecessor_card_id JOIN cards sc ON sc.id = d.successor_card_id WHERE d.board_id = ?',
        [boardId],
      )
      const norm = deps.map((d) => d.p + '->' + d.s + ':' + d.dep_type + ':' + d.lag_days).sort()
      expect(norm).toEqual(
        [
          'Define scope->Build landing page:FS:0',
          'Define scope->Draft budget:SS:1',
          'Build landing page->QA pass:FF:0',
          'QA pass->Launch:SF:-1',
        ].sort(),
      )
    })
  }

  it('reports provider failures on the job without leaking the key, and rejects invalid plans without writing', async () => {
    const mock = await startMock((req) => {
      if (req.method === 'GET') return { status: 401, body: { error: { message: 'bad key ollama-key-k005' } } }
      return {
        status: 200,
        body: modelReply('ollama', '{"summary":"x","lists":[{"title":"A","cards":[{"title":"B","startDate":"2027-02-30"}]}]}'),
      }
    })
    const { t, admin, boardId } = await setup()
    await api(t.app, admin, '/api/ai/settings', put({ provider: 'ollama', baseUrl: mock.base + '/v1', apiKey: 'ollama-key-k005' }))

    const test = await api(t.app, admin, '/api/ai/settings/test', json({}))
    expect(test.data.ok).toBe(false)
    expect(test.data.error).toContain('HTTP 401')
    expect(test.text).not.toContain('ollama-key-k005')

    const before = t.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cards WHERE board_id = ?', [boardId])!.n
    const submitted = await api(t.app, admin, '/api/boards/' + boardId + '/ai-pm', json({ prompt: 'Bad plan' }))
    const job = await waitForJob(submitted.data.job.id)
    expect(job.status).toBe('error')
    expect(job.message).toContain('not a real calendar date')
    expect(t.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cards WHERE board_id = ?', [boardId])!.n).toBe(before)
  })

  it('validates the plan schema strictly', () => {
    expect(() => parseAiPlan('not json')).toThrow(/not valid JSON/)
    expect(() => parseAiPlan('{"lists":[]}')).toThrow(/at least one list/)
    expect(() => parseAiPlan('{"lists":[{"title":"A","cards":[{"title":"B","priority":"asap"}]}]}')).toThrow(/priority/)
    expect(() =>
      parseAiPlan('{"lists":[{"title":"A","cards":[{"title":"B"}]}],"dependencies":[{"fromTitle":"B","toTitle":"B","type":"XX"}]}'),
    ).toThrow(/FS, SS, FF, or SF/)
    expect(() => parseAiPlan('{"lists":[{"title":"A","cards":[{"title":"B","checklist":[1]}]}]}')).toThrow(/checklist/)
    const ok = parseAiPlan(FENCE + '\n{"lists":[{"title":"A","cards":[{"title":"B"}]}]}\n' + FENCE)
    expect(ok.lists[0].cards[0].title).toBe('B')
  })
})

describe('BYOAI webhook fallback', () => {
  it('keeps dispatching signed webhook jobs when the webhook is configured and no direct provider is active', async () => {
    const hook = await startMock(() => ({ status: 202, body: { ok: true } }))
    const { t, admin, boardId } = await setup({ WAYPOINT_AI_WEBHOOK_URL: hook.base + '/hook', WAYPOINT_AI_WEBHOOK_SECRET: 'hook-secret' })

    const status = await api(t.app, admin, '/api/ai/status')
    expect(status.data).toEqual({ configured: true, provider: 'webhook' })

    let res = await api(t.app, admin, '/api/boards/' + boardId + '/ai-pm', json({ prompt: 'Webhook plan' }))
    expect(res.status).toBe(202)
    await new Promise((r) => setTimeout(r, 150))
    expect(hook.seen).toHaveLength(1)
    expect(hook.seen[0].headers['x-waypoint-signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/)

    await api(t.app, admin, '/api/ai/settings', put({ provider: 'webhook' }))
    resetAiPmState()
    res = await api(t.app, admin, '/api/boards/' + boardId + '/ai-pm', json({ prompt: 'Webhook plan again' }))
    await new Promise((r) => setTimeout(r, 150))
    expect(hook.seen).toHaveLength(2)

    await api(t.app, admin, '/api/ai/settings', put({ provider: 'none' }))
    resetAiPmState()
    res = await api(t.app, admin, '/api/boards/' + boardId + '/ai-pm', json({ prompt: 'Off' }))
    await new Promise((r) => setTimeout(r, 150))
    expect(hook.seen).toHaveLength(2)
    expect(getAiPmJob(res.data.job.id)?.status).toBe('error')
  })
})
