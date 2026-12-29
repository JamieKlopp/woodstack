import type { Db } from './sqlite'
import { cleanLegacyProposalSecrets } from './proposalSecrets'

/** Ordered schema migrations. Never edit a shipped migration; append a new one. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE members (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    username TEXT NOT NULL,
    display_name TEXT NOT NULL,
    initials TEXT NOT NULL,
    email TEXT,
    color TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    external_id TEXT,
    source_id TEXT,
    deactivated_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (workspace_id, username)
  );
  CREATE UNIQUE INDEX members_external ON members(workspace_id, external_id) WHERE external_id IS NOT NULL;

  CREATE TABLE boards (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    visibility TEXT NOT NULL CHECK (visibility IN ('private', 'workspace')),
    color TEXT NOT NULL DEFAULT 'teal',
    miro_url TEXT,
    is_template INTEGER NOT NULL DEFAULT 0,
    next_card_number INTEGER NOT NULL DEFAULT 1,
    source_id TEXT,
    source_short_link TEXT,
    source_url TEXT,
    created_by TEXT REFERENCES members(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    activity_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE INDEX boards_workspace ON boards(workspace_id);

  CREATE TABLE board_members (
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members(id),
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    added_at TEXT NOT NULL,
    PRIMARY KEY (board_id, member_id)
  );
  CREATE INDEX board_members_member ON board_members(member_id);

  CREATE TABLE board_stars (
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members(id),
    created_at TEXT NOT NULL,
    PRIMARY KEY (board_id, member_id)
  );

  CREATE TABLE lists (
    id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    position REAL NOT NULL,
    source_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE INDEX lists_board ON lists(board_id, position);

  CREATE TABLE labels (
    id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL,
    source_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX labels_board ON labels(board_id);

  CREATE TABLE cards (
    id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    position REAL NOT NULL,
    due_at TEXT,
    due_complete INTEGER NOT NULL DEFAULT 0,
    start_at TEXT,
    cover_attachment_id TEXT,
    cover_cleared INTEGER NOT NULL DEFAULT 0,
    miro_url TEXT,
    source_id TEXT,
    source_short_link TEXT,
    created_by TEXT REFERENCES members(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE INDEX cards_list ON cards(list_id, position);
  CREATE INDEX cards_board ON cards(board_id);
  CREATE UNIQUE INDEX cards_board_number ON cards(board_id, number);
  CREATE INDEX cards_due ON cards(due_at) WHERE due_at IS NOT NULL;

  CREATE TABLE card_members (
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members(id),
    added_at TEXT NOT NULL,
    PRIMARY KEY (card_id, member_id)
  );
  CREATE INDEX card_members_member ON card_members(member_id);

  CREATE TABLE card_labels (
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    label_id TEXT NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
    PRIMARY KEY (card_id, label_id)
  );

  CREATE TABLE checklists (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    position REAL NOT NULL,
    source_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX checklists_card ON checklists(card_id, position);

  CREATE TABLE check_items (
    id TEXT PRIMARY KEY,
    checklist_id TEXT NOT NULL REFERENCES checklists(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    checked INTEGER NOT NULL DEFAULT 0,
    position REAL NOT NULL,
    checked_at TEXT,
    checked_by TEXT REFERENCES members(id),
    source_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX check_items_checklist ON check_items(checklist_id, position);

  CREATE TABLE comments (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    member_id TEXT REFERENCES members(id),
    author_name TEXT,
    body TEXT NOT NULL,
    source_id TEXT,
    created_at TEXT NOT NULL,
    edited_at TEXT
  );
  CREATE INDEX comments_card ON comments(card_id, created_at);

  CREATE TABLE attachments (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('file', 'link')),
    name TEXT NOT NULL,
    url TEXT,
    storage_key TEXT,
    thumb_key TEXT,
    mime_type TEXT,
    size INTEGER,
    width INTEGER,
    height INTEGER,
    external INTEGER NOT NULL DEFAULT 0,
    source_id TEXT,
    created_by TEXT REFERENCES members(id),
    created_at TEXT NOT NULL,
    deleted_at TEXT
  );
  CREATE INDEX attachments_card ON attachments(card_id, created_at);
  CREATE INDEX attachments_storage ON attachments(storage_key) WHERE storage_key IS NOT NULL;

  CREATE TABLE activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    card_id TEXT,
    member_id TEXT,
    actor_name TEXT,
    type TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX activity_board ON activity(board_id, id);
  CREATE INDEX activity_card ON activity(card_id, id);

  CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES members(id),
    type TEXT NOT NULL,
    board_id TEXT,
    card_id TEXT,
    actor_id TEXT,
    data TEXT NOT NULL DEFAULT '{}',
    dedupe_key TEXT,
    created_at TEXT NOT NULL,
    read_at TEXT
  );
  CREATE INDEX notifications_member ON notifications(member_id, created_at);
  CREATE UNIQUE INDEX notifications_dedupe ON notifications(member_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    member_id TEXT REFERENCES members(id),
    fingerprint TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    user_agent TEXT,
    ip TEXT
  );
  CREATE INDEX sessions_expires ON sessions(expires_at);
  `,
  `
  ALTER TABLE boards ADD COLUMN background_color TEXT;
  ALTER TABLE boards ADD COLUMN background_key TEXT;
  ALTER TABLE boards ADD COLUMN background_fit TEXT NOT NULL DEFAULT 'cover';

  ALTER TABLE lists ADD COLUMN color TEXT;
  ALTER TABLE lists ADD COLUMN collapsed INTEGER NOT NULL DEFAULT 0;

  ALTER TABLE cards ADD COLUMN cover_size TEXT NOT NULL DEFAULT 'banner';
  ALTER TABLE cards ADD COLUMN cover_color TEXT;

  ALTER TABLE check_items ADD COLUMN assignee_id TEXT;
  ALTER TABLE check_items ADD COLUMN due_at TEXT;
  CREATE INDEX check_items_due ON check_items(due_at) WHERE due_at IS NOT NULL;

  CREATE TABLE card_links (
    id TEXT PRIMARY KEY,
    from_card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    to_card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    created_by TEXT REFERENCES members(id),
    created_at TEXT NOT NULL,
    CHECK (from_card_id <> to_card_id)
  );
  CREATE UNIQUE INDEX card_links_pair ON card_links(from_card_id, to_card_id);
  CREATE INDEX card_links_to ON card_links(to_card_id);

  CREATE TABLE card_templates (
    id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    payload TEXT NOT NULL DEFAULT '{}',
    created_by TEXT REFERENCES members(id),
    created_at TEXT NOT NULL
  );
  CREATE INDEX card_templates_board ON card_templates(board_id, created_at);

  CREATE TABLE jira_links (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    issue_key TEXT NOT NULL,
    issue_id TEXT,
    summary TEXT,
    status_name TEXT,
    status_category TEXT,
    assignee_name TEXT,
    due_at TEXT,
    priority TEXT,
    issue_url TEXT,
    fetched_at TEXT,
    created_by TEXT REFERENCES members(id),
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX jira_links_card_key ON jira_links(card_id, issue_key);
  CREATE INDEX jira_links_key ON jira_links(issue_key);

  CREATE TABLE board_jira (
    board_id TEXT PRIMARY KEY REFERENCES boards(id) ON DELETE CASCADE,
    project_key TEXT,
    jql TEXT,
    sync_enabled INTEGER NOT NULL DEFAULT 0,
    status_map TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL
  );
  `,
  `
  -- Board admins. Every board must have at least one active board admin.
  -- 1. A board with no active admin: promote its creator if the creator is still on the board.
  UPDATE board_members SET role = 'admin'
   WHERE (board_id, member_id) IN (
     SELECT b.id, b.created_by FROM boards b
      WHERE b.created_by IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM board_members x JOIN members m ON m.id = x.member_id
                         WHERE x.board_id = b.id AND x.role = 'admin' AND m.deactivated_at IS NULL)
        AND EXISTS (SELECT 1 FROM members cm WHERE cm.id = b.created_by AND cm.deactivated_at IS NULL));
  -- 2. Still none: promote the earliest-added active member.
  UPDATE board_members SET role = 'admin'
   WHERE rowid IN (
     SELECT (SELECT bm.rowid FROM board_members bm JOIN members m ON m.id = bm.member_id
              WHERE bm.board_id = b.id AND m.deactivated_at IS NULL ORDER BY bm.added_at, bm.rowid LIMIT 1)
       FROM boards b
      WHERE NOT EXISTS (SELECT 1 FROM board_members x JOIN members m ON m.id = x.member_id
                         WHERE x.board_id = b.id AND x.role = 'admin' AND m.deactivated_at IS NULL));
  -- 3. Still none (nobody on the board): add the first active workspace admin as board admin.
  INSERT OR IGNORE INTO board_members (board_id, member_id, role, added_at)
  SELECT b.id,
         (SELECT m.id FROM members m WHERE m.workspace_id = b.workspace_id AND m.role = 'admin' AND m.deactivated_at IS NULL ORDER BY m.created_at, m.id LIMIT 1),
         'admin',
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM boards b
   WHERE NOT EXISTS (SELECT 1 FROM board_members x JOIN members m ON m.id = x.member_id
                      WHERE x.board_id = b.id AND x.role = 'admin' AND m.deactivated_at IS NULL)
     AND (SELECT m.id FROM members m WHERE m.workspace_id = b.workspace_id AND m.role = 'admin' AND m.deactivated_at IS NULL LIMIT 1) IS NOT NULL;
  `,
  `
  -- Miro embed: a per-board, revocable, read-only embed token. NULL means embedding is off for that board.
  ALTER TABLE boards ADD COLUMN embed_token TEXT;
  CREATE UNIQUE INDEX idx_boards_embed_token ON boards (embed_token) WHERE embed_token IS NOT NULL;
  `,
  `
  -- Admin Console (migration 5).
  -- members: add observer role, account status (active / suspended), updated_at, unique email per workspace.
  -- SQLite cannot alter a CHECK constraint, so the table is rebuilt (runs with foreign keys off; see migrate()).
  CREATE TABLE members_new (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    username TEXT NOT NULL,
    display_name TEXT NOT NULL,
    initials TEXT NOT NULL,
    email TEXT,
    color TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'observer')),
    external_id TEXT,
    source_id TEXT,
    deactivated_at TEXT,
    created_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    updated_at TEXT,
    UNIQUE (workspace_id, username)
  );
  INSERT INTO members_new (id, workspace_id, username, display_name, initials, email, color, role, external_id, source_id,
                           deactivated_at, created_at, status, updated_at)
  SELECT id, workspace_id, username, display_name, initials, NULLIF(lower(trim(email)), ''), color, role, external_id, source_id,
         deactivated_at, created_at, CASE WHEN deactivated_at IS NULL THEN 'active' ELSE 'suspended' END, created_at
    FROM members;
  DROP TABLE members;
  ALTER TABLE members_new RENAME TO members;
  CREATE UNIQUE INDEX members_external ON members(workspace_id, external_id) WHERE external_id IS NOT NULL;
  -- Keep only the first copy of any duplicate email before making email unique.
  UPDATE members SET email = NULL
   WHERE email IS NOT NULL AND EXISTS (SELECT 1 FROM members o WHERE o.workspace_id = members.workspace_id
                                         AND o.email = members.email AND o.rowid < members.rowid);
  CREATE UNIQUE INDEX members_email ON members(workspace_id, email) WHERE email IS NOT NULL;

  -- board_members: add the observer (read-only) board role.
  CREATE TABLE board_members_new (
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members(id),
    role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'observer')),
    added_at TEXT NOT NULL,
    PRIMARY KEY (board_id, member_id)
  );
  INSERT INTO board_members_new (board_id, member_id, role, added_at) SELECT board_id, member_id, role, added_at FROM board_members;
  DROP TABLE board_members;
  ALTER TABLE board_members_new RENAME TO board_members;
  CREATE INDEX board_members_member ON board_members(member_id);

  -- Lightweight audit trail of Admin Console user-management actions.
  CREATE TABLE admin_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL,
    actor_id TEXT,
    actor_name TEXT,
    action TEXT NOT NULL,
    target_id TEXT,
    target_name TEXT,
    summary TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX admin_audit_log_ws ON admin_audit_log(workspace_id, id);
  `,
  `
  -- Board theme (migration 6): 'default' keeps the default look; other values name a built-in, instance, or custom theme.
  ALTER TABLE boards ADD COLUMN theme TEXT NOT NULL DEFAULT 'default';
  `,
  `
  -- Multi-user accounts and admin invites (migration 7).
  ALTER TABLE members ADD COLUMN password_hash TEXT;
  ALTER TABLE members ADD COLUMN password_updated_at TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS members_email_nocase ON members(workspace_id, lower(email)) WHERE email IS NOT NULL;

  CREATE TABLE invites (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    email TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member', 'observer')),
    token_hash TEXT NOT NULL UNIQUE,
    invited_by TEXT REFERENCES members(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    accepted_at TEXT,
    accepted_by TEXT REFERENCES members(id) ON DELETE SET NULL,
    revoked_at TEXT
  );
  CREATE INDEX invites_ws ON invites(workspace_id, created_at DESC);
  CREATE INDEX invites_email ON invites(workspace_id, email);
  `,
  `
  -- Feedback (migration 8): feature requests and bug reports from signed-in users.
  CREATE TABLE feedback (
    id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES members(id),
    kind TEXT NOT NULL CHECK (kind IN ('bug', 'feature')),
    title TEXT NOT NULL,
    details TEXT NOT NULL,
    page_path TEXT,
    board_id TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewed', 'done', 'declined')),
    admin_note TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX feedback_member ON feedback(member_id, created_at DESC);
  CREATE INDEX feedback_status ON feedback(status, created_at DESC);
  `,
  `
  -- Task start dates for calendar, timeline, and Gantt spans (migration 9).
  ALTER TABLE check_items ADD COLUMN start_at TEXT;
  CREATE INDEX check_items_start ON check_items(start_at) WHERE start_at IS NOT NULL;
  `,
  `
  -- Profile pictures (migration 10): storage key of the member's uploaded avatar, under data/avatars.
  ALTER TABLE members ADD COLUMN avatar_key TEXT;
  `,
  `
  -- Board thumbnails (migration 11): storage key of the board's Home page photo, under data/board-thumbnails.
  ALTER TABLE boards ADD COLUMN thumbnail_key TEXT;
  `,
  `
  -- Custom themes (migration 12): user-designed named palettes. Boards select one as theme 'custom:<id>'.
  CREATE TABLE custom_themes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    tokens_json TEXT NOT NULL,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  `
  -- Original profile pictures (migration 13): the uncropped photo and the saved crop settings,
  -- so "Adjust picture" can reopen the full photo and undo earlier zoom and pan.
  ALTER TABLE members ADD COLUMN avatar_original_key TEXT;
  ALTER TABLE members ADD COLUMN avatar_crop_json TEXT;
  `,
  `
  -- Threaded comment replies (migration 14): a reply points at the top-level comment it answers.
  -- Deleting that comment clears the link, so its replies stay and simply become top-level comments.
  ALTER TABLE comments ADD COLUMN parent_comment_id TEXT REFERENCES comments(id) ON DELETE SET NULL;
  CREATE INDEX comments_parent ON comments(card_id, parent_comment_id);
  `,
  `
  -- Project management timeline fields & task dependencies (migration 15).
  ALTER TABLE cards ADD COLUMN parent_card_id TEXT REFERENCES cards(id) ON DELETE SET NULL;
  ALTER TABLE cards ADD COLUMN percent_complete INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE cards ADD COLUMN is_milestone INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE cards ADD COLUMN timeline_order REAL;
  CREATE INDEX cards_parent ON cards(board_id, parent_card_id);

  CREATE TABLE card_dependencies (
    id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    predecessor_card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    successor_card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    dep_type TEXT NOT NULL DEFAULT 'FS' CHECK (dep_type IN ('FS', 'SS', 'FF', 'SF')),
    lag_days INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE (predecessor_card_id, successor_card_id)
  );
  CREATE INDEX card_dependencies_board ON card_dependencies(board_id);
  CREATE INDEX card_dependencies_pred ON card_dependencies(predecessor_card_id);
  CREATE INDEX card_dependencies_succ ON card_dependencies(successor_card_id);
  `,
  `
  -- Scoped API tokens for AI agent connectors (migration 16). Only a SHA-256 hash of each token is stored.
  CREATE TABLE api_tokens (
    id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL DEFAULT '["read"]',
    last_used_at TEXT,
    expires_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX api_tokens_member ON api_tokens(member_id, created_at);
  `,
  `
  -- BYOAI provider settings (migration 17). One row ('default') holds the workspace's own AI provider.
  -- The API key is stored only as AES-256-GCM ciphertext; api_key_hint keeps the last 4 characters for display.
  CREATE TABLE ai_provider_settings (
    id TEXT PRIMARY KEY CHECK (id = 'default'),
    provider TEXT NOT NULL DEFAULT 'none' CHECK (provider IN ('none', 'gemini', 'openai', 'anthropic', 'xai', 'ollama', 'webhook')),
    model TEXT,
    base_url TEXT,
    api_key_enc TEXT,
    api_key_hint TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    updated_by TEXT REFERENCES members(id) ON DELETE SET NULL
  );
  `,
  `
  -- Phase 1 competitor importers: custom fields, import jobs, and board view presets (migration 18).
  CREATE TABLE custom_field_defs (
    id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    field_type TEXT NOT NULL CHECK (field_type IN ('text','number','date','checkbox','select','multi_select','people','url')),
    options_json TEXT NOT NULL DEFAULT '[]',
    position REAL NOT NULL DEFAULT 0,
    source_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX custom_field_defs_board ON custom_field_defs(board_id, position);

  CREATE TABLE card_custom_values (
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    field_id TEXT NOT NULL REFERENCES custom_field_defs(id) ON DELETE CASCADE,
    value_json TEXT NOT NULL,
    PRIMARY KEY (card_id, field_id)
  );
  CREATE INDEX card_custom_values_field ON card_custom_values(field_id);

  CREATE TABLE import_jobs (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    source_kind TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('staged','previewed','committing','done','failed','rolled_back')),
    created_ids_json TEXT NOT NULL DEFAULT '{}',
    warnings_json TEXT NOT NULL DEFAULT '[]',
    created_by TEXT REFERENCES members(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX import_jobs_ws ON import_jobs(workspace_id, created_at DESC);

  ALTER TABLE boards ADD COLUMN default_view TEXT;
  ALTER TABLE boards ADD COLUMN view_preset TEXT;
  ALTER TABLE boards ADD COLUMN import_job_id TEXT;
  `,

  // 19: Gantt baseline snapshots, plain-English board automation rules, saved filtered views
  `
  CREATE TABLE board_baselines (
    id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    entries_json TEXT NOT NULL DEFAULT '[]',
    created_by TEXT REFERENCES members(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX board_baselines_board ON board_baselines(board_id, created_at DESC);

  CREATE TABLE board_rules (
    id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prompt_text TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    trigger_type TEXT NOT NULL,
    condition_json TEXT NOT NULL DEFAULT '{}',
    action_type TEXT NOT NULL,
    action_json TEXT NOT NULL DEFAULT '{}',
    run_count INTEGER NOT NULL DEFAULT 0,
    last_run_at TEXT,
    created_by TEXT REFERENCES members(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX board_rules_board ON board_rules(board_id, created_at DESC);

  CREATE TABLE saved_views (
    id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    view_type TEXT NOT NULL,
    filter_json TEXT NOT NULL DEFAULT '{}',
    created_by TEXT REFERENCES members(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX saved_views_board ON saved_views(board_id, created_at DESC);
  `,
  `
  -- Migration 20: Enterprise OIDC SSO identity links ((workspace_id, provider_issuer, subject) -> member_id).
  CREATE TABLE sso_identities (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    provider_issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_login_at TEXT NOT NULL,
    UNIQUE(workspace_id, provider_issuer, subject)
  );
  CREATE INDEX sso_identities_member ON sso_identities(member_id);
  `,
  `
  -- Migration 21: Public board intake forms.
  CREATE TABLE board_intake_forms (
    id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL UNIQUE REFERENCES boards(id) ON DELETE CASCADE,
    slug TEXT NOT NULL UNIQUE,
    enabled INTEGER NOT NULL DEFAULT 0,
    target_list_id TEXT REFERENCES lists(id) ON DELETE SET NULL,
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    allow_due_date INTEGER NOT NULL DEFAULT 1,
    field_ids_json TEXT NOT NULL DEFAULT '[]',
    submit_count INTEGER NOT NULL DEFAULT 0,
    created_by TEXT REFERENCES members(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX board_intake_forms_slug ON board_intake_forms(slug);
  `,
  `
  -- Migration 22: Outbound board webhooks + delivery log, and 'viewer' RBAC role on members/board_members/invites.
  CREATE TABLE board_webhooks (
    id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    preset TEXT NOT NULL DEFAULT 'generic' CHECK (preset IN ('generic', 'slack', 'teams')),
    events_json TEXT NOT NULL DEFAULT '[]',
    secret_enc TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by TEXT REFERENCES members(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX board_webhooks_board ON board_webhooks(board_id, created_at DESC);

  CREATE TABLE webhook_deliveries (
    id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL REFERENCES board_webhooks(id) ON DELETE CASCADE,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    status_code INTEGER,
    ok INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX webhook_deliveries_webhook ON webhook_deliveries(webhook_id, created_at DESC);

  -- Expand role CHECK constraints to allow 'viewer' alongside 'admin', 'member', 'observer' (runs with FK off).
  CREATE TABLE members_v22 (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    username TEXT NOT NULL,
    display_name TEXT NOT NULL,
    initials TEXT NOT NULL,
    email TEXT,
    color TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'observer', 'viewer')),
    external_id TEXT,
    source_id TEXT,
    deactivated_at TEXT,
    created_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    updated_at TEXT,
    password_hash TEXT,
    password_updated_at TEXT,
    avatar_key TEXT,
    avatar_original_key TEXT,
    avatar_crop_json TEXT,
    UNIQUE (workspace_id, username)
  );
  INSERT INTO members_v22 (id, workspace_id, username, display_name, initials, email, color, role, external_id, source_id,
                           deactivated_at, created_at, status, updated_at, password_hash, password_updated_at,
                           avatar_key, avatar_original_key, avatar_crop_json)
  SELECT id, workspace_id, username, display_name, initials, email, color, role, external_id, source_id,
         deactivated_at, created_at, status, updated_at, password_hash, password_updated_at,
         avatar_key, avatar_original_key, avatar_crop_json
    FROM members;
  DROP TABLE members;
  ALTER TABLE members_v22 RENAME TO members;
  CREATE UNIQUE INDEX members_external ON members(workspace_id, external_id) WHERE external_id IS NOT NULL;
  CREATE UNIQUE INDEX members_email ON members(workspace_id, email) WHERE email IS NOT NULL;
  CREATE UNIQUE INDEX members_email_nocase ON members(workspace_id, lower(email)) WHERE email IS NOT NULL;

  CREATE TABLE board_members_v22 (
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members(id),
    role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'observer', 'viewer')),
    added_at TEXT NOT NULL,
    PRIMARY KEY (board_id, member_id)
  );
  INSERT INTO board_members_v22 (board_id, member_id, role, added_at)
  SELECT board_id, member_id, role, added_at FROM board_members;
  DROP TABLE board_members;
  ALTER TABLE board_members_v22 RENAME TO board_members;
  CREATE INDEX board_members_member ON board_members(member_id);

  CREATE TABLE invites_v22 (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    email TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member', 'observer', 'viewer')),
    token_hash TEXT NOT NULL UNIQUE,
    invited_by TEXT REFERENCES members(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    accepted_at TEXT,
    accepted_by TEXT REFERENCES members(id) ON DELETE SET NULL,
    revoked_at TEXT
  );
  INSERT INTO invites_v22 (id, workspace_id, email, role, token_hash, invited_by, created_at, expires_at, accepted_at, accepted_by, revoked_at)
  SELECT id, workspace_id, email, role, token_hash, invited_by, created_at, expires_at, accepted_at, accepted_by, revoked_at FROM invites;
  DROP TABLE invites;
  ALTER TABLE invites_v22 RENAME TO invites;
  CREATE INDEX invites_ws ON invites(workspace_id, created_at DESC);
  CREATE INDEX invites_email ON invites(workspace_id, email);
  `,
  // 23: First-class AI Agent Members + OAuth 2.1 clients, authorization codes, and tokens for MCP
  `
  ALTER TABLE members ADD COLUMN member_type TEXT NOT NULL DEFAULT 'human' CHECK (member_type IN ('human', 'agent'));
  ALTER TABLE members ADD COLUMN agent_meta_json TEXT;

  CREATE TABLE oauth_clients (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    client_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    redirect_uris_json TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    created_by TEXT REFERENCES members(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT
  );
  CREATE INDEX oauth_clients_ws ON oauth_clients(workspace_id, created_at DESC);

  CREATE TABLE oauth_auth_codes (
    code_hash TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    code_challenge_method TEXT NOT NULL DEFAULT 'S256',
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX oauth_auth_codes_client ON oauth_auth_codes(client_id, expires_at);

  CREATE TABLE oauth_tokens (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    token_hash TEXT NOT NULL UNIQUE,
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    scopes_json TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT
  );
  CREATE INDEX oauth_tokens_member ON oauth_tokens(member_id, revoked_at);
  `,
  // 24: Agent Approval Gates (Control Plane) + Unified Audit Log
  `
  CREATE TABLE approval_policies (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    board_id TEXT REFERENCES boards(id) ON DELETE CASCADE,
    mode TEXT NOT NULL DEFAULT 'custom' CHECK (mode IN ('inherit', 'custom')),
    gates_json TEXT NOT NULL,
    updated_by TEXT REFERENCES members(id) ON DELETE SET NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX approval_policies_ws_default ON approval_policies(workspace_id) WHERE board_id IS NULL;
  CREATE UNIQUE INDEX approval_policies_board ON approval_policies(workspace_id, board_id) WHERE board_id IS NOT NULL;

  CREATE TABLE agent_proposals (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    card_id TEXT REFERENCES cards(id) ON DELETE SET NULL,
    agent_member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    action_type TEXT NOT NULL,
    operation TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'undone', 'expired')),
    summary TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    decided_by_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    decided_at TEXT,
    decision_note TEXT,
    applied_at TEXT,
    undone_by_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    undone_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX agent_proposals_board_status ON agent_proposals(board_id, status, created_at DESC);
  CREATE INDEX agent_proposals_ws_status ON agent_proposals(workspace_id, status, created_at DESC);
  CREATE INDEX agent_proposals_agent ON agent_proposals(agent_member_id, created_at DESC);

  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    actor_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    actor_type TEXT NOT NULL DEFAULT 'human' CHECK (actor_type IN ('human', 'agent', 'system')),
    actor_name TEXT NOT NULL,
    approver_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    approver_name TEXT,
    board_id TEXT REFERENCES boards(id) ON DELETE SET NULL,
    card_id TEXT,
    proposal_id TEXT REFERENCES agent_proposals(id) ON DELETE SET NULL,
    action_type TEXT NOT NULL,
    summary TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX audit_log_ws_created ON audit_log(workspace_id, id DESC);
  CREATE INDEX audit_log_board ON audit_log(workspace_id, board_id, id DESC);
  CREATE INDEX audit_log_actor_type ON audit_log(workspace_id, actor_type, id DESC);
  CREATE INDEX audit_log_actor_member ON audit_log(workspace_id, actor_member_id, id DESC);
  CREATE INDEX audit_log_action_type ON audit_log(workspace_id, action_type, id DESC);
  `,
  // 25: OAuth 2.1 Self-Connect — open DCR metadata, refresh tokens with rotation families, and RFC 8707 resource binding
  `
  ALTER TABLE oauth_clients ADD COLUMN registration_source TEXT NOT NULL DEFAULT 'admin';
  ALTER TABLE oauth_clients ADD COLUMN token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none';
  ALTER TABLE oauth_clients ADD COLUMN grant_types_json TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]';
  ALTER TABLE oauth_clients ADD COLUMN client_uri TEXT;

  ALTER TABLE oauth_auth_codes ADD COLUMN resource TEXT;
  ALTER TABLE oauth_tokens ADD COLUMN resource TEXT;

  CREATE TABLE oauth_refresh_tokens (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    family_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    scopes_json TEXT NOT NULL,
    resource TEXT,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    replaced_by_id TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX oauth_refresh_tokens_family ON oauth_refresh_tokens(family_id);
  CREATE INDEX oauth_refresh_tokens_client ON oauth_refresh_tokens(client_id, revoked_at);
  CREATE INDEX oauth_refresh_tokens_member ON oauth_refresh_tokens(member_id, revoked_at);
  `,
  // 26: Live Active-Work Presence sessions for Machine-Speed Gantt
  `
  CREATE TABLE card_active_work (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    actor_member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    actor_name TEXT NOT NULL,
    actor_type TEXT NOT NULL DEFAULT 'human' CHECK (actor_type IN ('human', 'agent')),
    action_text TEXT NOT NULL,
    started_at TEXT NOT NULL,
    last_heartbeat_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX card_active_work_card_actor ON card_active_work(card_id, actor_member_id);
  CREATE INDEX card_active_work_board_expires ON card_active_work(board_id, expires_at);
  `,
  // 27: Control Tower Live Comms transmissions (ATC frequency radio log)
  `
  CREATE TABLE comms_transmissions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    sender_member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    sender_name TEXT NOT NULL,
    sender_type TEXT NOT NULL DEFAULT 'human' CHECK (sender_type IN ('human', 'agent')),
    direction TEXT NOT NULL DEFAULT 'tx' CHECK (direction IN ('tx', 'rx')),
    frequency_kind TEXT NOT NULL CHECK (frequency_kind IN ('directed', 'sector', 'all')),
    target_agent_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    board_id TEXT REFERENCES boards(id) ON DELETE SET NULL,
    card_id TEXT,
    comment_id TEXT,
    input_mode TEXT NOT NULL DEFAULT 'text' CHECK (input_mode IN ('ptt', 'open_mic', 'text', 'voice')),
    transcript TEXT NOT NULL,
    intent_class TEXT NOT NULL DEFAULT 'routine',
    proposal_id TEXT REFERENCES agent_proposals(id) ON DELETE SET NULL,
    parent_transmission_id TEXT REFERENCES comms_transmissions(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX comms_tx_ws_created ON comms_transmissions(workspace_id, created_at DESC);
  CREATE INDEX comms_tx_board ON comms_transmissions(workspace_id, board_id, created_at DESC);
  `,
  // 28: Board- and workspace-scoped agent API tokens and OAuth 2.1 tokens.
  // allowed_board_ids: JSON array of board ids the token may read/act on; NULL means every board the member can access.
  // workspace_scope: 'workspace' (default) or 'boards' (token is limited to allowed_board_ids and cannot perform
  // workspace-wide mutations such as creating boards or admin changes).
  `
  ALTER TABLE api_tokens ADD COLUMN allowed_board_ids TEXT;
  ALTER TABLE api_tokens ADD COLUMN workspace_scope TEXT NOT NULL DEFAULT 'workspace';
  ALTER TABLE oauth_auth_codes ADD COLUMN allowed_board_ids TEXT;
  ALTER TABLE oauth_auth_codes ADD COLUMN workspace_scope TEXT NOT NULL DEFAULT 'workspace';
  ALTER TABLE oauth_tokens ADD COLUMN allowed_board_ids TEXT;
  ALTER TABLE oauth_tokens ADD COLUMN workspace_scope TEXT NOT NULL DEFAULT 'workspace';
  ALTER TABLE oauth_refresh_tokens ADD COLUMN allowed_board_ids TEXT;
  ALTER TABLE oauth_refresh_tokens ADD COLUMN workspace_scope TEXT NOT NULL DEFAULT 'workspace';

  -- workspace-level agent proposals (for example creating a board) have no board yet.
  -- Rebuild agent_proposals so board_id may be NULL. Existing rows and indexes are preserved.
  CREATE TABLE agent_proposals_m28 (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    board_id TEXT REFERENCES boards(id) ON DELETE CASCADE,
    card_id TEXT REFERENCES cards(id) ON DELETE SET NULL,
    agent_member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    action_type TEXT NOT NULL,
    operation TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'undone', 'expired')),
    summary TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    decided_by_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    decided_at TEXT,
    decision_note TEXT,
    applied_at TEXT,
    undone_by_member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    undone_at TEXT,
    created_at TEXT NOT NULL
  );
  INSERT INTO agent_proposals_m28 SELECT id, workspace_id, board_id, card_id, agent_member_id, action_type, operation, status, summary, payload_json, before_json, after_json, decided_by_member_id, decided_at, decision_note, applied_at, undone_by_member_id, undone_at, created_at FROM agent_proposals;
  DROP TABLE agent_proposals;
  ALTER TABLE agent_proposals_m28 RENAME TO agent_proposals;
  CREATE INDEX agent_proposals_board_status ON agent_proposals(board_id, status, created_at DESC);
  CREATE INDEX agent_proposals_ws_status ON agent_proposals(workspace_id, status, created_at DESC);
  CREATE INDEX agent_proposals_agent ON agent_proposals(agent_member_id, created_at DESC);
  `,
  // 29: Per-workspace rate limit overrides (Admin Console) + OAuth access token family for stable rate-limit keys.
  `
  CREATE TABLE workspace_rate_limits (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    overrides_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    updated_by_member_id TEXT REFERENCES members(id) ON DELETE SET NULL
  );

  -- OAuth access tokens remember their refresh-token family so a refreshed token keeps the same rate-limit bucket.
  ALTER TABLE oauth_tokens ADD COLUMN family_id TEXT;
  CREATE INDEX oauth_tokens_family ON oauth_tokens(family_id);

  -- Backfill: refresh tokens already record their family. If one is missing, follow its rotation chain.
  -- Every statement below only fills empty values, so running the backfill again changes nothing.
  WITH RECURSIVE chain(start_id, next_id, depth) AS (
    SELECT r.id, r.replaced_by_id, 0 FROM oauth_refresh_tokens r
    WHERE r.family_id IS NULL OR r.family_id = ''
    UNION
    SELECT r.id, prev.id, 0 FROM oauth_refresh_tokens r
    JOIN oauth_refresh_tokens prev ON prev.replaced_by_id = r.id AND prev.workspace_id = r.workspace_id
    WHERE r.family_id IS NULL OR r.family_id = ''
    UNION
    SELECT c.start_id, r.replaced_by_id, c.depth + 1 FROM chain c
    JOIN oauth_refresh_tokens r ON r.id = c.next_id
    WHERE c.depth < 1000 AND r.replaced_by_id IS NOT NULL
    UNION
    SELECT c.start_id, prev.id, c.depth + 1 FROM chain c
    JOIN oauth_refresh_tokens prev ON prev.replaced_by_id = c.next_id
    WHERE c.depth < 1000
  )
  UPDATE oauth_refresh_tokens
  SET family_id = COALESCE(
    (SELECT MIN(r.family_id) FROM chain c JOIN oauth_refresh_tokens r ON r.id = c.next_id
     WHERE c.start_id = oauth_refresh_tokens.id AND r.workspace_id = oauth_refresh_tokens.workspace_id
       AND r.family_id IS NOT NULL AND r.family_id <> ''),
    (SELECT 'of_' || MIN(r.id) FROM oauth_refresh_tokens r
     WHERE r.workspace_id = oauth_refresh_tokens.workspace_id
       AND (r.id = oauth_refresh_tokens.id OR r.id IN (SELECT c.next_id FROM chain c WHERE c.start_id = oauth_refresh_tokens.id))),
    'of_' || id
  )
  WHERE family_id IS NULL OR family_id = '';

  -- Before Migration 29, issueTokenPair inserted each access token and its refresh token back to back with the same
  -- issuance metadata. Pair them on that metadata; insertion order separates pairs issued in the same millisecond.
  -- All rows take part in the pairing so a repeated backfill produces the same matches.
  WITH access_pairs AS (
    SELECT id, family_id AS existing,
      ROW_NUMBER() OVER (
        PARTITION BY workspace_id, client_id, member_id, scopes_json, resource, created_at, allowed_board_ids, workspace_scope
        ORDER BY rowid
      ) AS n
    FROM oauth_tokens
  ),
  refresh_pairs AS (
    SELECT workspace_id, client_id, member_id, scopes_json, resource, created_at, allowed_board_ids, workspace_scope, family_id,
      ROW_NUMBER() OVER (
        PARTITION BY workspace_id, client_id, member_id, scopes_json, resource, created_at, allowed_board_ids, workspace_scope
        ORDER BY rowid
      ) AS n
    FROM oauth_refresh_tokens
  ),
  derived AS (
    SELECT a.id AS id, COALESCE(MIN(r.family_id), 'of_' || a.id) AS family_id
    FROM access_pairs a
    JOIN oauth_tokens o ON o.id = a.id
    LEFT JOIN refresh_pairs r ON
      r.n = a.n
      AND r.workspace_id IS o.workspace_id
      AND r.client_id IS o.client_id
      AND r.member_id IS o.member_id
      AND r.scopes_json IS o.scopes_json
      AND r.resource IS o.resource
      AND r.created_at IS o.created_at
      AND r.allowed_board_ids IS o.allowed_board_ids
      AND r.workspace_scope IS o.workspace_scope
    WHERE a.existing IS NULL OR a.existing = ''
    GROUP BY a.id
  )
  UPDATE oauth_tokens
  SET family_id = (SELECT d.family_id FROM derived d WHERE d.id = oauth_tokens.id)
  WHERE family_id IS NULL OR family_id = '';
  `,
  // 30: Opt-in Stripe-style webhook signatures and per-member mention filtering.
  `
  ALTER TABLE board_webhooks ADD COLUMN signature_format TEXT NOT NULL DEFAULT 'woodstack' CHECK (signature_format IN ('woodstack', 'stripe'));
  -- No foreign key: if the member is deleted, the filter stays set so the webhook does not start sending every mention.
  ALTER TABLE board_webhooks ADD COLUMN mentioned_user_id TEXT;
  `,
  // 31: Encrypted webhook secrets held only while an approval proposal is pending.
  `
  CREATE TABLE agent_proposal_secrets (
    proposal_id TEXT PRIMARY KEY REFERENCES agent_proposals(id) ON DELETE CASCADE,
    secret_enc TEXT NOT NULL
  );
  CREATE TRIGGER agent_proposal_secrets_consume
  AFTER UPDATE OF status ON agent_proposals
  WHEN NEW.status <> 'pending'
  BEGIN
    DELETE FROM agent_proposal_secrets WHERE proposal_id = NEW.id;
  END;
  `,
]

/** Migrations (0-based index) that rebuild tables and must run with foreign keys switched off. */
const FOREIGN_KEYS_OFF = new Set([4, 21, 27])

/** First-party migration text, so tests can build a version-1 database and upgrade it. */
export function migrationSource(version: number): string {
  const sql = MIGRATIONS[version]
  if (!sql) throw new Error(`Unknown migration ${version}`)
  return sql
}

export function migrate(db: Db): number {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)')
  const row = db.get<{ version: number }>('SELECT version FROM schema_version LIMIT 1')
  let current = row?.version ?? 0
  if (!row) db.run('INSERT INTO schema_version (version) VALUES (0)')
  while (current < MIGRATIONS.length) {
    const sql = MIGRATIONS[current]
    const fkOff = FOREIGN_KEYS_OFF.has(current)
    if (fkOff) db.exec('PRAGMA foreign_keys = OFF')
    try {
      db.tx(() => {
        db.exec(sql)
        if (fkOff) {
          const broken = db.all('PRAGMA foreign_key_check')
          if (broken.length) throw new Error(`Migration ${current + 1} left ${broken.length} broken foreign keys`)
        }
        db.run('UPDATE schema_version SET version = ?', [current + 1])
      })
    } finally {
      if (fkOff) db.exec('PRAGMA foreign_keys = ON')
    }
    current++
  }
  // Also runs on later startups, so a restored database cannot retain legacy plaintext.
  cleanLegacyProposalSecrets(db)
  return current
}
