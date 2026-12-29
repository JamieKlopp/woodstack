# Architecture

Woodstack is one Node.js process.

- `src/server`: Hono HTTP server, SQLite storage (`node:sqlite`), authentication, and services for boards, cards, timelines, invites, feedback, and webhooks.
- `src/client`: React and Vite single-page app.
- `src/shared`: types and logic shared by server and client, including scheduling, dependencies, palettes, and branding.
- `dist/server.mjs`: bundled server. `dist/public`: built client.

Data lives in `WOODSTACK_DATA_DIR` (default `./data`): `waypoint.db` plus uploaded files. Schema changes are ordered migrations in `src/server/db/schema.ts`.

Live updates use server-sent events.

## Instance branding and theme packs

The core ships a neutral Woodstack look. A deployment can rebrand it without changing core code.

1. The Woodstack mark and wordmark are always shown and cannot be renamed or replaced. `WOODSTACK_INSTANCE_LABEL` adds an enterprise installation label beside them; a custom `WOODSTACK_APP_NAME` is treated as that label for backward compatibility. Workspace admins can override the label and upload an enterprise logo in Admin Console > Branding (`PATCH /api/admin/branding`, `POST`/`DELETE /api/admin/branding/logo`). See docs/BRAND.md.
2. `WOODSTACK_APP_TAGLINE` sets the short description.
3. `WOODSTACK_THEME_PACK` points to a JSON file. Files it references must sit in the same directory or below it, and are served at `/branding/<file>`.

Environment variables override the same fields in the pack (except the core name, which is fixed). Legacy `WAYPOINT_*` environment variable names remain supported as fallbacks.

The browser reads the resolved branding from `GET /api/branding` before it renders. The server injects the app name, theme color, root tokens, and pack stylesheet into `index.html`, and builds `/manifest.webmanifest` from the branding.

### Theme pack format

```json
{
  "appName": "Example Team Boards",
  "tagline": "Optional tagline",
  "defaultThemeName": "Example Default",
  "logo": "logo.svg",
  "logoStacked": "logo-stacked.svg",
  "favicon": "favicon.svg",
  "css": "theme.css",
  "themeColor": "#1f2937",
  "backgroundColor": "#f3f4f6",
  "rootTokens": { "--brand-yellow": "#0f766e", "--on-accent": "#ffffff" },
  "boardColors": { "teal": { "name": "Teal", "hex": "#0f766e" } },
  "labelColors": { "yellow": { "name": "Yellow", "hex": "#d9a514" } },
  "listSwatchNames": { "#0f766e": "Teal" },
  "surfaceSwatches": ["#0f766e", "#d1fae5", "#ffffff"],
  "defaultTheme": {
    "name": "Example Default",
    "preview": { "bg": "#f3f4f6", "list": "#e5e7eb", "card": "#ffffff", "accent": "#0f766e" },
    "tokens": { }
  },
  "themes": [
    {
      "key": "brand",
      "name": "Example Brand",
      "mood": "Brand",
      "canvas": "#d1fae5",
      "fallbackCanvas": null,
      "tileBar": "linear-gradient(90deg, #0f766e, #d1fae5)",
      "preview": { "bg": "#d1fae5", "list": "#ecfdf5", "card": "#ffffff", "accent": "#0f766e" }
    }
  ],
  "backgroundSwatches": [{ "name": "Mint", "hex": "#d1fae5", "code": "optional" }],
  "backgroundSwatchesLabel": "Brand backgrounds"
}
```

- `themes[].key` becomes a board theme. The board page gets the class `theme-<key>` and `data-theme="<key>"`, so `theme.css` can style it.
- `canvas` is stored as the board background when that theme is picked.
- `fallbackCanvas` is painted only when the board has no background of its own.
- `tokens` is an optional full set of custom-theme tokens, offered as a preset in the theme designer.
- `surfaceSwatches` optionally replaces the built-in swatches offered for list colors, board backgrounds, and color covers.
- `--brand-yellow` is the accent token name used by the default stylesheet. Override it to change the accent.

See `examples/theme-pack`.

## Webhooks

AI, feedback, and sync webhooks are optional and off unless their URL and secret are set. The AI runner contract is described in the README.

### Outbound board webhooks

Board admins manage outbound webhooks with `POST /api/boards/:id/webhooks`, `GET /api/boards/:id/webhooks`, `PATCH /api/boards/:id/webhooks/:webhookId`, and `DELETE /api/boards/:id/webhooks/:webhookId`, or in the board's Outbound Webhooks dialog. MCP clients can use `create_webhook` and `list_webhooks`.

```json
{
  "name": "Card events",
  "url": "https://hooks.example.com/woodstack",
  "preset": "generic",
  "events": ["card.created", "card.moved"],
  "signatureFormat": "stripe"
}
```

**Signing secret.** The create response contains the signing `secret`, which is not returned again by later requests. If the optional `secret` request field is omitted, Woodstack generates one (`whsec_` followed by 48 hex characters). A caller may supply its own `secret` through REST or the MCP `create_webhook` tool. It must be text of 8 to 200 characters (measured as JavaScript string length) and is used exactly as supplied. Internal spaces are allowed. Empty strings, whitespace-only strings, leading or trailing whitespace, `null`, other non-text values, and secrets that are too short or too long are rejected with REST 400 or an MCP error, before any webhook or approval proposal is created. Woodstack does not replace, trim, or truncate a supplied secret. Only an omitted `secret` generates one. The secret is stored encrypted. A signing secret cannot be changed with PATCH; create a new webhook to use a different secret.

**Webhook approval.** When an agent's webhook request needs approval, a supplied secret is stored with AES-256-GCM in a separate table, `agent_proposal_secrets` (Migration 31). The readable proposal only records `customSecret: true`, which board viewers can see. Approval uses the original secret. The separate copy is deleted when the proposal is approved, rejected, or deleted. If that copy is missing or cannot be decrypted, approval fails with 409 and the proposal should be rejected and submitted again. Migration 31 moves valid secrets from existing pending proposals into encrypted storage, marks pending proposals with invalid old secrets so that approving them fails, and removes secrets from resolved proposals and related audit, undo, automation rule, and saved view records. Secrets that were exposed before the upgrade may already have been read; replace those webhooks if that matters. Automation rule conditions and actions, and saved view filters, reject unsupported credential fields such as `secret`, `password`, `apiKey`, and `token`.

**Signatures.** Every delivery, including test deliveries, is signed.

- `signatureFormat: "woodstack"` (default for existing and new webhooks) sends `x-woodstack-timestamp` (ISO 8601) and `x-woodstack-signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>">`.
- `signatureFormat: "stripe"` sends the same headers and adds a Stripe-style signature:

  `x-woodstack-stripe-signature: t=<unix seconds>,v1=<lowercase hex HMAC-SHA256 of "<t>.<raw body>">`

  The HMAC key is the UTF-8 bytes of the entire secret, including any `whsec_` prefix. Do not strip or decode it. Each delivery attempt gets a fresh timestamp.

Other values of `signatureFormat` are rejected with 400.

To verify a Stripe-style delivery in Node.js, read the raw request body before parsing JSON:

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

export function verifyWoodstackWebhook(rawBody, header, secret, toleranceSec = 300) {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '')
  if (!match) return false
  const [, t, v1] = match
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSec) return false
  const expected = createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(t + '.')
    .update(rawBody) // Buffer containing the exact bytes received
    .digest()
  return timingSafeEqual(expected, Buffer.from(v1, 'hex'))
}
```

**Person filter for mentions and assignments.** Set the optional `assignedUserId` to a member id to deliver `card.assigned` and `card.unassigned` only for that person or AI agent. `assignedUserId` and the existing `mentionedUserId` are two names for the same stored filter. If both are supplied, they must match. Responses return both fields with the same value. The filter applies to `mention.created`, `card.assigned`, and `card.unassigned`, so an existing filtered mention webhook that later subscribes to assignment events is also limited to that person. Other events and test deliveries are not filtered.

The member must be active and able to view the board when the webhook is created or changed, and again when an approval proposal is approved. Immediately before delivery, Woodstack checks again that the filtered member is still active, not suspended, and able to view the board; otherwise the delivery is skipped. Board admins can list eligible members with `GET /api/boards/:id/webhooks/mention-members`; the webhook settings dialog uses this list. Set either field to `null` to clear the filter.

### Card assignment events

Subscribe explicitly to `card.assigned` and/or `card.unassigned`. Each event describes one assignee.

```json
{
  "name": "Wake Work Bot",
  "url": "https://hooks.example.com/woodstack",
  "preset": "generic",
  "events": ["card.assigned", "card.unassigned"],
  "assignedUserId": "ag_example"
}
```

```json
{
  "event": "card.assigned",
  "boardId": "bd_example",
  "timestamp": "2026-12-29T23:00:00.000Z",
  "data": {
    "cardId": "cd_example",
    "cardNumber": 4,
    "title": "Prepare release",
    "listId": "ls_example",
    "card": {
      "id": "cd_example",
      "number": 4,
      "title": "Prepare release",
      "boardId": "bd_example",
      "listId": "ls_example"
    },
    "assignee": { "id": "ag_example", "name": "Work Bot", "isAgent": true },
    "actor": { "id": "mb_example", "name": "Avery Admin", "isAgent": false }
  }
}
```

`card.unassigned` uses the same payload with its own event name. The actor is the person who made the change. For an approved proposal or its undo, the actor is the person who approved or undid it, as with other card webhooks. The payload does not include email addresses or card descriptions. Slack and Teams webhooks receive a text summary.

Events are sent only for an actual change, once per assignee, after the transaction commits. A rolled-back transaction sends nothing. These events cover:
- Assigning and removing assignees through REST, the web app (including the timeline assignee control), and MCP assignment.
- Creating cards with assignees, creating timeline tasks with assignees, and applying AI plans that create such tasks.
- Creating a card from a template.
- Copying an individual card, including each card in a selected set of cards. The event goes to the destination board.
- Automation rules that assign a member.
- Approved proposals and undo operations that add or remove an assignee, including restoring a deleted card with its active assignees.

**Excluded to avoid flooding receivers.** Bulk imports from other tools and whole-board copies, including boards created from board templates, store assignments without sending assignment events. These operations create a new board; read that board after it is created if an integration needs its initial assignments. Later assignment changes on that board send events normally.

**Other exclusions.** Changing board visibility, adding or removing board members, moving a card between boards, deactivating a member, and restoring access do not send assignment events. Removing an inactive assignee sends nothing, and restoring a stored inactive assignment sends nothing. If an assignee becomes inactive before delivery, the pending assignment event is skipped. Undoing a legacy board-member removal, which may restore assignments, is treated as restoring access and sends nothing. Checklist item assignments are separate from card assignments. Archiving or deleting a card, permanently deleting a workspace user, and undoing an import do not send these events. Saving a template does not send these events.

Webhooks store an explicit list of event names; there is no wildcard subscription. Existing webhooks that selected every previously available event do not receive `card.assigned` or `card.unassigned` until those events are added. MCP's default events are unchanged. New filters reuse the existing `mentioned_user_id` column and require no database migration.
