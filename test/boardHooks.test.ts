import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { build as esbuild } from 'esbuild'
import { chromium, type Browser } from 'playwright'
import { parseAst } from 'rolldown/parseAst'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientDir = path.join(root, 'src/client')

// ---------------------------------------------------------------------------
// Static hooks-order check (React error #310: "Rendered more hooks than during
// the previous render"). Parses every TSX file with the oxc parser that ships
// inside rolldown (Vite's bundler, already installed) and reports hook calls
// that run after a conditional early return/throw, after an unconditional exit,
// or inside a conditional, loop, switch case, catch, or short-circuit branch.
// ---------------------------------------------------------------------------

type AnyNode = { type: string; start: number; end: number; [key: string]: unknown }
type Violation = { file: string; line: number; fn: string; hook: string; reason: string }

const HOOK_RE = /^use[A-Z0-9]/
const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])

function isNode(v: unknown): v is AnyNode {
  return !!v && typeof v === 'object' && typeof (v as AnyNode).type === 'string'
}

function children(node: AnyNode): AnyNode[] {
  const out: AnyNode[] = []
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue
    const v = node[key]
    if (Array.isArray(v)) {
      for (const c of v) if (isNode(c)) out.push(c)
    } else if (isNode(v)) out.push(v)
  }
  return out
}

function calleeName(callee: unknown): string | null {
  if (!isNode(callee)) return null
  if (callee.type === 'Identifier') return callee.name as string
  if (callee.type === 'MemberExpression' && !callee.computed && isNode(callee.property) && callee.property.type === 'Identifier') {
    return callee.property.name as string
  }
  return null
}

function isHookCall(node: AnyNode): boolean {
  if (node.type !== 'CallExpression') return false
  const name = calleeName(node.callee)
  return !!name && HOOK_RE.test(name)
}

type FoundHook = { node: AnyNode; conditional: boolean; name: string }

// Hook calls that belong to this function (nested functions are analyzed on their own).
function collectHooks(node: AnyNode | null | undefined, conditional: boolean, out: FoundHook[]): void {
  if (!node) return
  if (FN_TYPES.has(node.type)) return
  if (isHookCall(node)) out.push({ node, conditional, name: calleeName(node.callee)! })
  switch (node.type) {
    case 'IfStatement':
      collectHooks(node.test as AnyNode, conditional, out)
      collectHooks(node.consequent as AnyNode, true, out)
      collectHooks(node.alternate as AnyNode, true, out)
      return
    case 'ConditionalExpression':
      collectHooks(node.test as AnyNode, conditional, out)
      collectHooks(node.consequent as AnyNode, true, out)
      collectHooks(node.alternate as AnyNode, true, out)
      return
    case 'LogicalExpression':
      collectHooks(node.left as AnyNode, conditional, out)
      collectHooks(node.right as AnyNode, true, out)
      return
    case 'SwitchStatement':
      collectHooks(node.discriminant as AnyNode, conditional, out)
      for (const c of node.cases as AnyNode[]) for (const s of c.consequent as AnyNode[]) collectHooks(s, true, out)
      return
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'WhileStatement':
    case 'DoWhileStatement':
      for (const c of children(node)) collectHooks(c, true, out)
      return
    case 'CatchClause':
      collectHooks(node.body as AnyNode, true, out)
      return
    default:
      for (const c of children(node)) collectHooks(c, conditional, out)
  }
}

// Does this statement contain a return/throw that exits the enclosing function?
function containsExit(node: AnyNode | null | undefined): boolean {
  if (!node) return false
  if (FN_TYPES.has(node.type)) return false
  if (node.type === 'ReturnStatement' || node.type === 'ThrowStatement') return true
  return children(node).some((c) => containsExit(c))
}

// Does control never fall through this statement?
function alwaysExits(stmt: AnyNode | null | undefined): boolean {
  if (!stmt) return false
  switch (stmt.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
      return true
    case 'BlockStatement':
      return (stmt.body as AnyNode[]).some((s) => alwaysExits(s))
    case 'IfStatement':
      return !!stmt.alternate && alwaysExits(stmt.consequent as AnyNode) && alwaysExits(stmt.alternate as AnyNode)
    case 'TryStatement': {
      const fin = stmt.finalizer as AnyNode | null
      if (fin && alwaysExits(fin)) return true
      const handler = stmt.handler as AnyNode | null
      return alwaysExits(stmt.block as AnyNode) && (!handler || alwaysExits(handler.body as AnyNode))
    }
    case 'LabeledStatement':
      return alwaysExits(stmt.body as AnyNode)
    default:
      return false
  }
}

function lineOf(text: string, pos: number): number {
  return text.slice(0, pos).split('\n').length
}

function functionName(fn: AnyNode, parent: AnyNode | null): string {
  const id = fn.id as AnyNode | undefined
  if (id?.name) return id.name as string
  if (parent?.type === 'VariableDeclarator' && isNode(parent.id) && parent.id.type === 'Identifier') return parent.id.name as string
  return '<anonymous>'
}

function analyzeFunction(fn: AnyNode, name: string, text: string, file: string, violations: Violation[]): void {
  const body = fn.body as AnyNode | undefined
  if (!body) return
  if (body.type !== 'BlockStatement') {
    const hooks: FoundHook[] = []
    collectHooks(body, false, hooks)
    for (const h of hooks) if (h.conditional) violations.push({ file, line: lineOf(text, h.node.start), fn: name, hook: h.name, reason: 'hook inside a conditional branch' })
    return
  }
  let conditionalExitLine: number | null = null
  const stmts = body.body as AnyNode[]
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]
    const hooks: FoundHook[] = []
    collectHooks(stmt, false, hooks)
    for (const h of hooks) {
      if (conditionalExitLine) {
        violations.push({ file, line: lineOf(text, h.node.start), fn: name, hook: h.name, reason: 'hook after conditional early return at line ' + conditionalExitLine })
      } else if (h.conditional) {
        violations.push({ file, line: lineOf(text, h.node.start), fn: name, hook: h.name, reason: 'hook inside a conditional or loop branch' })
      }
    }
    if (!conditionalExitLine && containsExit(stmt) && !alwaysExits(stmt)) conditionalExitLine = lineOf(text, stmt.start)
    if (alwaysExits(stmt) && i < stmts.length - 1) {
      for (let j = i + 1; j < stmts.length; j++) {
        const later: FoundHook[] = []
        collectHooks(stmts[j], false, later)
        for (const h of later) violations.push({ file, line: lineOf(text, h.node.start), fn: name, hook: h.name, reason: 'hook after unconditional return at line ' + lineOf(text, stmt.start) })
      }
      break
    }
  }
}

export function findHookViolations(text: string, file = 'file.tsx'): Violation[] {
  const ast = parseAst(text, { lang: file.endsWith('.ts') ? 'ts' : 'tsx' }, file) as unknown as AnyNode
  const violations: Violation[] = []
  const visit = (node: AnyNode, parent: AnyNode | null) => {
    if (FN_TYPES.has(node.type)) analyzeFunction(node, functionName(node, parent), text, file, violations)
    for (const c of children(node)) visit(c, node)
  }
  visit(ast, null)
  return violations
}

function listFiles(dir: string, ext: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(p, ext))
    else if (entry.name.endsWith(ext)) out.push(p)
  }
  return out.sort()
}

describe('React hooks order (static check of src/client)', () => {
  it('flags the original BoardPage bug pattern (hooks after a loading early return)', () => {
    const bad = [
      "import { useEffect, useRef, useState } from 'react'",
      'export function BoardPage({ current }: { current: unknown }) {',
      '  const [x] = useState(0)',
      "  if (!current) return <div>Loading</div>",
      '  const redirected = useRef(new Set())',
      '  useEffect(() => { redirected.current.size }, [])',
      '  return <div>{x}</div>',
      '}',
    ].join('\n')
    const found = findHookViolations(bad, 'bad.tsx')
    expect(found.map((v) => v.hook)).toEqual(['useRef', 'useEffect'])
  })

  it('flags hooks inside conditions, loops, and short-circuit branches', () => {
    const bad = [
      'function Panel({ on }: { on: boolean }) {',
      '  if (on) { useEffect(() => {}) }',
      '  for (const i of [1]) { useMemo(() => i, []) }',
      '  const v = on && useRef(1)',
      '  const w = on ? useState(1) : null',
      '  return <p>{String(v)}{String(w)}</p>',
      '}',
    ].join('\n')
    expect(findHookViolations(bad, 'bad2.tsx').map((v) => v.hook).sort()).toEqual(['useEffect', 'useMemo', 'useRef', 'useState'])
  })

  it('does not flag returns inside nested handlers or hooks placed before early returns', () => {
    const good = [
      'function Panel({ ready }: { ready: boolean }) {',
      '  const ref = useRef(0)',
      '  useEffect(() => {}, [ref])',
      '  async function save() { if (!ready) return }',
      '  const onClick = () => { if (!ready) return }',
      '  if (!ready) return <p>Loading</p>',
      '  if (ready) return <button onClick={onClick}>Save</button>',
      '  return null',
      '}',
    ].join('\n')
    expect(findHookViolations(good, 'good.tsx')).toEqual([])
  })

  it('every component in src/client calls its hooks in the same order on every render', () => {
    const files = [...listFiles(clientDir, '.tsx'), ...listFiles(clientDir, '.ts')]
    expect(files.filter((f) => f.endsWith('.tsx')).length).toBeGreaterThan(30)
    const violations = files.flatMap((f) => findHookViolations(fs.readFileSync(f, 'utf8'), path.relative(root, f)))
    expect(violations.map((v) => v.file + ':' + v.line + ' ' + v.fn + ' ' + v.hook + ' (' + v.reason + ')')).toEqual([])
  })
})


const ALLOCATING_ARRAY_METHODS = new Set([
  'filter',
  'map',
  'slice',
  'concat',
  'flatMap',
  'flat',
  'toSorted',
  'toReversed',
  'toSpliced',
  'entries',
  'keys',
  'values',
])

export interface SelectorViolation {
  file: string
  line: number
  reason: string
}

/**
 * Flags Zustand 5 `useStore(selector)` calls whose selector can return a freshly
 * allocated array, object, Set, or Map on every invocation (triggering React #185
 * via `useSyncExternalStore` snapshot inequality).
 */
export function findUnstableStoreSelectors(text: string, file = 'file.tsx'): SelectorViolation[] {
  const ast = parseAst(text, { lang: file.endsWith('.ts') ? 'ts' : 'tsx' }, file) as unknown as AnyNode
  const violations: SelectorViolation[] = []

  const checkReturnExpr = (expr: AnyNode | null | undefined, lineFallback: number) => {
    if (!expr) return
    const ln = lineOf(text, expr.start ?? lineFallback)
    if (expr.type === 'ArrayExpression') {
      violations.push({ file, line: ln, reason: 'returns fresh array literal inside useStore selector' })
      return
    }
    if (expr.type === 'ObjectExpression') {
      violations.push({ file, line: ln, reason: 'returns fresh object literal inside useStore selector' })
      return
    }
    if (expr.type === 'NewExpression') {
      const callee = expr.callee as AnyNode | undefined
      const cname = callee?.type === 'Identifier' ? String(callee.name) : 'object'
      violations.push({ file, line: ln, reason: `returns new ${cname}() inside useStore selector` })
      return
    }
    if (expr.type === 'CallExpression') {
      const callee = expr.callee as AnyNode | undefined
      if (callee?.type === 'MemberExpression') {
        const prop = callee.property as AnyNode | undefined
        const method = prop?.type === 'Identifier' ? String(prop.name) : ''
        if (ALLOCATING_ARRAY_METHODS.has(method)) {
          violations.push({ file, line: ln, reason: `returns .${method}() allocation inside useStore selector` })
          return
        }
      }
    }
    if (expr.type === 'LogicalExpression') {
      checkReturnExpr(expr.left as AnyNode, ln)
      checkReturnExpr(expr.right as AnyNode, ln)
      return
    }
    if (expr.type === 'ConditionalExpression') {
      checkReturnExpr(expr.consequent as AnyNode, ln)
      checkReturnExpr(expr.alternate as AnyNode, ln)
      return
    }
    if (expr.type === 'ChainExpression' || expr.type === 'ParenthesizedExpression' || expr.type === 'TSAsExpression') {
      checkReturnExpr(expr.expression as AnyNode, ln)
      return
    }
  }

  const checkSelectorFn = (fn: AnyNode) => {
    const body = fn.body as AnyNode | undefined
    if (body?.type === 'BlockStatement') {
      const walkReturns = (n: AnyNode) => {
        if (n !== fn && FN_TYPES.has(n.type)) return
        if (n.type === 'ReturnStatement') {
          checkReturnExpr(n.argument as AnyNode, n.start)
          return
        }
        for (const child of children(n)) walkReturns(child)
      }
      walkReturns(fn.body as AnyNode)
    } else {
      checkReturnExpr(fn.body as AnyNode, fn.start)
    }
  }

  const visit = (node: AnyNode) => {
    const callee = node.callee as AnyNode | undefined
    if (node.type === 'CallExpression' && callee?.type === 'Identifier' && callee.name === 'useStore') {
      const arg0 = (node.arguments as AnyNode[] | undefined)?.[0]
      if (arg0 && FN_TYPES.has(arg0.type)) {
        checkSelectorFn(arg0)
      }
    }
    for (const c of children(node)) visit(c)
  }
  visit(ast)
  return violations
}

describe('Zustand 5 selector stability (static check of src/client)', () => {
  it('flags the P0 CardFace React #185 bug pattern ([] and .filter inside useStore)', () => {
    const bad = [
      'export function CardFace({ id }: { id: string }) {',
      '  const list = useStore((s) => {',
      '    const aw = s.snapshot?.activeWork',
      '    if (!aw || aw.length === 0) return []',
      '    return aw.filter((w) => w.cardId === id)',
      '  })',
      '  const members = useStore((s) => s.session?.members ?? [])',
      '  return list.length + members.length',
      '}',
    ].join('\n')
    const v = findUnstableStoreSelectors(bad, 'CardFace.tsx')
    expect(v.length).toBe(3)
    expect(v.some((x) => x.reason.includes('fresh array literal'))).toBe(true)
    expect(v.some((x) => x.reason.includes('.filter()'))).toBe(true)
  })

  it('every useStore selector in src/client returns a referentially stable value', () => {
    const files = [...listFiles(clientDir, '.tsx'), ...listFiles(clientDir, '.ts')]
    const violations = files.flatMap((f) => findUnstableStoreSelectors(fs.readFileSync(f, 'utf8'), path.relative(root, f)))
    expect(violations.map((v) => v.file + ':' + v.line + ' ' + v.reason)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Browser regression: render BoardPage (and the read-only EmbedApp) through the
// loading -> loaded transition in real Chromium, plus the top-level ErrorBoundary.
// The harness is bundled with esbuild (already installed) from the current sources.
// ---------------------------------------------------------------------------


function chromePath(): string | null {
  const candidates = [
    process.env.WAYPOINT_CHROME,
    '/usr/local/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => !!p)
  for (const c of candidates) if (fs.existsSync(c)) return c
  try {
    const p = chromium.executablePath()
    if (p && fs.existsSync(p)) return p
  } catch {
    /* no bundled browser */
  }
  return null
}

const SNAPSHOT = {
  board: {
    id: 'b1',
    title: 'Harness Board',
    description: '',
    visibility: 'workspace',
    color: '#0079bf',
    isTemplate: false,
    starred: false,
    archivedAt: null,
    miroUrl: null,
    memberIds: [],
    myRole: 'admin',
    canEdit: true,
    canAdmin: true,
    createdAt: '2026-01-01T00:00:00Z',
    activityAt: '2026-01-01T00:00:00Z',
    stats: {},
    coverUrl: null,
    thumbnailUrl: null,
    background: { color: null, imageUrl: null, fit: 'cover' },
    theme: 'default',
    defaultView: 'board',
    viewPreset: null,
  },
  lists: [{ id: 'l1', boardId: 'b1', title: 'To Do', position: 1, archivedAt: null }],
  cards: [],
  members: [],
  labels: [],
  checks: [],
  templates: [],
  jira: null,
  dependencies: [],
  customThemes: [],
  customFields: [],
}

const HARNESS = `
import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { BoardPage } from '../src/client/board'
import { EmbedApp } from '../src/client/embed'
import { ErrorBoundary } from '../src/client/errorBoundary'
import { useStore } from '../src/client/store'

const snapshot = SNAPSHOT_JSON
useStore.setState({ snapshot: null, status: 'ready', loadBoard: async () => {}, session: { members: [] } })

function Boom() {
  throw new Error('secret-internal-detail-xyz')
}
function BoundaryHost() {
  const [boom, setBoom] = useState(false)
  return (
    <ErrorBoundary>
      <button id="boom" onClick={() => setBoom(true)}>boom</button>
      {boom ? <Boom /> : <p id="ok">all good</p>}
    </ErrorBoundary>
  )
}

const which = new URLSearchParams(location.search).get('c')
const root = createRoot(document.getElementById('root'))
if (which === 'board') root.render(<StrictMode><ErrorBoundary><BoardPage boardId="b1" view="board" /></ErrorBoundary></StrictMode>)
else if (which === 'embed') root.render(<StrictMode><ErrorBoundary><EmbedApp boardId="b1" token="t" /></ErrorBoundary></StrictMode>)
else root.render(<StrictMode><BoundaryHost /></StrictMode>)
window.__load = () => useStore.setState({ snapshot })
`

describe('Board loading -> loaded render in Chromium', () => {
  let browser: Browser | null = null
  let server: ChildProcess | null = null
  let base = ''
  let tmp = ''
  const chrome = chromePath()

  beforeAll(async () => {
    if (!chrome) return
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'woodstack-hooks-'))
    const entry = path.join(root, 'test', '.board-hooks-harness.tsx')
    // Entry lives under the repo so bare imports (react, zustand) resolve from node_modules.
    fs.writeFileSync(entry, HARNESS.replace('SNAPSHOT_JSON', JSON.stringify(SNAPSHOT)))
    try {
      await esbuild({
        entryPoints: [entry],
        bundle: true,
        outfile: path.join(tmp, 'harness.js'),
        format: 'esm',
        jsx: 'automatic',
        loader: { '.css': 'css' },
        logLevel: 'silent',
      })
    } finally {
      fs.rmSync(entry, { force: true })
    }
    fs.writeFileSync(
      path.join(tmp, 'index.html'),
      '<!doctype html><html><head><base href="/"></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>',
    )
    const serverSrc = `
const http = require('node:http'); const fs = require('node:fs'); const path = require('node:path')
const dir = process.argv[2]; const snap = process.argv[3]
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  if (url.pathname.includes('/embed/api/')) { setTimeout(() => { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ snapshot: JSON.parse(snap), people: [] })) }, 700); return }
  if (url.pathname.startsWith('/api/')) { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ views: [] })); return }
  const f = path.join(dir, url.pathname === '/' ? 'index.html' : url.pathname)
  if (!fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); res.end(); return }
  res.writeHead(200, {'content-type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html'})
  res.end(fs.readFileSync(f))
})
server.listen(0, '127.0.0.1', () => process.stdout.write('PORT ' + server.address().port + '\\n'))
`
    const serverFile = path.join(tmp, 'serve.cjs')
    fs.writeFileSync(serverFile, serverSrc)
    server = spawn(process.execPath, [serverFile, tmp, JSON.stringify(SNAPSHOT)], { stdio: ['ignore', 'pipe', 'pipe'] })
    base = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('harness server did not start')), 10000)
      server!.stdout!.on('data', (chunk) => {
        const m = /PORT (\d+)/.exec(String(chunk))
        if (m) {
          clearTimeout(timer)
          resolve('http://127.0.0.1:' + m[1])
        }
      })
    })
    browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  }, 60000)

  afterAll(async () => {
    await browser?.close()
    server?.kill('SIGTERM')
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
  })

  async function open(c: string) {
    const page = await browser!.newPage()
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text())
    })
    await page.goto(base + '/?c=' + c)
    return { page, errors }
  }

  it.skipIf(!chrome)('BoardPage renders from "Opening the board…" to the loaded board without React #310', async () => {
    const { page, errors } = await open('board')
    await page.getByText('Opening the board…').waitFor()
    await page.evaluate(() => (window as unknown as { __load: () => void }).__load())
    await page.getByText('Harness Board').first().waitFor()
    const text = await page.locator('#root').innerText()
    expect(text).not.toContain('Something went wrong')
    expect(errors.filter((e) => /Rendered more hooks|#310|order of Hooks/i.test(e))).toEqual([])
    await page.close()
  })

  it.skipIf(!chrome)('EmbedApp renders from loading to the loaded embed without React #310', async () => {
    const { page, errors } = await open('embed')
    await page.getByText('Opening the board…').waitFor()
    await page.getByText('Harness Board').first().waitFor()
    const text = await page.locator('#root').innerText()
    expect(text).not.toContain('Something went wrong')
    expect(errors.filter((e) => /Rendered more hooks|#310|order of Hooks/i.test(e))).toEqual([])
    await page.close()
  })

  it.skipIf(!chrome)('ErrorBoundary shows a recovery screen instead of a blank page and hides error details', async () => {
    const { page } = await open('boundary')
    await page.locator('#ok').waitFor()
    await page.click('#boom')
    await page.getByRole('button', { name: 'Reload page' }).waitFor()
    await page.getByRole('link', { name: 'Back to boards' }).waitFor()
    const html = await page.locator('#root').innerHTML()
    expect(html).toContain('Something went wrong')
    expect(html).not.toContain('secret-internal-detail-xyz')
    expect(html).not.toContain('at Boom')
    await page.close()
  })
})
