import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/server/config'
import { createCtx, type Ctx } from '../src/server/context'
import { migrate, migrationSource } from '../src/server/db/schema'
import { Db } from '../src/server/db/sqlite'
import { createApp } from '../src/server/http/app'
import { exchangeRefreshToken, resolveOAuthToken } from '../src/server/services/oauth'
import { principalForAuth } from '../src/server/services/rateLimit'
import { sha256 } from '../src/server/util/ids'

const NOW = Date.parse('2026-12-28T12:00:00.000Z')
const access = (name: string) => 'wo_live_' + name.padEnd(32, 'x')
const refresh = (name: string) => 'wr_live_' + name.padEnd(32, 'x')

let dir = ''
let ctx: Ctx | null = null
afterEach(() => {
  ctx?.db.close()
  ctx = null
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

function seed(version: number) {
  dir = mkdtempSync(path.join(tmpdir(), 'woodstack-oauth-migration-'))
  const config = loadConfig({ WAYPOINT_PASSWORD: 'correct horse battery', WAYPOINT_SEED: 'none', WAYPOINT_DATA_DIR: dir })
  const db = new Db(config.dbPath)
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)')
  for (let v = 0; v < version; v++) db.exec(migrationSource(v))
  db.run('INSERT INTO schema_version (version) VALUES (?)', [version])

  const at = new Date(NOW - 60_000).toISOString()
  const later = new Date(NOW - 30_000).toISOString()
  const expires = new Date(NOW + 3_600_000).toISOString()
  db.run("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_main', 'Main', ?)", [at])
  db.run(
    "INSERT INTO members (id, workspace_id, username, display_name, initials, color, role, created_at) VALUES ('mb_1', 'ws_main', 'avery', 'Avery', 'A', '#000000', 'admin', ?)",
    [at],
  )
  db.run(
    "INSERT INTO oauth_clients (id, workspace_id, client_id, name, redirect_uris_json, scopes_json, created_at) VALUES ('oc_1', 'ws_main', 'client1', 'Client', '[]', '[\"read\",\"write\"]', ?)",
    [at],
  )

  const addAccess = (name: string, created: string) =>
    db.run(
      "INSERT INTO oauth_tokens (id, workspace_id, token_hash, client_id, member_id, scopes_json, expires_at, created_at, resource) VALUES (?, 'ws_main', ?, 'client1', 'mb_1', '[\"read\",\"write\"]', ?, ?, 'http://localhost/mcp')",
      ['ot_' + name, sha256(access(name)), expires, created],
    )
  const addRefresh = (name: string, family: string, created: string) =>
    db.run(
      "INSERT INTO oauth_refresh_tokens (id, workspace_id, family_id, token_hash, client_id, member_id, scopes_json, resource, expires_at, created_at) VALUES (?, 'ws_main', ?, ?, 'client1', 'mb_1', '[\"read\",\"write\"]', 'http://localhost/mcp', ?, ?)",
      ['or_' + name, family, sha256(refresh(name)), expires, created],
    )

  // Issued before refresh tokens existed: no linkage.
  addAccess('legacy', new Date(NOW - 120_000).toISOString())

  // Two separate grants for the same client and member, issued in the same millisecond.
  addAccess('first', at)
  addRefresh('first', 'of_first', at)
  addAccess('second', at)
  addRefresh('second', 'of_second', at)

  // The first grant was already rotated once before the upgrade.
  addAccess('rotated', later)
  addRefresh('rotated', 'of_first', later)
  db.run("UPDATE oauth_refresh_tokens SET used_at = ?, replaced_by_id = 'or_rotated' WHERE id = 'or_first'", [later])

  // A refresh-token rotation chain whose family ids are missing takes the family from its link.
  addRefresh('chainold', '', new Date(NOW - 20_000).toISOString())
  addRefresh('chainnew', 'of_chain', new Date(NOW - 10_000).toISOString())
  db.run("UPDATE oauth_refresh_tokens SET used_at = ?, replaced_by_id = 'or_chainnew' WHERE id = 'or_chainold'", [later])

  // A refresh token with no family and no linkage falls back to its own id.
  addRefresh('orphan', '', new Date(NOW - 5_000).toISOString())

  return { db, config }
}

function families(db: Db) {
  const read = (table: string) =>
    Object.fromEntries(db.all<{ id: string; family_id: string | null }>('SELECT id, family_id FROM ' + table + ' ORDER BY id').map((r) => [r.id, r.family_id]))
  return { access: read('oauth_tokens'), refresh: read('oauth_refresh_tokens') }
}

describe('Migration 29 OAuth family backfill', () => {
  it.each([27, 28])('backfills families from schema %i, is idempotent, and keeps the bucket across a refresh', async (version) => {
    const { db, config } = seed(version)
    expect(db.all<{ name: string }>('PRAGMA table_info(oauth_tokens)').some((c) => c.name === 'family_id')).toBe(false)
    expect(migrate(db)).toBe(29)

    const expected = {
      access: {
        ot_first: 'of_first',
        ot_legacy: 'of_ot_legacy',
        ot_rotated: 'of_first',
        ot_second: 'of_second',
      },
      refresh: {
        or_chainnew: 'of_chain',
        or_chainold: 'of_chain',
        or_first: 'of_first',
        or_orphan: 'of_or_orphan',
        or_rotated: 'of_first',
        or_second: 'of_second',
      },
    }
    expect(families(db)).toEqual(expected)

    const sql = migrationSource(28)
    const backfill = sql.slice(sql.indexOf('-- Backfill:'))
    expect(backfill.length).toBeGreaterThan(20)
    db.exec(backfill)
    expect(families(db)).toEqual(expected)
    expect(migrate(db)).toBe(29)

    // Re-running fills only missing values and preserves existing ones.
    db.run("UPDATE oauth_tokens SET family_id = NULL WHERE id = 'ot_second'")
    db.run("UPDATE oauth_tokens SET family_id = 'of_existing' WHERE id = 'ot_legacy'")
    db.exec(backfill)
    expect(families(db).access).toEqual({ ...expected.access, ot_legacy: 'of_existing' })
    expect(db.all('PRAGMA foreign_key_check')).toEqual([])
    db.close()

    ctx = createCtx(config, { now: () => new Date(NOW) })
    const app = createApp(ctx)
    const principal = (token: string) => {
      const resolved = resolveOAuthToken(ctx!, token)!
      expect(resolved).toBeTruthy()
      return principalForAuth(ctx!, {
        gate: true,
        member: resolved.member,
        sessionId: null,
        apiToken: { id: resolved.id, scopes: resolved.scopes, isOAuth: true, resource: resolved.resource },
      })!
    }
    const before = principal(access('rotated'))
    expect(before.key).toBe('oaf:of_first')

    const get = (token: string) => app.request('/api/boards', { headers: { authorization: 'Bearer ' + token } })
    for (let i = 0; i < 60; i++) expect((await get(access('rotated'))).status).toBe(200)

    const refreshed = exchangeRefreshToken(ctx, { refreshToken: refresh('rotated'), clientId: 'client1' })
    expect(principal(refreshed.access_token).key).toBe(before.key)
    const after = await get(refreshed.access_token)
    expect(after.status).toBe(429)
    expect(((await after.json()) as { scope: string }).scope).toBe('token')

    // A different pre-upgrade grant keeps its own bucket.
    expect(principal(access('second')).key).not.toBe(before.key)
    expect((await get(access('second'))).status).toBe(200)
  })
})
