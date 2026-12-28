import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { serve } from '@hono/node-server'
import { loadConfig, assertConfigUsable } from './config'
import { createCtx } from './context'
import { loadBranding } from './branding'
import { loadDotEnv, readSecretFromEnvOrStdin } from './envfile'
import { hashPassword } from './auth'
import { createApp } from './http/app'
import { importBoardExport, parseBoardExport, previewBoardExport } from './services/importBoard'
import { listMembers } from './services/members'
import { runDueJob } from './services/notifications'
import { pollJira } from './services/jiraSync'
import { seedSample } from './services/seed'
import type { Visibility } from '../shared/types'

loadDotEnv()
loadBranding()

function startedDirectly(): boolean {
  const arg = process.argv[1]
  if (!arg) return false
  try {
    if (import.meta.url === pathToFileURL(arg).href) return true
  } catch {
    /* bundled or unusual launcher */
  }
  return /(?:index|server|cli)\.(?:ts|mjs|js|cjs)$/.test(arg.replace(/\\/g, '/'))
}

async function importCommand(): Promise<void> {
  const file = process.argv[3]
  if (!file || file.startsWith('--')) {
    throw new Error('Usage: node dist/server.mjs import <board.json> [--yes] [--visibility private|workspace]')
  }
  const config = loadConfig()
  assertConfigUsable(config)
  const ctx = createCtx(config)
  try {
    const parsed = parseBoardExport(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')))
    const admin = listMembers(ctx, { includeDeactivated: false }).find((member) => member.role === 'admin')
    if (!admin) throw new Error('Sign in and create a workspace admin before importing.')
    const actor = { member: admin, clientId: null }
    const preview = previewBoardExport(ctx, actor, parsed)
    console.log(JSON.stringify(preview, null, 2))
    if (!process.argv.includes('--yes')) {
      console.log('\nNothing was written. Re-run with --yes to import this board.')
      return
    }
    const flagAt = process.argv.indexOf('--visibility')
    const requested = flagAt >= 0 ? process.argv[flagAt + 1] : undefined
    const visibility: Visibility | undefined = requested === 'private' || requested === 'workspace' ? requested : undefined
    const result = importBoardExport(ctx, actor, parsed, { visibility })
    console.log(JSON.stringify(result, null, 2))
  } finally {
    ctx.db.close()
  }
}

export async function main(): Promise<void> {
  const command = process.argv[2]
  if (command === 'hash-password') {
    const password = await readSecretFromEnvOrStdin()
    process.stdout.write(hashPassword(password) + '\n')
    return
  }
  if (command === 'import') {
    await importCommand()
    return
  }
  const config = loadConfig()
  assertConfigUsable(config)
  const ctx = createCtx(config)
  if (command === 'seed') {
    console.log(await seedSample(ctx))
    ctx.db.close()
    return
  }
  if (config.seed === 'sample') {
    const count = ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM members WHERE workspace_id = ?', [ctx.workspaceId])!.n
    if (count === 0) console.log(await seedSample(ctx))
  }
  const app = createApp(ctx)
  if (config.dueJobMinutes > 0) {
    const timer = setInterval(() => {
      try {
        runDueJob(ctx)
      } catch (err) {
        console.error(err instanceof Error ? err.message : 'due job failed')
      }
      void pollJira(ctx).catch((err) => {
        console.error(err instanceof Error ? err.message : 'jira poll failed')
      })
    }, config.dueJobMinutes * 60_000)
    timer.unref()
  }
  serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
    const host = info.address === '0.0.0.0' ? '127.0.0.1' : info.address
    console.log(`Woodstack listening on http://${host}:${info.port}${config.basePath === '/' ? '' : config.basePath}`)
  })
}

if (startedDirectly()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
