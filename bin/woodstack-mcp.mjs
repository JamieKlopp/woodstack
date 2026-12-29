#!/usr/bin/env node
/**
 * Waypoint MCP stdio bridge.
 *
 * Speaks the Model Context Protocol over stdin/stdout (newline-delimited JSON-RPC) and forwards
 * each message to a Waypoint server's Streamable HTTP endpoint (POST <WAYPOINT_URL>/mcp).
 *
 * Environment:
 *   WAYPOINT_URL        Base URL of the Waypoint server, e.g. https://waypoint.example.com
 *   WAYPOINT_API_TOKEN  A scoped API token (wp_...) created in Waypoint under AI Connectors.
 */
import readline from 'node:readline'

const VERSION = '0.1.0'

const HELP = `woodstack-mcp ${VERSION}

MCP stdio bridge for a Woodstack server.

Usage:
  woodstack-mcp [--url <WAYPOINT_URL>] [--help] [--version]

Environment:
  WOODSTACK_URL        Base URL of your Woodstack server (required; WAYPOINT_URL also supported)
  WOODSTACK_API_TOKEN  Scoped API token starting with wp_ (required; WAYPOINT_API_TOKEN also supported)

Example MCP client config:
  {
    "mcpServers": {
      "woodstack": {
        "command": "npx",
        "args": ["-y", "woodstack-mcp"],
        "env": { "WAYPOINT_URL": "https://waypoint.example.com", "WAYPOINT_API_TOKEN": "wp_live_..." }
      }
    }
  }
`

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(HELP)
  process.exit(0)
}
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(VERSION + '\n')
  process.exit(0)
}

const urlFlag = args.indexOf('--url')
const baseUrl = (urlFlag >= 0 ? args[urlFlag + 1] : process.env.WOODSTACK_URL || process.env.WAYPOINT_URL || '').trim().replace(/\/+$/, '')
const token = (process.env.WOODSTACK_API_TOKEN || process.env.WAYPOINT_API_TOKEN || '').trim()

function log(message) {
  process.stderr.write('[woodstack-mcp] ' + message + '\n')
}

if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
  log('Set WAYPOINT_URL to your Waypoint server address, e.g. https://waypoint.example.com')
  process.exit(1)
}
if (!token) {
  log('Set WAYPOINT_API_TOKEN to an API token created in Waypoint under AI Connectors.')
  process.exit(1)
}

const endpoint = baseUrl + '/mcp'

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function errorFor(message, code, text) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.id === undefined || message.id === null) return null
  return { jsonrpc: '2.0', id: message.id, error: { code, message: text } }
}

async function forward(message) {
  let res
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer ' + token,
      },
      body: JSON.stringify(message),
    })
  } catch (err) {
    const reply = errorFor(message, -32000, 'Could not reach the Waypoint server at ' + baseUrl)
    if (reply) send(reply)
    else log('Could not reach ' + baseUrl + ': ' + (err && err.message ? err.message : err))
    return
  }
  if (res.status === 202 || res.status === 204) return
  const body = await res.text()
  if (res.status === 401 || res.status === 403) {
    const reply = errorFor(message, -32001, 'Waypoint rejected the API token (HTTP ' + res.status + '). Check WAYPOINT_API_TOKEN and its scopes.')
    if (reply) send(reply)
    return
  }
  if (!body.trim()) return
  const type = res.headers.get('content-type') || ''
  if (type.includes('text/event-stream')) {
    for (const line of body.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        const data = line.slice(5).trim()
        if (data) process.stdout.write(data + '\n')
      }
    }
    return
  }
  try {
    const parsed = JSON.parse(body)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.jsonrpc !== '2.0') {
      const reply = errorFor(message, -32000, 'Unexpected response from Waypoint (HTTP ' + res.status + ')')
      if (reply) send(reply)
      return
    }
    send(parsed)
  } catch {
    const reply = errorFor(message, -32000, 'Unexpected response from Waypoint (HTTP ' + res.status + ')')
    if (reply) send(reply)
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let pending = Promise.resolve()
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let message
  try {
    message = JSON.parse(trimmed)
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    return
  }
  // Keep responses in request order.
  pending = pending.then(() => forward(message)).catch((err) => log(String(err)))
})
rl.on('close', () => {
  pending.finally(() => process.exit(0))
})
