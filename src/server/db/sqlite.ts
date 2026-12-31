import { createRequire } from 'node:module'

/**
 * Thin wrapper over Node's built-in SQLite driver. It keeps the rest of the code
 * independent of the driver so it can be swapped (for example to better-sqlite3)
 * by changing only this file.
 */
export type SqlValue = string | number | bigint | null | Uint8Array
export type Params = Record<string, SqlValue | boolean | undefined> | SqlValue[]
export type Row = Record<string, any>

interface StatementSync {
  run(...args: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  get(...args: unknown[]): unknown
  all(...args: unknown[]): unknown[]
  setAllowUnknownNamedParameters(enabled: boolean): void
}

interface DatabaseSync {
  exec(sql: string): void
  prepare(sql: string): StatementSync
  close(): void
  function(name: string, fn: (...args: any[]) => any): void
}

let warningFilterInstalled = false

function installWarningFilter() {
  if (warningFilterInstalled) return
  warningFilterInstalled = true
  const listeners = process.listeners('warning')
  process.removeAllListeners('warning')
  process.on('warning', (w) => {
    if (w.name === 'ExperimentalWarning' && /sqlite/i.test(w.message)) return
    if (listeners.length) for (const l of listeners) l(w)
    else console.warn(`${w.name}: ${w.message}`)
  })
}

function loadDriver(): { DatabaseSync: new (path: string, opts?: object) => DatabaseSync } {
  installWarningFilter()
  const require = createRequire(import.meta.url)
  return require('node:sqlite')
}

function normalizeParams(params?: Params): unknown[] {
  if (params === undefined) return []
  if (Array.isArray(params)) return params.map(fix)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue
    out[k] = fix(v)
  }
  return [out]
}

function fix(v: unknown): unknown {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v === undefined) return null
  return v
}

export const DEFAULT_STATEMENT_CACHE_SIZE = 512

export interface DbOptions {
  /** Maximum number of prepared statements kept in the LRU cache (default 512). Set 0 to disable caching. */
  maxCachedStatements?: number
}

export class Db {
  private db: DatabaseSync
  private cache = new Map<string, StatementSync>()
  private maxCachedStatements: number
  private depth = 0
  private commitHooks: Array<{ level: number; fn: () => void }> = []

  /** Runs a callback after the outermost transaction commits; discarded on rollback. */
  afterCommit(fn: () => void): void {
    if (this.depth === 0) {
      try { fn() } catch { /* callbacks must not fail an already committed write */ }
      return
    }
    this.commitHooks.push({ level: this.depth, fn })
  }

  constructor(path: string, opts: DbOptions = {}) {
    const rawMax = opts.maxCachedStatements ?? DEFAULT_STATEMENT_CACHE_SIZE
    this.maxCachedStatements = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : DEFAULT_STATEMENT_CACHE_SIZE
    const { DatabaseSync } = loadDriver()
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA foreign_keys = ON')
    if (path !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = NORMAL')
    }
    this.db.exec('PRAGMA busy_timeout = 5000')
  }

  /** Number of prepared statements currently held in the LRU cache. */
  statementCacheSize(): number {
    return this.cache.size
  }

  private stmt(sql: string): StatementSync {
    const cached = this.cache.get(sql)
    if (cached) {
      // Refresh recency in Map insertion order so hot queries stay cached.
      this.cache.delete(sql)
      this.cache.set(sql, cached)
      return cached
    }
    const prepared = this.db.prepare(sql)
    prepared.setAllowUnknownNamedParameters(true)
    if (this.maxCachedStatements > 0) {
      if (this.cache.size >= this.maxCachedStatements) {
        const oldestKey = this.cache.keys().next().value
        if (oldestKey !== undefined) this.cache.delete(oldestKey)
      }
      this.cache.set(sql, prepared)
    }
    return prepared
  }

  exec(sql: string): void {
    this.db.exec(sql)
  }

  run(sql: string, params?: Params): { changes: number; lastId: number } {
    const r = this.stmt(sql).run(...normalizeParams(params))
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) }
  }

  get<T = Row>(sql: string, params?: Params): T | undefined {
    return (this.stmt(sql).get(...normalizeParams(params)) as T | undefined) ?? undefined
  }

  all<T = Row>(sql: string, params?: Params): T[] {
    return this.stmt(sql).all(...normalizeParams(params)) as T[]
  }

  /** Runs fn inside a transaction; nested calls use savepoints. */
  tx<T>(fn: () => T): T {
    const name = `sp${this.depth}`
    if (this.depth === 0) this.db.exec('BEGIN IMMEDIATE')
    else this.db.exec(`SAVEPOINT ${name}`)
    this.depth++
    try {
      const result = fn()
      this.depth--
      if (this.depth === 0) this.db.exec('COMMIT')
      else this.db.exec(`RELEASE ${name}`)
      if (this.depth === 0) {
        const hooks = this.commitHooks
        this.commitHooks = []
        for (const hook of hooks) {
          try { hook.fn() } catch { /* callbacks must not fail an already committed write */ }
        }
      } else {
        for (const hook of this.commitHooks) {
          if (hook.level > this.depth) hook.level = this.depth
        }
      }
      return result
    } catch (err) {
      this.depth--
      if (this.depth === 0) {
        this.commitHooks = []
        this.db.exec('ROLLBACK')
      } else {
        this.commitHooks = this.commitHooks.filter((hook) => hook.level <= this.depth)
        this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`)
      }
      throw err
    }
  }

  fn(name: string, impl: (...args: any[]) => any): void {
    this.db.function(name, impl)
  }

  close(): void {
    this.cache.clear()
    this.db.close()
  }
}
