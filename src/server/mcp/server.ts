import type { Ctx } from '../context'
import type { Actor } from '../services/rows'
import type { ApiScope } from '../services/apiTokens'
import { listVisibleBoards, getSnapshot } from '../services/boards'
import { PendingApprovalError } from '../util/errors'
import { MCP_TOOLS, errorMessage, toolDescriptors } from './tools'
import { bulkMaxCards, checkRateLimit, type RateLimitDecision, type RateLimitPrincipal } from '../services/rateLimit'

/**
 * Stateless Model Context Protocol server (JSON-RPC 2.0).
 * Supports protocol versions 2026-07-28, 2025-06-18, 2025-03-26, and 2024-11-05.
 */

export const MCP_PROTOCOL_VERSIONS = ['2026-07-28', '2025-06-18', '2025-03-26', '2024-11-05']
export const MCP_LATEST_PROTOCOL = '2026-07-28'

export interface McpCaller {
  actor: Actor
  /** Scopes of the API/OAuth token, or null when a normal signed-in session is used (full access). */
  scopes: ApiScope[] | null
  /** Rate-limit principal (token or session). When absent, rate limits are not applied. */
  rateLimit?: RateLimitPrincipal | null
  /** Collects RateLimit-* headers for the HTTP response. */
  rateLimitHeaders?: Record<string, string>
}

type Id = string | number | null

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: Id
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

const PARSE_ERROR = -32700
const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601
const INVALID_PARAMS = -32602

function ok(id: Id, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result }
}

function fail(id: Id, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } }
}

function textResult(value: unknown, isError = false) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  const result: Record<string, unknown> = { content: [{ type: 'text', text }] }
  if (value && typeof value === 'object') result.structuredContent = Array.isArray(value) ? { items: value } : value
  if (isError) result.isError = true
  return result
}

function canWrite(caller: McpCaller): boolean {
  return !caller.scopes || caller.scopes.includes('write')
}

const BOARD_URI = /^waypoint:\/\/board\/([A-Za-z0-9_-]{1,80})$/

function listResources(ctx: Ctx, caller: McpCaller) {
  const boards = listVisibleBoards(ctx, caller.actor.member, { archived: 'exclude', templates: 'exclude' })
  return {
    resources: [
      { uri: 'waypoint://boards', name: 'boards', title: 'All boards', description: 'JSON list of boards you can see.', mimeType: 'application/json' },
      ...boards.map((b) => ({
        uri: 'waypoint://board/' + b.id,
        name: 'board-' + b.id,
        title: b.title,
        description: 'Full JSON snapshot of the board "' + b.title + '".',
        mimeType: 'application/json',
      })),
    ],
  }
}

function readResource(ctx: Ctx, caller: McpCaller, uri: unknown) {
  if (typeof uri !== 'string') throw fail(null, INVALID_PARAMS, 'uri is required')
  let data: unknown
  if (uri === 'waypoint://boards' || uri === 'waypoint://boards/') {
    data = { boards: listVisibleBoards(ctx, caller.actor.member, { archived: 'exclude', templates: 'exclude' }) }
  } else {
    const m = BOARD_URI.exec(uri)
    if (!m) throw fail(null, INVALID_PARAMS, 'Unknown resource: ' + uri)
    data = getSnapshot(ctx, caller.actor.member, m[1])
  }
  return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] }
}

function toolByName(name: unknown) {
  return typeof name === 'string' ? MCP_TOOLS.find((t) => t.name === name) : undefined
}

/** Applies the shared rate limiter to one JSON-RPC message. Returns a response when throttled. */
function enforceMcpRateLimit(ctx: Ctx, caller: McpCaller, method: string, params: Record<string, unknown>, id: Id): JsonRpcResponse | null {
  const principal = caller.rateLimit
  if (!principal) return null
  const tool = method === 'tools/call' ? toolByName(params.name) : undefined
  const write = !!tool && tool.scope === 'write'
  let writeCost = 1
  if (write && (tool!.name === 'bulk_move_cards' || tool!.name === 'bulk_copy_cards')) {
    const ids = params.arguments && typeof params.arguments === 'object' ? (params.arguments as Record<string, unknown>).cardIds : undefined
    if (Array.isArray(ids)) {
      const max = bulkMaxCards(ctx, principal.workspaceId)
      if (ids.length > max) return ok(id, textResult('You can move or copy up to ' + max + ' cards at a time', true))
      const unique = new Set(ids.filter((v): v is string => typeof v === 'string' && !!v.trim()).map((v) => v.trim()))
      writeCost = Math.max(1, unique.size || ids.length)
    }
  }
  const decision: RateLimitDecision = checkRateLimit(ctx, {
    principal,
    write,
    writeCost,
    route: 'MCP ' + method + (tool ? ' ' + tool.name : ''),
  })
  if (decision.limited && caller.rateLimitHeaders) Object.assign(caller.rateLimitHeaders, decision.headers)
  if (decision.allowed) return null
  if (method === 'tools/call') return ok(id, textResult(decision.message, true))
  return fail(id, -32029, decision.message, { error: 'rate_limited', retryAfterSec: decision.retryAfterSec, scope: decision.scope })
}

async function callTool(ctx: Ctx, caller: McpCaller, params: Record<string, unknown>) {
  const name = params.name
  if (typeof name !== 'string') throw fail(null, INVALID_PARAMS, 'Tool name is required')
  const tool = MCP_TOOLS.find((t) => t.name === name)
  if (!tool) throw fail(null, INVALID_PARAMS, 'Unknown tool: ' + name)
  if (tool.scope === 'write' && !canWrite(caller)) {
    return textResult('This API token is read-only, so "' + name + '" is not allowed. Create a token with the write scope.', true)
  }
  const rawArgs = params.arguments
  if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
    throw fail(null, INVALID_PARAMS, 'arguments must be an object')
  }
  try {
    const output = await tool.run(ctx, caller.actor, (rawArgs as Record<string, unknown>) ?? {})
    return textResult(output)
  } catch (err) {
    if (err instanceof PendingApprovalError) return textResult(err.proposal, false)
    return textResult(errorMessage(err), true)
  }
}

/** Handles one JSON-RPC message. Returns null for notifications (no response). */
export async function handleMcpMessage(ctx: Ctx, caller: McpCaller, message: unknown): Promise<JsonRpcResponse | null> {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return fail(null, INVALID_REQUEST, 'Invalid JSON-RPC message')
  const msg = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }
  const hasId = 'id' in msg && msg.id !== undefined
  const id: Id = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : null
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return hasId || !('result' in msg || 'error' in msg) ? fail(id, INVALID_REQUEST, 'Invalid JSON-RPC request') : null
  }
  const method = msg.method
  if (!hasId) return null // notification (e.g. notifications/initialized)
  const params = (msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {}) as Record<string, unknown>
  const throttled = enforceMcpRateLimit(ctx, caller, method, params, id)
  if (throttled) return throttled
  try {
    switch (method) {
      case 'initialize': {
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
        return ok(id, {
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_LATEST_PROTOCOL,
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: { name: 'waypoint', title: 'Woodstack', version: ctx.config.version },
          instructions:
            'Woodstack Human + Agent OS. Use list_boards, get_board, get_critical_path, get_workload, and list_agent_members to inspect work; use baselines, schedule repair, saved views, rules, intake forms, webhooks, and card/dependency write tools to plan and execute. Write tools require the write scope.',
        })
      }
      case 'ping':
        return ok(id, {})
      case 'tools/list':
        return ok(id, { tools: toolDescriptors(caller.scopes) })
      case 'tools/call':
        return ok(id, await callTool(ctx, caller, params))
      case 'resources/list':
        return ok(id, listResources(ctx, caller))
      case 'resources/templates/list':
        return ok(id, {
          resourceTemplates: [
            {
              uriTemplate: 'waypoint://board/{boardId}',
              name: 'board',
              title: 'Board snapshot',
              description: 'Full JSON snapshot of one board.',
              mimeType: 'application/json',
            },
          ],
        })
      case 'resources/read':
        return ok(id, readResource(ctx, caller, params.uri))
      default:
        return fail(id, METHOD_NOT_FOUND, 'Method not found: ' + method)
    }
  } catch (err) {
    if (err && typeof err === 'object' && 'error' in (err as object) && 'jsonrpc' in (err as object)) {
      return { ...(err as JsonRpcResponse), id }
    }
    return ok(id, textResult(errorMessage(err), true))
  }
}

export async function handleMcpPayload(
  ctx: Ctx,
  caller: McpCaller,
  payload: unknown,
): Promise<{ status: 200 | 202 | 400; body: JsonRpcResponse | JsonRpcResponse[] | null }> {
  if (Array.isArray(payload)) {
    if (payload.length === 0) return { status: 400, body: fail(null, INVALID_REQUEST, 'Empty batch') }
    const settled = await Promise.all(payload.map((m) => handleMcpMessage(ctx, caller, m)))
    const responses = settled.filter((r): r is JsonRpcResponse => r !== null)
    return responses.length ? { status: 200, body: responses } : { status: 202, body: null }
  }
  const response = await handleMcpMessage(ctx, caller, payload)
  return response ? { status: 200, body: response } : { status: 202, body: null }
}

export function parseError(): JsonRpcResponse {
  return fail(null, PARSE_ERROR, 'Parse error')
}
