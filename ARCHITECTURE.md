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

**Mention filter.** Set the optional `mentionedUserId` to a member id to deliver `mention.created` only when that member is mentioned. The member must be active and have access to the board. Board admins can list eligible members with `GET /api/boards/:id/webhooks/mention-members`; the webhook settings dialog uses this list, which leaves out members without board access and deactivated or suspended members. Other events and test deliveries are not filtered. Set `mentionedUserId` to `null` to receive all mentions again.
