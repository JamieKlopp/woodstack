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

export class Db {
  private db: DatabaseSync
  private cache = new Map<string, StatementSync>()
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

  constructor(path: string) {
    const { DatabaseSync } = loadDriver()
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA foreign_keys = ON')
    if (path !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = NORMAL')
    }
    this.db.exec('PRAGMA busy_timeout = 5000')
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql)
    if (!s) {
      s = this.db.prepare(sql)
      s.setAllowUnknownNamedParameters(true)
      this.cache.set(sql, s)
    }
    return s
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
