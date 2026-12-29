# Woodstack

Woodstack is a self-hosted project management platform by **Klopp US LLC** (https://woodstack.ai). It combines Kanban boards with Timeline and Gantt views, task dependencies, native AI agent connectors, and an AI project builder. It runs as one Node.js server with a SQLite database, so it works on a laptop, a small server, a container host, or an internal network.

## Features

- Kanban boards with lists, cards, labels, checklists, comments and threaded replies, attachments, and card covers
- Timeline and Gantt views with start and due dates, milestones, progress, and finish-to-start, start-to-start, finish-to-finish, and start-to-finish dependencies
- Undo and redo on the Timeline and Gantt views
- Spreadsheet-style columns you can drag to resize, plus collapsible columns and in-cell assignee dropdowns
- AI Project Builder with BYOAI providers (Google Gemini, OpenAI, Anthropic, xAI, Ollama / OpenAI-compatible, or custom webhook)
- Native AI Agent Connectors: built-in MCP server, OpenAPI 3.1 spec, and scoped, expiring API tokens
- Multi-user accounts, role-based access control (RBAC), and one-time invite links
- Live updates over server-sent events, so open tabs refresh when someone else changes a board
- Board themes, custom theme designer, backgrounds, and an optional instance theme pack
- Feedback button, activity feed, search, calendar, board import, optional Jira sync, and read-only Miro embeds
- Installable web app (PWA) plus Capacitor iOS and Android apps

## Quick start with Container Image (GHCR)

```bash
docker pull ghcr.io/jamieklopp/woodstack:latest
docker run -d \
  --name woodstack \
  -p 3000:3000 \
  -e WOODSTACK_PASSWORD='choose-a-long-password' \
  -e WOODSTACK_ENCRYPTION_KEY='choose-a-long-encryption-key' \
  -v woodstack-data:/data \
  ghcr.io/jamieklopp/woodstack:latest
```

## Quick start with Docker Compose

```bash
git clone https://github.com/JamieKlopp/woodstack.git
cd woodstack
WOODSTACK_PASSWORD='choose-a-long-password' docker compose up --build
```

Open http://localhost:3000 and sign in with that password. Data is stored in the `woodstack-data` volume.

## Quick start with Node.js 22

Requires Node.js 22.13 or newer.

```bash
npm ci
npm run build
WOODSTACK_PASSWORD='choose-a-long-password' npm start
```

For development with live reload:

```bash
npm run dev
```

`npm run seed` creates the generic "Product Launch Demo" board when the workspace has no people yet. Set `WOODSTACK_SEED=none` to start empty.

## Environment variables

Every `WOODSTACK_*` variable also accepts its legacy `WAYPOINT_*` equivalent for backward compatibility (`WOODSTACK_*` takes precedence when both are set).

| Variable | Default | Purpose |
| --- | --- | --- |
| `WOODSTACK_PASSWORD` | none | Shared site password. Required in password mode unless `WOODSTACK_PASSWORD_HASH` is set. |
| `WOODSTACK_PASSWORD_HASH` | none | Password hash from `npm run hash-password`. |
| `WOODSTACK_HOST` | `0.0.0.0` | Listen address. |
| `WOODSTACK_PORT` | `3000` | Listen port. |
| `WOODSTACK_DATA_DIR` | `./data` | Directory for the SQLite database and uploads. |
| `WOODSTACK_SEED` | `sample` | `sample` seeds the demo board on an empty workspace; `none` skips it. |
| `WOODSTACK_WORKSPACE_NAME` | `Woodstack Workspace` | Workspace name stored on first start. |
| `WOODSTACK_APP_NAME` | `Woodstack` | Legacy name setting. A custom value (other than `Woodstack` or `Waypoint`) is shown as the installation label beside the Woodstack brand; it never replaces Woodstack. |
| `WOODSTACK_INSTANCE_LABEL` | unset | Enterprise installation label shown beside the Woodstack logo and name. A workspace admin can override it in Admin Console > Branding. |
| `WOODSTACK_APP_TAGLINE` | short Woodstack description | Tagline shown in the manifest and available to the UI. |
| `WOODSTACK_THEME_PACK` | unset | Path to a theme pack JSON file for instance branding. |
| `WOODSTACK_AUTH_MODE` | `password` | `password`, or `header` behind a trusted reverse proxy. |
| `WOODSTACK_BASE_PATH` | `/` | Serve under a sub-path. |
| `WOODSTACK_PUBLIC_URL` | unset | Public address of this server, advertised in the OpenAPI spec and MCP discovery metadata. |
| `WOODSTACK_AI_WEBHOOK_URL` / `WOODSTACK_AI_WEBHOOK_SECRET` | unset | AI Project Builder webhook. Off unless both are set. |
| `WOODSTACK_AI_PROVIDER`, `WOODSTACK_AI_API_KEY`, `WOODSTACK_AI_MODEL`, `WOODSTACK_AI_BASE_URL` | unset | BYOAI provider for the AI Project Builder, used when no settings are saved in the UI. |
| `WOODSTACK_ENCRYPTION_KEY` | unset | Per-instance secret used to encrypt saved AI provider API keys and OIDC SSO client secrets at rest (AES-256-GCM; falls back to `WOODSTACK_SESSION_SECRET`). |
| `WOODSTACK_SSO_ENABLED` | `false` | Commercial Enterprise feature gate for native OIDC SSO (Okta, Microsoft Entra ID, Google Workspace). See [docs/SSO-ARCHITECTURE.md](docs/SSO-ARCHITECTURE.md). |
| `WOODSTACK_FEEDBACK_WEBHOOK_URL` / `WOODSTACK_FEEDBACK_WEBHOOK_SECRET` | unset | Called when feedback is submitted. Off unless both are set. |
| `WOODSTACK_SYNC_WEBHOOK_URL` / `WOODSTACK_SYNC_WEBHOOK_SECRET` | unset | Called when a Miro sync is requested. Off unless both are set. |
| `WOODSTACK_SYNC_BOARD_IDS` | unset | Comma-separated board ids that offer on-demand Miro sync. |
| `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` | unset | Optional Jira integration. |

See `.env.example` for the full list.

## Security posture

Woodstack is designed for strong enterprise security in both self-hosted and isolated single-tenant deployments:

- **Tenant isolation:** Each deployment runs with its own isolated SQLite database, upload store, and process boundary.
- **Role-based access control (RBAC):** Workspace admin, board admin, member, and viewer roles enforce least-privilege access across UI, REST API, and MCP tools.
- **Per-tenant encryption keys:** Saved AI provider secrets are encrypted at rest with AES-256-GCM using each deployment's `WOODSTACK_ENCRYPTION_KEY`.
- **Scoped, expiring API & MCP tokens:** Connectors authenticate with revocable, least-privilege tokens (`read` / `write` scopes and optional expiration) that cannot modify passwords, sessions, or admin AI settings.
- **Auditability & hardened endpoints:** Activity feeds record workspace changes (with tamper-evident immutable audit logging on the enterprise roadmap), and internal webhook callbacks accept only direct loopback requests with HMAC-SHA256 signatures.

Card assignments never grant or raise board access. See [card assignments and board access](docs/CARD-ASSIGNMENTS.md) for details and for reviewing memberships created by earlier versions.

See [SECURITY.md](SECURITY.md) for deployment hardening and vulnerability reporting.

## Instance branding and theme packs

The Woodstack logo and name always stay visible. Set `WOODSTACK_INSTANCE_LABEL` to show your enterprise installation label beside them, or set it in Admin Console > Branding, where admins can also upload an enterprise logo. `WOODSTACK_APP_TAGLINE` changes the tagline. For logos, colors, and extra board themes, point `WOODSTACK_THEME_PACK` at a JSON file. Assets named in that file are served from `/branding/...`. A sample pack is in `examples/theme-pack`. Details are in [ARCHITECTURE.md](ARCHITECTURE.md).

## AI agent connectors

Woodstack ships with a built-in [Model Context Protocol](docs/AI-CONNECTORS.md) server (`/mcp`, plus a stdio bridge), an OpenAPI 3.1 spec (`/api/openapi.json`), and scoped, expiring API tokens, so Grok Bot, Gemini, Meta Muse, Claude, ChatGPT, Cursor, and other agents can read and update boards. Create tokens from the account menu under **AI Connectors**. See [docs/AI-CONNECTORS.md](docs/AI-CONNECTORS.md). The same dialog has a **BYOAI Provider** tab where admins connect the workspace's own AI provider for the in-app AI Project Builder.

## AI Project Builder

The builder can run on your own AI account (BYOAI): a workspace admin picks Google Gemini, OpenAI, Anthropic, xAI, or a local Ollama / OpenAI-compatible server under **AI Connectors**, **BYOAI Provider**, and Woodstack calls that provider directly. Saved API keys are encrypted at rest using `WOODSTACK_ENCRYPTION_KEY`. Alternatively, the builder can use a webhook runner, which is off until `WOODSTACK_AI_WEBHOOK_URL` and `WOODSTACK_AI_WEBHOOK_SECRET` are set. When a user submits a prompt, Woodstack POSTs a JSON job to that URL with an `X-Waypoint-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` header.

The runner, which can be a webhook automation or any service that calls a language model, then talks back to Woodstack from the same machine:

- `GET /api/internal/ai-pm-board/:boardId` reads the board's lists, tasks, and dependencies
- `POST /api/internal/ai-pm-status` updates the job status shown in the UI
- `POST /api/internal/ai-pm-apply` applies actions such as `create_task`, `update_task`, `add_dependency`, and `remove_dependency`

These internal endpoints accept only direct loopback requests.

## Shipped highlights

- **Published container images:** Versioned multi-arch images published to GHCR (`ghcr.io/jamieklopp/woodstack`).
- **Competitor migration hub (`/import`):** Near-one-click importers for **Trello** (JSON/API), **Asana** (CSV), **Monday.com** (CSV/XLSX), **Jira** (CSV), **ClickUp** (CSV), **Smartsheet** (XLSX/CSV), and **Airtable** (Table CSV preset) with preview, people mapping, familiar view presets, and one-click undo.
- **AI Project Builder & Schedule Repair (BYOAI):** Prompt-to-full-board schema generation (lists, custom fields, labels, tasks, dependencies, view presets) with preview and one-click undo, plus Critical-Path highlighting, Gantt Baseline snapshots, and BYOAI Schedule Repair.
- **Plain-English Automations & PM Primitives:** Local deterministic rule engine authored from plain English with zero runtime token cost, table column footer rollups (`COUNT`, `SUM`, `AVG`, `% COMPLETE`), saved filtered views, and a cross-board **My Work** inbox (`/my-work`).

## Roadmap

- Enterprise identity: Native OIDC SSO foundation is available behind the commercial Enterprise gate (`WOODSTACK_SSO_ENABLED=true`, see [docs/SSO-ARCHITECTURE.md](docs/SSO-ARCHITECTURE.md)); SAML 2.0 and multi-factor authentication (MFA) are on the Enterprise roadmap
- Tamper-evident immutable audit logging and self-serve email invites / password reset

## Mobile apps

Native iOS and Android apps are built with Capacitor. They bundle the web client and connect to any self-hosted Woodstack server. See [docs/MOBILE.md](docs/MOBILE.md). The default look is the Carbon & Coral-Rose Brand Kit v2 (W-Joinery Monogram); see [docs/BRAND.md](docs/BRAND.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

Copyright (c) 2026 Klopp US LLC.

Woodstack is dual-licensed:

- **Open source:** [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`).
- **Commercial License:** available from **Klopp US LLC** (https://woodstack.ai) for organizations that want to use, modify, or host Woodstack without the AGPLv3 copyleft obligations. See [COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md).

The bundled fonts Geist, Plus Jakarta Sans, Inter, and JetBrains Mono are licensed separately under the SIL Open Font License 1.1.
