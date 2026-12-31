import { afterEach, describe, expect, it } from 'vitest'
import { api, asUser, makeApp, type TestApp } from './helpers'

let t: TestApp | null = null
afterEach(() => {
  t?.cleanup()
  t = null
})

describe('1-click Trello import provider metadata', () => {
  it('reports oneClickEnabled=false when WOODSTACK_TRELLO_API_KEY is unset', async () => {
    t = makeApp()
    const cookie = await asUser(t.app, t.password, 'Jamie Admin', 'jamie')

    const res = await api(t.app, cookie, '/api/import/v2/providers')
    expect(res.status).toBe(200)
    expect(res.data).toEqual({
      trello: {
        oneClickEnabled: false,
        apiKey: null,
      },
    })
  })

  it('advertises WOODSTACK_TRELLO_API_KEY for signed-in users and rejects unauthenticated requests', async () => {
    t = makeApp({ WOODSTACK_TRELLO_API_KEY: 'trello_public_app_key_123' })

    const unauth = await t.app.request('/api/import/v2/providers')
    expect(unauth.status).toBe(401)

    const cookie = await asUser(t.app, t.password, 'Jamie Admin', 'jamie')
    const res = await api(t.app, cookie, '/api/import/v2/providers')
    expect(res.status).toBe(200)
    expect(res.data).toEqual({
      trello: {
        oneClickEnabled: true,
        apiKey: 'trello_public_app_key_123',
      },
    })
  })

  it('supports legacy WAYPOINT_TRELLO_API_KEY fallback', async () => {
    t = makeApp({ WAYPOINT_TRELLO_API_KEY: 'legacy_trello_key_456' })
    const cookie = await asUser(t.app, t.password, 'Jamie Admin', 'jamie')

    const res = await api(t.app, cookie, '/api/import/v2/providers')
    expect(res.status).toBe(200)
    expect(res.data.trello).toEqual({
      oneClickEnabled: true,
      apiKey: 'legacy_trello_key_456',
    })
  })
})
