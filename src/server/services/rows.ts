import type { Role, Visibility } from '../../shared/types'

export interface MemberRow {
  id: string
  workspace_id: string
  username: string
  display_name: string
  initials: string
  email: string | null
  color: string
  role: Role
  external_id: string | null
  source_id: string | null
  deactivated_at: string | null
  created_at: string
  status: 'active' | 'suspended'
  updated_at: string | null
  password_hash?: string | null
  password_updated_at?: string | null
  avatar_key?: string | null
  avatar_original_key?: string | null
  avatar_crop_json?: string | null
  member_type?: 'human' | 'agent'
  agent_meta_json?: string | null
}

export interface InviteRow {
  id: string
  workspace_id: string
  email: string
  role: Role
  token_hash: string
  invited_by: string | null
  created_at: string
  expires_at: string
  accepted_at: string | null
  accepted_by: string | null
  revoked_at: string | null
}

export interface BoardRow {
  id: string
  workspace_id: string
  title: string
  description: string
  visibility: Visibility
  color: string
  miro_url: string | null
  is_template: number
  next_card_number: number
  source_id: string | null
  source_short_link: string | null
  source_url: string | null
  created_by: string | null
  created_at: string
  updated_at: string
  activity_at: string
  archived_at: string | null
  background_color: string | null
  background_key: string | null
  background_fit: string
  embed_token?: string | null
  theme?: string | null
  thumbnail_key?: string | null
  default_view?: string | null
  view_preset?: string | null
  import_job_id?: string | null
}

export interface ListRow {
  id: string
  board_id: string
  title: string
  position: number
  source_id: string | null
  created_at: string
  updated_at: string
  archived_at: string | null
  color: string | null
  collapsed: number
}

export interface CardRow {
  id: string
  board_id: string
  list_id: string
  number: number
  title: string
  description: string
  position: number
  due_at: string | null
  due_complete: number
  start_at: string | null
  cover_attachment_id: string | null
  cover_cleared: number
  miro_url: string | null
  source_id: string | null
  source_short_link: string | null
  created_by: string | null
  created_at: string
  updated_at: string
  archived_at: string | null
  cover_size: string
  cover_color: string | null
  parent_card_id?: string | null
  percent_complete?: number
  is_milestone?: number
  timeline_order?: number | null
}

export interface CardDependencyRow {
  id: string
  board_id: string
  predecessor_card_id: string
  successor_card_id: string
  dep_type: 'FS' | 'SS' | 'FF' | 'SF'
  lag_days: number
  created_at: string
}

export interface AttachmentRow {
  id: string
  card_id: string
  kind: 'file' | 'link'
  name: string
  url: string | null
  storage_key: string | null
  thumb_key: string | null
  mime_type: string | null
  size: number | null
  width: number | null
  height: number | null
  external: number
  source_id: string | null
  created_by: string | null
  created_at: string
  deleted_at: string | null
}

export interface ChecklistRow {
  id: string
  card_id: string
  title: string
  position: number
  source_id: string | null
  created_at: string
}

export interface CheckItemRow {
  id: string
  checklist_id: string
  text: string
  checked: number
  position: number
  checked_at: string | null
  checked_by: string | null
  source_id: string | null
  created_at: string
  assignee_id: string | null
  start_at?: string | null
  due_at: string | null
}

export interface CommentRow {
  id: string
  card_id: string
  member_id: string | null
  author_name: string | null
  body: string
  source_id: string | null
  created_at: string
  edited_at: string | null
  /** Top-level comment this one replies to (migration 14); null for top-level comments. */
  parent_comment_id?: string | null
}

export interface Actor {
  member: MemberRow
  clientId: string | null
  /** Internal-only flag set by approveProposal / undoProposal when executing an approved mutation. */
  bypassApprovalGates?: boolean
}

export interface CustomFieldDefRow {
  id: string
  board_id: string
  name: string
  field_type: 'text' | 'number' | 'date' | 'checkbox' | 'select' | 'multi_select' | 'people' | 'url'
  options_json: string
  position: number
  source_id: string | null
  created_at: string
}

export interface CardCustomValueRow {
  card_id: string
  field_id: string
  value_json: string
}

export interface ImportJobRow {
  id: string
  workspace_id: string
  source_kind: string
  mode: string
  status: 'staged' | 'previewed' | 'committing' | 'done' | 'failed' | 'rolled_back'
  created_ids_json: string
  warnings_json: string
  created_by: string | null
  created_at: string
  finished_at: string | null
}

export interface BoardBaselineRow {
  id: string
  board_id: string
  name: string
  entries_json: string
  created_by: string | null
  created_at: string
}

export interface BoardRuleRow {
  id: string
  board_id: string
  name: string
  prompt_text: string
  enabled: number
  trigger_type: string
  condition_json: string
  action_type: string
  action_json: string
  run_count: number
  last_run_at: string | null
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface SavedViewRow {
  id: string
  board_id: string
  name: string
  view_type: string
  filter_json: string
  created_by: string | null
  created_at: string
}

export interface BoardIntakeFormRow {
  id: string
  board_id: string
  slug: string
  enabled: number
  target_list_id: string | null
  title: string
  description: string
  allow_due_date: number
  field_ids_json: string
  submit_count: number
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface ActiveWorkRow {
  id: string
  workspace_id: string
  board_id: string
  card_id: string
  actor_member_id: string
  actor_name: string
  actor_type: 'human' | 'agent'
  action_text: string
  started_at: string
  last_heartbeat_at: string
  expires_at: string
}
