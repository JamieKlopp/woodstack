import { afterEach, describe, expect, it } from 'vitest'
import { Db, DEFAULT_STATEMENT_CACHE_SIZE } from '../src/server/db/sqlite'

let db: Db | null = null
afterEach(() => {
  db?.close()
  db = null
})

describe('SQLite prepared statement LRU cache', () => {
  it('caps cached statements and evicts least-recently-used SQL queries', () => {
    db = new Db(':memory:', { maxCachedStatements: 3 })
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)')
    db.run('INSERT INTO items (id, label) VALUES (?, ?)', [1, 'a'])
    db.run('INSERT INTO items (id, label) VALUES (?, ?)', [2, 'b'])
    db.run('INSERT INTO items (id, label) VALUES (?, ?)', [3, 'c'])

    // Cache starts with the INSERT statement (size 1); run 3 distinct SELECTs to trigger eviction.
    const q1 = 'SELECT label FROM items WHERE id = 1'
    const q2 = 'SELECT label FROM items WHERE id = 2'
    const q3 = 'SELECT label FROM items WHERE id = 3'
    const q4 = 'SELECT COUNT(*) AS n FROM items'

    expect(db.get<{ label: string }>(q1)?.label).toBe('a')
    expect(db.get<{ label: string }>(q2)?.label).toBe('b')
    expect(db.statementCacheSize()).toBe(3)

    // Touch q1 so q2 becomes older than q1 before q3 and q4 arrive.
    expect(db.get<{ label: string }>(q1)?.label).toBe('a')
    expect(db.get<{ label: string }>(q3)?.label).toBe('c')
    expect(db.statementCacheSize()).toBe(3)

    expect(db.get<{ n: number }>(q4)?.n).toBe(3)
    expect(db.statementCacheSize()).toBe(3)

    // Burst of dynamic-shape IN (...) queries stays strictly bounded at maxCachedStatements.
    for (let i = 1; i <= 20; i++) {
      const placeholders = Array.from({ length: i }, () => '?').join(', ')
      const params = Array.from({ length: i }, () => 1)
      expect(db.all(`SELECT id FROM items WHERE id IN (${placeholders})`, params).length).toBe(1)
    }
    expect(db.statementCacheSize()).toBe(3)
  })

  it('supports disabling caching with maxCachedStatements = 0 and clears cache on close', () => {
    db = new Db(':memory:', { maxCachedStatements: 0 })
    expect(db.get<{ n: number }>('SELECT 1 AS n')?.n).toBe(1)
    expect(db.statementCacheSize()).toBe(0)

    db.close()
    db = new Db(':memory:')
    expect(DEFAULT_STATEMENT_CACHE_SIZE).toBe(512)
    expect(db.get<{ n: number }>('SELECT 42 AS n')?.n).toBe(42)
    expect(db.statementCacheSize()).toBe(1)
    db.close()
    expect(db.statementCacheSize()).toBe(0)
    db = null
  })
})
