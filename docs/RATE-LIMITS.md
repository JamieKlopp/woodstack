# Woodstack API and MCP rate limits

Woodstack lets a workspace connect as many AI agents as it wants. There is no cap on the number of agents or tokens. What is limited is throughput: how many requests agents, sessions, and the workspace as a whole can make per minute. These limits keep one runaway loop from slowing everyone else down, and they are the technical limits behind the fair-use terms.

Rate limits are on by default. They apply to the REST API (`/api/...`) and the MCP server (`POST /mcp`) through one shared limiter, so a token's REST and MCP calls count toward the same buckets.

## Defaults

| Scope | Limit | Default |
| --- | --- | --- |
| Per agent token (REST + MCP combined) | Sustained requests | 120 per minute |
| Per agent token | Burst (bucket capacity) | 60 requests |
| Per agent token | Sustained writes (non-GET REST calls and MCP write tools) | 60 per minute |
| Per agent token | Write burst | 100 writes (so one maximum bulk call fits) |
| Per human session | Requests | 300 per minute |
| Per workspace (all agents combined) | Requests | 1,200 per minute |
| Per workspace (all agents combined) | Writes | 600 per minute |
| Bulk move / bulk copy | Cards per call | 100 (more returns 400) |
| Live update streams (SSE, `GET /api/events`) | Open at once per token or session | 10 |
| Live update streams (SSE) | Open at once per workspace | 200 |
| Outbound webhooks | Per board | 25 (the 26th returns 409 `webhook_limit_reached`) |

Notes:

- An "agent token" is a scoped API/agent token (`wp_...`) or an OAuth 2.1 access token (`wo_...`). OAuth tokens are keyed by their refresh-token family, so refreshing an access token does not reset the bucket.
- Each request costs 1 from the request buckets. A write also costs from the write buckets. A bulk move or bulk copy costs 1 request but one write per card.
- Human sessions have their own 300 per minute limit and do not count toward the agents' workspace ceiling.
- Stream slots are released as soon as the client disconnects.
- Not limited: `/healthz`, static app files, and discovery metadata (`/.well-known/*`, `/api/openapi.json`). The existing limits for sign-in, OAuth client registration, public intake forms, and the AI Project Builder cooldown still apply unchanged.

Limits use token buckets: each bucket refills steadily at its per-minute rate up to its burst capacity.

## Response headers

Every limited response, successful or not, carries:

- `RateLimit-Limit`: the per-minute limit of the bucket closest to being exhausted.
- `RateLimit-Remaining`: how many requests that bucket can still take right now.
- `RateLimit-Reset`: seconds until that bucket is full again.

## When you go over the limit

### REST

HTTP `429 Too Many Requests` with a `Retry-After` header (seconds):

```json
{
  "error": "rate_limited",
  "message": "Rate limited: retry in 3 s (scope: workspace)",
  "retryAfterSec": 3,
  "scope": "workspace"
}
```

`scope` is `token`, `session`, or `workspace`.

### MCP

- A `tools/call` over the limit returns a normal tool result with `isError: true` and text such as `Rate limited: retry in 3 s (scope: workspace)`.
- Other JSON-RPC requests (`initialize`, `ping`, `tools/list`, `resources/*`) over the limit return a JSON-RPC error with code `-32029`, the same message, and `data: { error: "rate_limited", retryAfterSec, scope }`.
- In a JSON-RPC batch, each message is counted separately.

## Retry guidance

- Wait at least `Retry-After` / `retryAfterSec` seconds before retrying. Add a little random jitter if several agents run together.
- Use exponential backoff if you are throttled again.
- Do not retry in a tight loop. Throttled calls are recorded in the audit log as `rate_limit.throttled` (at most one entry per caller per scope per minute).
- If `scope` is `workspace`, all agents in the workspace share the ceiling. Spread heavy jobs out over time or batch changes with bulk move/copy.
- Prefer bulk move/copy (up to 100 cards) over many single-card calls, but remember each card counts as one write.

## Admin overrides

Workspace admins can change any of these limits for their workspace in the Admin Console under **API & Agent Rate Limits**, or with the API:

- `GET /api/admin/rate-limits` returns `enabled`, `defaults`, `overrides`, and `effective`.
- `PUT /api/admin/rate-limits` with `{ "overrides": { "workspacePerMinute": 2000, "tokenBurst": null } }`. A number sets an override; `null` returns that setting to the server default.

Override keys: `tokenPerMinute`, `tokenBurst`, `tokenWritesPerMinute`, `tokenWriteBurst`, `sessionPerMinute`, `workspacePerMinute`, `workspaceWritesPerMinute`, `bulkMaxCards`, `ssePerToken`, `ssePerWorkspace`, `webhooksPerBoard`.

Overrides are saved in the database and take effect without a restart. Only human workspace admins can change them; agent tokens cannot.

## Self-host settings

Set these environment variables (the older `WAYPOINT_RATE_*` names also work):

| Variable | Default |
| --- | --- |
| `WOODSTACK_RATE_LIMITS` | `on` (`off` disables all limits on this page) |
| `WOODSTACK_RATE_TOKEN_PER_MIN` | 120 |
| `WOODSTACK_RATE_TOKEN_BURST` | 60 |
| `WOODSTACK_RATE_TOKEN_WRITES_PER_MIN` | 60 |
| `WOODSTACK_RATE_TOKEN_WRITE_BURST` | 100 |
| `WOODSTACK_RATE_SESSION_PER_MIN` | 300 |
| `WOODSTACK_RATE_WORKSPACE_PER_MIN` | 1200 |
| `WOODSTACK_RATE_WORKSPACE_WRITES_PER_MIN` | 600 |
| `WOODSTACK_RATE_BULK_MAX_CARDS` | 100 |
| `WOODSTACK_RATE_SSE_PER_TOKEN` | 10 |
| `WOODSTACK_RATE_SSE_PER_WORKSPACE` | 200 |
| `WOODSTACK_RATE_WEBHOOKS_PER_BOARD` | 25 |

Environment values are the server defaults; admin overrides in the database take precedence over them.

Buckets are kept in memory on a single server and idle buckets are pruned, which fits the standard single-node deployment. The bucket store sits behind an interface so a shared store can be added for multi-node deployments later.
