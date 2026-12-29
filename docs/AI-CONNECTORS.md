# AI Agent Connectors & Governance

Every Woodstack server ships with native, agent-first connectors and governance controls so AI agents can collaborate alongside humans safely:

- **Model Context Protocol (MCP)** over Streamable HTTP at `/mcp` (supporting protocol versions `2026-07-28`, `2025-06-18`, `2025-03-26`, and `2024-11-05`), plus a stdio bridge (`woodstack-mcp`; `bin/waypoint-mcp.mjs` remains as a compatibility shim) for local desktop agents.
- **42 Scoped MCP Tools** (20 read, 22 write) spanning boards, cards, Critical Path Method (CPM), Gantt baselines, schedule repair, workload, saved views, deterministic automation rules, intake forms, webhooks, first-class agent members, approval proposals, and the unified audit log.
- **OAuth 2.1 Self-Connect** (RFC 9728 + RFC 8414 discovery, RFC 7591 open Dynamic Client Registration with per-IP rate limiting and admin revocation, CSRF-protected web consent UI, mandatory PKCE `S256`, rotating refresh tokens with reuse detection, RFC 7009 revocation, and RFC 8707 `resource` audience binding).
- **First-Class Agent Members & Scoped API Tokens** (`wp_live_...`) with `read` or `read` + `write` scopes.
- **Agent Approval Gates (Control Plane)** enforced inside the core write layer so high-impact agent actions queue for one-click human Approve, Reject, or Undo with before/after diffs.
- **Unified Audit Log** recording every human and agent action, proposal, approval, rejection, and undo with dual attribution (agent identity + approving human).
- **OpenAPI 3.1** specification at `/api/openapi.json` and MCP discovery metadata at `/.well-known/mcp.json`.

These work with **Claude**, **ChatGPT**, **Cursor**, **Grok Bot**, **Gemini**, **Meta Muse**, and any MCP- or OpenAPI-capable agent.

---

## 1. Authentication Options

### Option A: OAuth 2.1 Self-Connect (Recommended for Claude, ChatGPT, and Cursor)

MCP clients that support OAuth 2.1 can connect to your Woodstack server automatically with no manual token pasting:

1. Point the MCP client at `https://your-woodstack.example.com/mcp`.
2. Unauthenticated requests to `POST /mcp` return `401` with `WWW-Authenticate: Bearer realm="woodstack", resource_metadata="https://your-woodstack.example.com/.well-known/oauth-protected-resource"`.
3. The client discovers the authorization server via `/.well-known/oauth-protected-resource` (RFC 9728) and `/.well-known/oauth-authorization-server` (RFC 8414).
4. The client self-registers via `POST /api/oauth/register` (RFC 7591 open Dynamic Client Registration, rate-limited per IP, accepting `https://` and loopback `http://127.0.0.1` / `http://localhost` redirect URIs for public PKCE clients).
5. The client opens `GET /api/oauth/authorize` in the user's browser with PKCE (`code_challenge_method=S256`) and `resource=https://your-woodstack.example.com/mcp` (RFC 8707).
6. If not signed in yet, Woodstack displays an inline sign-in form and returns right back to the CSRF-protected **OAuth Consent Page** showing the client name, redirect URI, target MCP resource, and requested scopes.
7. Clicking **Approve** redirects back with a single-use authorization code, which the client exchanges at `POST /api/oauth/token` for a resource-bound access token (`wo_live_...`, 24-hour TTL) and a rotating refresh token (`wr_live_...`, 30-day TTL).
8. Refreshing via `grant_type=refresh_token` rotates the refresh token; replaying an already-rotated refresh token automatically revokes the entire token family.
9. Clients can revoke tokens at `POST /api/oauth/revoke` (RFC 7009). Workspace admins can inspect all registered OAuth clients via `GET /api/admin/oauth/clients` and revoke any client (and all its tokens) via `DELETE /api/admin/oauth/clients/:clientId`.

### Option B: Scoped API / Agent Tokens (`wp_live_...`)

For headless scripts, CI bots, or dedicated **First-Class Agent Members**:

1. **Personal token:** Sign in to Woodstack, open the account menu (top right), choose **AI Connectors**, pick `read` or `read + write`, and create a token.
2. **First-Class Agent Member:** Workspace admins can create dedicated AI agent accounts (`member_type = 'agent'`) under **Admin → AI Agents** with owner attribution, provider/model metadata, per-agent approval policy, and scoped `wp_live_...` tokens. Agents cannot log in with a password and cannot approve, reject, or undo proposals.

| Scope | Allows |
| --- | --- |
| `read` | `GET`/`HEAD` REST requests, read-only MCP tools, and MCP resources |
| `read` + `write` | Everything `read` allows, plus write tools and REST mutations (subject to approval gates for agent members) |

Only a SHA-256 hash of each token is stored. API tokens cannot manage other tokens, passwords, sessions, SSO settings, agent accounts, or OAuth clients.

Send the token on every request:

```http
Authorization: Bearer wp_live_...
```

---

## 2. Endpoints

Replace `https://your-woodstack.example.com` with your server's public URL.

| Endpoint | Purpose |
| --- | --- |
| `POST /mcp` | MCP Streamable HTTP (JSON-RPC 2.0, `2026-07-28` + backward compatibility). Stateless (`GET`/`DELETE` return 405). |
| `GET /.well-known/mcp.json` | MCP discovery metadata: endpoint, protocol versions, auth, OpenAPI URL, and all 42 tools. |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 OAuth Protected Resource metadata (`resource`, `authorization_servers`, `scopes_supported`). |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 Authorization Server metadata (`authorization_endpoint`, `token_endpoint`, `registration_endpoint`, `revocation_endpoint`, `resource_indicators_supported`). |
| `POST /api/oauth/register` | RFC 7591 open Dynamic Client Registration (public PKCE clients, per-IP rate-limited). |
| `GET / POST /api/oauth/authorize` | HTML OAuth 2.1 web consent page (with inline sign-in & CSRF protection) and authorization code issuance. |
| `POST /api/oauth/token` | OAuth 2.1 token endpoint (`authorization_code` + PKCE `S256`, `refresh_token` rotation, RFC 8707 `resource` binding). |
| `POST /api/oauth/revoke` | RFC 7009 token revocation for access tokens (`wo_...`) and refresh token families (`wr_...`). |
| `GET /api/openapi.json` | OpenAPI 3.1 spec with `bearerAuth` security scheme. |

If hosted under a sub-path (`WAYPOINT_BASE_PATH`), prefix each path with it. Set `WAYPOINT_PUBLIC_URL` behind a reverse proxy so discovery metadata and RFC 8707 resource URIs advertise the canonical public origin.

---

## 3. MCP Tools (42 Total: 20 Read, 22 Write)

### Boards, Lists & Cards

| Tool | Scope | What it does |
| --- | --- | --- |
| `list_boards` | `read` | List boards visible to the caller with ids, titles, and summary counts |
| `get_board` | `read` | Full board snapshot: metadata, lists, cards, labels, members, and dependencies |
| `search_cards` | `read` | Search cards across titles, descriptions, comments, and checklists |
| `get_card` | `read` | Full card details: description, checklists, comments, attachments, assignees, labels, dates, progress, dependencies |
| `list_members` | `read` | List workspace members and their ids |
| `create_board` | `write` | Create a new board (`standard` or `blank` template) |
| `create_list` | `write` | Add a list (column) to a board |
| `create_card` | `write` | Create a card with optional description, dates, progress, milestone flag, labels, and assignees |
| `update_card` | `write` | Update a card's title, description, dates, progress, milestone flag, or archived state |
| `move_card` | `write` | Move a card to another list or reorder within its list (`targetListId`, or `listId` as an alias) |
| `bulk_move_cards` | `write` | Move several cards (`cardIds`) on a board to one list (`targetListId` or `listId`) in one transaction |
| `bulk_copy_cards` | `write` | Copy several cards (`cardIds`) on a board into one list (`targetListId` or `listId`) in one transaction |
| `archive_card` | `write` | Archive a card |
| `add_comment` | `write` | Add a comment to a card |
| `add_checklist_item` | `write` | Add an item to a card checklist |
| `toggle_checklist_item` | `write` | Check, uncheck, or toggle a checklist item |

### Timeline, Gantt CPM, Baselines & Schedule Repair

| Tool | Scope | What it does |
| --- | --- | --- |
| `list_dependencies` | `read` | List FS, SS, FF, and SF task dependencies (with lag days) on a board |
| `add_dependency` | `write` | Link two cards on a board with an FS/SS/FF/SF dependency |
| `remove_dependency` | `write` | Remove a task dependency by id |
| `get_critical_path` | `read` | Run deterministic Critical Path Method (CPM): critical task ids, total duration, driving chain, per-task float/slack |
| `list_baselines` | `read` | List saved Gantt baseline snapshots for a board |
| `create_baseline` | `write` | Snapshot the current board schedule as a named Gantt baseline |
| `compare_baseline` | `read` | Compare current board dates against a saved baseline for per-card slip/variance in days |
| `propose_schedule_repair` | `read` | Run deterministic Schedule Repair analysis and return concrete repair options |
| `get_workload` | `read` | Compute weekly per-assignee task load and capacity overload status |

### Views, Automation Rules, Intake Forms & Webhooks

| Tool | Scope | What it does |
| --- | --- | --- |
| `list_saved_views` | `read` | List saved filtered views on a board |
| `create_saved_view` | `write` | Create a named saved view on a board |
| `list_rules` | `read` | List deterministic automation rules on a board |
| `create_rule_from_prompt` | `write` | Parse a plain-English automation prompt into a deterministic rule and optionally save it |
| `get_intake_form` | `read` | Get a board's public intake form configuration and URL path (board admin) |
| `configure_intake_form` | `write` | Enable, disable, or update a board's public intake form (board admin) |
| `list_webhooks` | `read` | List outbound webhooks and recent delivery status (board admin) |
| `create_webhook` | `write` | Create an SSRF-validated outbound webhook on a board (board admin) (optional `secret` of 8 to 200 characters, stored encrypted while awaiting approval; optional `signatureFormat`: `woodstack` or `stripe`; optional `assignedUserId` or equivalent `mentionedUserId` to filter mentions and assignment events to one member; supports `card.assigned` and `card.unassigned`). See [Outbound board webhooks](../ARCHITECTURE.md#outbound-board-webhooks) |

### First-Class Agents, Approval Gates & Audit Log

| Tool | Scope | What it does |
| --- | --- | --- |
| `list_agent_members` | `read` | List workspace AI agent members, roles, capabilities, and owner metadata |
| `assign_agent_to_card` | `write` | Assign an AI agent (or human member) to a card with proper actor attribution |
| `list_proposals` | `read` | List pending, approved, rejected, or undone approval proposals for a board or calling agent |
| `get_proposal` | `read` | Inspect live status, before/after diff, decision note, and approving/rejecting human for a proposal |
| `get_approval_policy` | `read` | Inspect effective approval gates at the workspace, board, and calling-agent level |
| `list_audit_log` | `read` | Query the unified workspace/board audit log (filter by `actorType`, `memberId`, `actionType`, `boardId`, or search text) |

### Live Active-Work Presence (Machine-Speed Gantt)

| Tool | Scope | Purpose |
| --- | --- | --- |
| `start_card_work` | `write` | Start reporting live active work on a card (`card_id`, `action_text`, optional `ttl_seconds`) so Gantt bars animate in real time (never blocked by approval gates) |
| `update_card_work` | `write` | Update the live action string and refresh the staleness heartbeat for an active-work session |
| `stop_card_work` | `write` | Clear the calling actor's active-work session on a card |

---

## 4. Agent Approval Gates & Unified Audit Log

Approval gates are enforced **inside Woodstack's core write services**, so every REST endpoint and MCP tool obeys the same governance policy without bypasses.

### Policy Modes

- **Workspace default gates** (`GET/PUT /api/admin/approval-policy`): toggles for `schedule_shift`, `move_done_blocked`, `delete_card`, and `bulk_update` (all enabled by default).
- **Board overrides** (`GET/PUT /api/boards/:id/approval-policy`): `inherit` workspace defaults or set `custom` gates per board.
- **Per-agent overrides**: `inherit`, `custom`, `all_writes` (gate every write by that agent), or `trusted` (skip approval gates for a verified agent).

### Gated Operations

When a gated agent attempts a high-impact write via REST or MCP, Woodstack does **not** mutate board state. Instead, it stores a pending proposal with a before/after diff and returns HTTP `202` (REST) or structured JSON (MCP) with `pending_approval: true`, `proposal_id`, `action_type`, and `diff`. Covered paths include:

- Card date/milestone/parent shifts (`schedule_shift`) and marking/unmarking completion
- Moving cards **into or out of** Done or Blocked lists (`move_done_blocked`)
- Card archive/delete, bulk card updates, and `POST /api/lists/:id/archive-cards`
- Applying multi-card AI plans (`POST /api/boards/:id/ai-plan/apply`)
- List archive/delete and board archive/delete
- Creating, updating, or deleting outbound webhooks and automation rules
- Timeline dependency mutations and bulk schedule-repair apply

### Human Review, Undo & Dual Attribution

- Pending proposals appear in the board **Approvals** drawer where a human member can **Approve**, **Reject**, or **Undo** in one click.
- Agents receive `403 Forbidden` if they attempt to approve, reject, or undo any proposal.
- When a human approves an agent's proposal, both the **card activity feed** (`<Agent> (approved by <Human>)`) and the **Unified Audit Log** (`/api/audit-log` and `list_audit_log`) record both the proposing agent and the approving human.

---

## 5. Client Setup Examples

### Claude Desktop, Claude Code, and Cursor

**OAuth 2.1 (recommended):** Add your Woodstack MCP URL (`https://your-woodstack.example.com/mcp`) as a remote MCP server in Claude, ChatGPT, or Cursor and complete the browser consent prompt.

**Claude Code (Bearer token):**

```bash
claude mcp add --transport http woodstack https://your-woodstack.example.com/mcp \
  --header "Authorization: Bearer wp_live_..."
```

**Cursor (`~/.cursor/mcp.json`):**

```json
{
  "mcpServers": {
    "woodstack": {
      "url": "https://your-woodstack.example.com/mcp",
      "headers": { "Authorization": "Bearer wp_live_..." }
    }
  }
}
```

**Local stdio bridge (for stdio-only clients):**

```json
{
  "mcpServers": {
    "woodstack": {
      "command": "node",
      "args": ["/path/to/woodstack/bin/woodstack-mcp.mjs"],
      "env": {
        "WAYPOINT_URL": "https://your-woodstack.example.com",
        "WAYPOINT_API_TOKEN": "wp_live_..."
      }
    }
  }
}
```

### Grok Bot, Gemini, Meta Muse, ChatGPT, Zapier, Make & n8n

- **Remote MCP:** `https://your-woodstack.example.com/mcp` with OAuth 2.1 or `Authorization: Bearer wp_live_...`
- **OpenAPI 3.1:** Import `https://your-woodstack.example.com/api/openapi.json` with Bearer authentication

### Quick curl test

```bash
curl -s https://your-woodstack.example.com/mcp \
  -H "Authorization: Bearer wp_live_..." \
  -H "Content-Type: application/json" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

---

## 6. Bring Your Own AI (BYOAI)

Woodstack supports BYOAI in two ways, with zero per-agent fees and zero AI credit meters:

1. **Agent-driven (sections 1 to 5).** Connect Claude, ChatGPT, Cursor, Grok Bot, Gemini, or Meta Muse via MCP or OpenAPI using your existing AI subscription.
2. **In-app AI Project Builder.** Workspace admins can configure a direct provider under **AI Connectors → BYOAI Provider**:

| Provider | Default model | API key | Endpoint |
| --- | --- | --- | --- |
| Google Gemini (`gemini`) | `gemini-2.5-flash` | required (`x-goog-api-key`) | `https://generativelanguage.googleapis.com/v1beta` |
| OpenAI (`openai`) | `gpt-4o-mini` | required | `https://api.openai.com/v1` |
| Anthropic (`anthropic`) | `claude-sonnet-4-5` | required | `https://api.anthropic.com/v1` |
| xAI Grok (`xai`) | `grok-3-mini` | required | `https://api.x.ai/v1` |
| Ollama / OpenAI-compatible (`ollama`) | `llama3.2` | optional | default `http://127.0.0.1:11434/v1` |
| Custom webhook (`webhook`) | n/a | n/a | `WAYPOINT_AI_WEBHOOK_URL` |
| Off (`none`) | n/a | n/a | n/a |

API keys are encrypted at rest with AES-256-GCM (derived from `WAYPOINT_ENCRYPTION_KEY` or `WAYPOINT_SESSION_SECRET`) and are never returned by any endpoint. Only workspace admins on a signed-in session may view or update `/api/ai/settings`.

## Board- and workspace-scoped tokens

Agent API tokens (`wp_live_...`) and OAuth 2.1 access tokens (`wo_live_...`) can be limited to specific boards.

- Mint with `allowedBoardIds: ["bd_..."]` (and optionally `workspaceScope: "boards"`) on `POST /api/admin/agents/:id/tokens` or `POST /api/tokens`, or include `board:<boardId>` scope strings in `scopes`.
- OAuth clients can request `board:<boardId>`, `boards:read`, or `boards:write` in the `scope` parameter. The consent screen lets the approving human keep "All boards" or pick specific boards. The board limit is carried through the authorization code, access token, and rotating refresh tokens.
- A board-limited token can read and act on its allowed boards and their lists, cards, comments, and checklists. Any other board returns `403 Forbidden` over REST and an MCP tool error (`isError: true`). Board lists, search, My Work, Control Tower, proposals, the audit log, and live events only include allowed boards.
- Board-limited tokens cannot perform workspace-wide changes such as creating or copying boards, imports, or admin changes (`403`).
- Tokens without a board limit behave exactly as before (all boards the member can access).

## Default approval gates cover every agent write

When all four default gates (`schedule_shift`, `move_done_blocked`, `delete_card`, `bulk_update`) are enabled, every agent write pauses for human approval, including moves to any list (for example To Do to WIP), title-only or description edits, card creation and copies, checklist, label, and assignee changes, list and label edits, and bulk move/copy. Read-only tools, `add_comment`, and live active-work telemetry (`start_card_work`, `update_card_work`, `stop_card_work`) are not gated. Agents set to `trusted` are never gated. If an admin turns any default gate off, only the remaining enabled categories gate writes, unless the agent is set to `all_writes`.

## Bulk move and copy

- REST: `POST /api/boards/:boardId/cards/bulk-move` and `POST /api/boards/:boardId/cards/bulk-copy` with `{ "cardIds": [...], "targetListId": "...", "index": 0 }`.
- MCP: `bulk_move_cards` and `bulk_copy_cards`.
- UI: tick the checkbox on Kanban cards or table rows, then use the floating bar (**Move to list…**, **Copy to list…**, **Clear selection**).
- Each bulk operation runs in one transaction, writes a `cards.bulk_moved` / `cards.bulk_copied` audit entry, and broadcasts board updates. Agent bulk operations queue one proposal that can be approved and undone.

## Rate limits

A workspace can connect unlimited AI agents; only throughput is limited. Agent tokens get 120 requests/min (burst 60) and 60 writes/min, all agents together get 1,200 requests/min and 600 writes/min per workspace, and bulk move/copy takes up to 100 cards per call. Over the limit, REST returns `429` with `Retry-After`, and MCP returns an `isError` tool result or JSON-RPC error `-32029` with a retry hint. See [RATE-LIMITS.md](RATE-LIMITS.md) for every default, header, and self-host override.
