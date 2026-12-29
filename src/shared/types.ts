import type { CustomTheme, ThemeTokens } from './customTheme'
export type Role = 'admin' | 'member' | 'observer' | 'viewer'
export function isReadOnlyRole(role: Role | string | null | undefined): boolean {
  return role === 'viewer' || role === 'observer'
}
export type MemberStatus = 'active' | 'suspended'
import type { BoardTheme } from './palette'

export type Visibility = 'private' | 'workspace'
export type AuthMode = 'password' | 'header'
export type StageKey =
  | 'assumptions'
  | 'collateral'
  | 'waiting'
  | 'todo'
  | 'wip'
  | 'review'
  | 'done'
  | 'sidelined'

export type MemberType = 'human' | 'agent'

export interface AgentMeta {
  provider?: string | null
  model?: string | null
  ownerMemberId?: string | null
  description?: string | null
  capabilities?: string[]
  approvalPolicy?: AgentApprovalOverride | null
}

export interface Member {
  id: string
  username: string
  displayName: string
  initials: string
  color: string
  role: Role
  email: string | null
  deactivated: boolean
  status: MemberStatus
  hasPassword?: boolean
  /** Relative URL of the uploaded profile picture, or null for the initials badge. */
  avatarUrl?: string | null
  memberType?: MemberType
  agentMeta?: AgentMeta | null
}

export type InviteStatus = 'pending' | 'accepted' | 'revoked' | 'expired'

export interface Invite {
  id: string
  email: string
  role: Role
  status: InviteStatus
  invitedBy: string | null
  invitedByName: string | null
  createdAt: string
  expiresAt: string
  acceptedAt: string | null
  revokedAt: string | null
}

export interface PublicInviteInfo {
  email: string
  role: Role
  invitedByName: string | null
  expiresAt: string
  suggestedName: string
}

export type FeedbackKind = 'bug' | 'feature'
export type FeedbackStatus = 'open' | 'reviewed' | 'done' | 'declined'

export interface FeedbackItem {
  id: string
  memberId: string
  kind: FeedbackKind
  title: string
  details: string
  pagePath: string | null
  boardId: string | null
  boardTitle: string | null
  status: FeedbackStatus
  adminNote: string | null
  createdAt: string
  updatedAt: string
  submitterName: string
  submitterEmail: string | null
  submitterUsername: string
}

export interface Workspace {
  id: string
  name: string
}

export interface SessionInfo {
  authMode: AuthMode
  me: Member | null
  workspace: Workspace
  members: Member[]
  allowSelfSignup: boolean
  maxUploadMb: number
  version: string
  unreadNotifications: number
  /** True when the server has Jira credentials. The browser never receives those secrets. */
  jira: boolean
}

export interface ListStat {
  id: string
  title: string
  stage: StageKey | null
  count: number
}

export interface BoardStats {
  lists: ListStat[]
  open: number
  dueSoon: number
  overdue: number
  complete: number
}

export interface BoardSummary {
  id: string
  title: string
  description: string
  visibility: Visibility
  color: string
  isTemplate: boolean
  starred: boolean
  archivedAt: string | null
  miroUrl: string | null
  memberIds: string[]
  myRole: Role | null
  canEdit: boolean
  canAdmin: boolean
  createdAt: string
  activityAt: string
  stats: BoardStats
  coverUrl: string | null
  /** Photo thumbnail chosen in Board settings for the Home page tile (null when none is set). */
  thumbnailUrl?: string | null
  background: BoardBackground
  /** Board theme: 'default' (the default look), an instance theme key from a theme pack, a curated theme such as 'midnight', or a saved custom theme 'custom:<id>', or 'thumbnail' (colors drawn from the board thumbnail), or 'background' (colors drawn from the board background image). */
  theme: BoardTheme
  /** Palette drawn from the board's uploaded or pasted thumbnail, when it has a local one (for 'Match thumbnail'). */
  thumbnailThemeTokens?: ThemeTokens | null
  /** Palette drawn from the board's background image, when it has one (for 'Match background' and the designer). */
  backgroundThemeTokens?: ThemeTokens | null
  defaultView?: BoardDefaultView | null
  viewPreset?: BoardViewPreset | null
  importJobId?: string | null
}

export interface BoardBackground {
  color: string | null
  imageUrl: string | null
  fit: 'cover' | 'contain'
}

export interface BoardMember {
  memberId: string
  role: Role
}

export interface List {
  id: string
  boardId: string
  title: string
  archivedAt: string | null
  stage: StageKey | null
  color: string | null
  collapsed: boolean
}

export interface Label {
  id: string
  boardId: string
  name: string
  color: string
}

export interface CoverImage {
  attachmentId: string
  url: string
  width: number | null
  height: number | null
}

export interface CardCounts {
  comments: number
  attachments: number
  checkItems: number
  checkItemsChecked: number
}

export interface CardSummary {
  id: string
  boardId: string
  listId: string
  number: number
  title: string
  dueAt: string | null
  dueComplete: boolean
  startAt: string | null
  hasDescription: boolean
  miroUrl: string | null
  memberIds: string[]
  /** Assignees in memberIds who cannot currently view the board. Stored, but inactive. */
  inactiveMemberIds?: string[]
  labelIds: string[]
  cover: CoverImage | null
  coverSize: 'banner' | 'compact'
  coverColor: string | null
  counts: CardCounts
  parentCardId: string | null
  percentComplete: number
  isMilestone: boolean
  timelineOrder: number | null
  customValues?: Record<string, CustomFieldValue>
  archivedAt: string | null
  createdAt: string
  updatedAt: string
}

export type DependencyType = 'FS' | 'SS' | 'FF' | 'SF'

export interface CardDependency {
  id: string
  boardId: string
  predecessorCardId: string
  successorCardId: string
  depType: DependencyType
  lagDays: number
  createdAt: string
}

export interface DatedCheck {
  id: string
  cardId: string
  cardTitle: string
  cardNumber: number
  checklistTitle?: string
  text: string
  startAt: string | null
  dueAt: string | null
  assigneeId: string | null
  assigneeInactive?: boolean
  checked: boolean
}

export interface CardTemplateSummary {
  id: string
  boardId: string
  title: string
}

export interface BoardJiraSettings {
  projectKey: string | null
  jql: string | null
  syncEnabled: boolean
  statusMap: Record<string, string>
}

export interface BoardSnapshot {
  board: BoardSummary
  lists: List[]
  cards: CardSummary[]
  members: BoardMember[]
  labels: Label[]
  checks: DatedCheck[]
  templates: CardTemplateSummary[]
  jira: BoardJiraSettings | null
  /** Task dependencies for the spreadsheet-style PM timeline. */
  dependencies?: CardDependency[]
  /** Saved custom themes, so every viewer (including embeds) can paint a board that uses one. */
  customThemes?: CustomTheme[]
  customFields?: CustomFieldDef[]
  /** Live active-work presence sessions currently running on cards in this board. */
  activeWork?: ActiveWorkSession[]
}

export interface ActiveWorkSession {
  id: string
  boardId: string
  cardId: string
  actorMemberId: string
  actorName: string
  actorType: 'human' | 'agent'
  actionText: string
  startedAt: string
  lastHeartbeatAt: string
  expiresAt: string
}

export interface CheckItem {
  id: string
  checklistId: string
  text: string
  checked: boolean
  checkedAt: string | null
  checkedBy: string | null
  assigneeId: string | null
  /** True when the stored assignee cannot currently view the board. */
  assigneeInactive?: boolean
  startAt: string | null
  dueAt: string | null
}

export interface Checklist {
  id: string
  cardId: string
  title: string
  items: CheckItem[]
}

export interface Comment {
  id: string
  cardId: string
  memberId: string | null
  authorName: string | null
  body: string
  createdAt: string
  editedAt: string | null
  /** Top-level comment this one replies to; null or absent for top-level comments. */
  parentCommentId?: string | null
}

export interface Attachment {
  id: string
  cardId: string
  kind: 'file' | 'link'
  name: string
  url: string
  thumbUrl: string | null
  mimeType: string | null
  size: number | null
  width: number | null
  height: number | null
  isImage: boolean
  createdBy: string | null
  createdAt: string
  /** Imported metadata that points at a file we do not hold locally. */
  external: boolean
}

export interface ActivityEntry {
  id: number
  boardId: string
  cardId: string | null
  memberId: string | null
  actorName: string | null
  type: string
  data: Record<string, unknown>
  createdAt: string
}

export interface CardRef {
  id: string
  boardId: string
  boardTitle: string
  listTitle: string
  number: number
  title: string
  archived: boolean
}

export interface CardRelation {
  id: string
  card: CardRef
}

export interface JiraLink {
  id: string
  issueKey: string
  summary: string | null
  status: string | null
  statusCategory: string | null
  assignee: string | null
  dueAt: string | null
  priority: string | null
  url: string | null
  fetchedAt: string | null
}

export interface CardDetail extends CardSummary {
  description: string
  checklists: Checklist[]
  comments: Comment[]
  attachments: Attachment[]
  activity: ActivityEntry[]
  links: CardRelation[]
  backlinks: CardRelation[]
  jiraLinks: JiraLink[]
  board: { id: string; title: string; color: string; canEdit: boolean; canAdmin: boolean }
  list: { id: string; title: string; archivedAt: string | null }
  coverAttachmentId: string | null
}

export type NotificationType = 'mention' | 'assigned' | 'due_soon' | 'overdue' | 'comment'

export interface Notification {
  id: string
  type: NotificationType
  boardId: string | null
  cardId: string | null
  actorId: string | null
  data: {
    cardTitle?: string
    boardTitle?: string
    excerpt?: string
    dueAt?: string
    item?: string
  }
  createdAt: string
  readAt: string | null
}

export interface SearchResult {
  card: CardSummary
  boardTitle: string
  boardColor: string
  listTitle: string
  listArchived: boolean
  boardArchived: boolean
  snippet: { field: 'title' | 'description' | 'comment' | 'checklist' | 'attachment'; text: string } | null
}

export interface SearchResponse {
  results: SearchResult[]
  total: number
  truncated: boolean
  query: {
    text: string
    terms: string[]
  }
}

export interface RollupColumn {
  stage: StageKey | 'other'
  title: string
  total: number
  cards: Array<{ card: CardSummary; boardTitle: string; boardColor: string; listTitle: string }>
}

export interface RollupResponse {
  columns: RollupColumn[]
  boards: Array<{ id: string; title: string; color: string }>
}

export interface ImportPreview {
  boardName: string
  sourceId: string | null
  lists: number
  archivedLists: number
  cards: number
  archivedCards: number
  checklists: number
  checkItems: number
  comments: number
  attachments: number
  labels: number
  usedLabels: number
  members: Array<{
    sourceId: string
    username: string
    fullName: string
    suggestedMemberId: string | null
    isBoardAdmin: boolean
  }>
  previouslyImported: { boardId: string; title: string } | null
  suggestedVisibility: Visibility
  warnings: string[]
}

export interface ImportResult {
  boardId: string
  title: string
  counts: {
    lists: number
    cards: number
    checklists: number
    checkItems: number
    comments: number
    attachments: number
    labels: number
    membersCreated: number
    activity: number
  }
  warnings: string[]
}

export interface ServerEvent {
  type: 'board' | 'boards' | 'notification' | 'members' | 'hello'
  boardId?: string
  cardId?: string
  clientId?: string | null
  /** Set on 'notification' events when a new notification was created. */
  notificationId?: string | null
  /** 'created' for a new notification, 'read' when read state changed. */
  reason?: 'created' | 'read' | null
}

export type AiPmJobStatus = 'queued' | 'running' | 'done' | 'error'

export interface AiPmJob {
  id: string
  boardId: string
  memberId: string
  memberName: string
  prompt: string
  status: AiPmJobStatus
  message: string | null
  summary: string | null
  createdCount: number
  updatedCount: number
  dependencyCount: number
  createdAt: string
  updatedAt: string
}

export type CustomFieldType = 'text' | 'number' | 'date' | 'checkbox' | 'select' | 'multi_select' | 'people' | 'url'

export type CustomFieldValue = string | number | boolean | string[] | null

export interface CustomFieldDef {
  id: string
  boardId: string
  name: string
  fieldType: CustomFieldType
  options: string[]
  position: number
  sourceId: string | null
  createdAt: string
}

export type BoardDefaultView = 'board' | 'table' | 'timeline' | 'gantt' | 'calendar' | 'workload'
export type BoardViewPreset = 'trello' | 'asana' | 'monday' | 'jira' | 'clickup' | 'smartsheet' | 'airtable'

export type ImportSourceKind = 'trello' | 'asana' | 'monday' | 'jira' | 'clickup' | 'smartsheet' | 'airtable'
export type ImportMode = 'file' | 'api_token'
export type ImportJobStatus = 'staged' | 'previewed' | 'committing' | 'done' | 'failed' | 'rolled_back'

export interface ImportSourceSummary {
  id: string
  name: string
  url: string | null
  closed: boolean
  description: string | null
}

export interface ImportV2BoardPreview {
  sourceId: string | null
  boardName: string
  lists: number
  archivedLists: number
  cards: number
  subtasks: number
  archivedCards: number
  checklists: number
  checkItems: number
  comments: number
  attachments: number
  labels: number
  dependencies: number
  customFields: Array<{ sourceId: string; name: string; fieldType: CustomFieldType; options: string[] }>
  suggestedVisibility: Visibility
  defaultView: BoardDefaultView | null
  viewPreset: BoardViewPreset | null
  previouslyImported: { boardId: string; title: string } | null
}

export interface ImportV2Preview {
  sourceKind: ImportSourceKind
  mode: ImportMode
  boards: ImportV2BoardPreview[]
  totals: {
    boards: number
    lists: number
    cards: number
    subtasks: number
    checklists: number
    checkItems: number
    comments: number
    attachments: number
    labels: number
    dependencies: number
    customFields: number
  }
  members: Array<{
    sourceId: string
    username: string
    fullName: string
    email: string | null
    suggestedMemberId: string | null
    isBoardAdmin: boolean
  }>
  warnings: string[]
  unmappedFields: string[]
}

export interface ImportV2Result {
  jobId: string
  sourceKind: ImportSourceKind
  mode: ImportMode
  boards: Array<{
    boardId: string
    title: string
    defaultView: BoardDefaultView | null
    viewPreset: BoardViewPreset | null
  }>
  counts: {
    boards: number
    lists: number
    cards: number
    subtasks: number
    checklists: number
    checkItems: number
    comments: number
    attachments: number
    labels: number
    dependencies: number
    customFields: number
    customValues: number
    membersCreated: number
    activity: number
  }
  warnings: string[]
}

export interface ImportJobSummary {
  id: string
  sourceKind: ImportSourceKind | string
  mode: ImportMode | string
  status: ImportJobStatus
  boardIds: string[]
  boardTitles: string[]
  warnings: string[]
  createdBy: string | null
  createdAt: string
  finishedAt: string | null
  canUndo: boolean
}

export interface BaselineEntry {
  cardId: string
  title: string
  startAt: string | null
  dueAt: string | null
}

export interface BoardBaseline {
  id: string
  boardId: string
  name: string
  entries: BaselineEntry[]
  createdBy: string | null
  createdAt: string
}

export interface ScheduleRepairChange {
  cardId: string
  title?: string
  startAt?: string | null
  dueAt?: string | null
}

export interface ScheduleRepairOption {
  title: string
  rationale: string
  changes: ScheduleRepairChange[]
}

export interface ScheduleRepairProposal {
  onTrack?: boolean
  summary: string
  impactDays: number
  source: 'ai' | 'heuristic'
  options: ScheduleRepairOption[]
}

export type RuleTriggerType = 'card_created' | 'card_moved' | 'due_date_set' | 'dependency_unblocked'
export type RuleActionType = 'move_to_list' | 'add_label' | 'assign_member' | 'set_due_complete' | 'set_custom_field' | 'notify_webhook'

export interface RuleCondition {
  listName?: string
  labelName?: string
  hasDueDate?: boolean
}

export interface RuleActionConfig {
  listName?: string
  labelName?: string
  memberName?: string
  dueComplete?: boolean
  fieldName?: string
  fieldValue?: string | number | boolean
  webhookUrl?: string
}

export interface BoardRule {
  id: string
  boardId: string
  name: string
  promptText: string
  enabled: boolean
  triggerType: RuleTriggerType
  condition: RuleCondition
  actionType: RuleActionType
  action: RuleActionConfig
  runCount: number
  lastRunAt: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
}

export interface SavedViewFilter {
  q?: string
  member?: string
  due?: string
  files?: boolean
  labels?: string[]
  sort?: string
}

export interface SavedView {
  id: string
  boardId: string
  name: string
  viewType: BoardDefaultView
  filter: SavedViewFilter
  createdBy: string | null
  createdAt: string
}

export interface MyWorkItem {
  cardId: string
  boardId: string
  boardTitle: string
  boardColor: string
  listId: string
  listTitle: string
  title: string
  startAt: string | null
  dueAt: string | null
  dueComplete: boolean
  percentComplete: number
  labels: Array<{ id: string; name: string; color: string }>
}

export interface MyWorkResponse {
  overdue: MyWorkItem[]
  dueSoon: MyWorkItem[]
  upcoming: MyWorkItem[]
  noDueDate: MyWorkItem[]
  total: number
}

export interface BoardIntakeForm {
  id: string | null
  boardId: string
  slug: string
  enabled: boolean
  targetListId: string | null
  title: string
  description: string
  allowDueDate: boolean
  fieldIds: string[]
  submitCount: number
  createdAt: string | null
  updatedAt: string | null
}

export interface PublicIntakeField {
  id: string
  name: string
  fieldType: CustomFieldType
  options: string[]
}

export interface PublicIntakeForm {
  slug: string
  title: string
  description: string
  allowDueDate: boolean
  fields: PublicIntakeField[]
}

export type WebhookPreset = 'generic' | 'slack' | 'teams'
export type WebhookSignatureFormat = 'woodstack' | 'stripe'
export type WebhookEventType =
  | 'card.created'
  | 'card.moved'
  | 'card.updated'
  | 'card.completed'
  | 'intake.submitted'
  | 'comment.created'
  | 'mention.created'
  | 'card.assigned'
  | 'card.unassigned'
  | 'webhook.test'

export interface WebhookDelivery {
  id: string
  webhookId: string
  boardId: string
  eventType: WebhookEventType | string
  statusCode: number | null
  ok: boolean
  durationMs: number
  error: string | null
  createdAt: string
}

export interface BoardWebhook {
  id: string
  boardId: string
  name: string
  url: string
  preset: WebhookPreset
  signatureFormat: WebhookSignatureFormat
  mentionedUserId: string | null
  /** Same person filter as mentionedUserId. */
  assignedUserId?: string | null
  events: WebhookEventType[]
  enabled: boolean
  hasSecret: boolean
  createdBy: string | null
  createdAt: string
  updatedAt: string
  lastDelivery?: WebhookDelivery | null
}

// Sprint #4: Agent Approval Gates (Control Plane) & Unified Audit Log
export type ApprovalGateKey = 'schedule_shift' | 'move_done_blocked' | 'delete_card' | 'bulk_update'
export type AgentPolicyMode = 'inherit' | 'custom' | 'all_writes' | 'trusted'

export interface ApprovalPolicyGates {
  schedule_shift: boolean
  move_done_blocked: boolean
  delete_card: boolean
  bulk_update: boolean
}

export interface AgentApprovalOverride {
  mode: AgentPolicyMode
  gates?: Partial<ApprovalPolicyGates>
}

export interface WorkspaceApprovalPolicy {
  gates: ApprovalPolicyGates
  updatedAt: string | null
  updatedBy: string | null
}

export interface BoardApprovalPolicy {
  boardId: string
  mode: 'inherit' | 'custom'
  gates: ApprovalPolicyGates
  effectiveGates: ApprovalPolicyGates
  updatedAt: string | null
  updatedBy: string | null
}

export type ProposalStatus = 'pending' | 'approved' | 'rejected' | 'undone' | 'expired'
export type ProposalActionType = 'schedule_shift' | 'move_done_blocked' | 'delete_card' | 'bulk_update' | 'agent_write'
export type ProposalOperation =
  | 'update_card'
  | 'move_card'
  | 'archive_card'
  | 'delete_card'
  | 'archive_list_cards'
  | 'archive_list'
  | 'delete_list'
  | 'archive_board'
  | 'delete_board'
  | 'apply_ai_plan'
  | 'create_webhook'
  | 'update_webhook'
  | 'delete_webhook'
  | 'create_rule'
  | 'update_rule'
  | 'delete_rule'
  | 'create_dependency'
  | 'delete_dependency'
  | 'replace_predecessors'
  | 'apply_schedule'
  | 'bulk_update'
  | 'create_card'
  | 'copy_card'
  | 'bulk_move_cards'
  | 'bulk_copy_cards'
  | 'agent_change'

export interface AgentProposal {
  id: string
  workspaceId: string
  boardId: string | null
  boardTitle: string | null
  cardId: string | null
  cardTitle: string | null
  agentMemberId: string
  agentName: string
  agentUsername: string
  actionType: ProposalActionType
  operation: ProposalOperation
  status: ProposalStatus
  summary: string
  payload: Record<string, unknown>
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  decidedByMemberId: string | null
  decidedByName: string | null
  decidedAt: string | null
  decisionNote: string | null
  appliedAt: string | null
  undoneByMemberId: string | null
  undoneByName: string | null
  undoneAt: string | null
  createdAt: string
}

export interface PendingApprovalResponse {
  pending_approval: true
  proposal_id: string
  status: 'pending'
  action_type: ProposalActionType
  summary: string
  diff: {
    before: Record<string, unknown> | null
    after: Record<string, unknown> | null
  }
  message: string
}

export type AuditActorType = 'human' | 'agent' | 'system'

export interface AuditLogEntry {
  id: number
  workspaceId: string
  actorMemberId: string | null
  actorType: AuditActorType
  actorName: string
  approverMemberId: string | null
  approverName: string | null
  boardId: string | null
  boardTitle: string | null
  cardId: string | null
  proposalId: string | null
  actionType: string
  summary: string
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  createdAt: string
}

// Control Tower Home Screen + Live Comms (ATC Radio)
export interface ControlTowerWorkStrip {
  session: ActiveWorkSession | null
  boardId: string
  boardTitle: string
  boardAccentKey: string
  boardAccentHex: string
  cardId: string
  cardNumber: number
  cardKey: string
  cardTitle: string
  listTitle: string
  startAt: string | null
  dueAt: string | null
  status: 'working' | 'waiting_gate' | 'blocked' | 'queued'
  gateId?: string
  actorMemberId: string | null
  actorName: string | null
  actorType: 'human' | 'agent'
  actionText: string
}

export type ControlTowerFlightStrip = ControlTowerWorkStrip

export type ControlTowerExceptionKind = 'overdue' | 'due_soon' | 'blocked' | 'webhook_failed'

export interface ControlTowerException {
  id: string
  kind: ControlTowerExceptionKind
  severity: 'critical' | 'warning'
  boardId: string
  boardTitle: string
  boardAccentHex: string
  cardId: string | null
  cardKey: string | null
  title: string
  detail: string
  timestampIso: string
}

export type ControlTowerAnomaly = ControlTowerException

export interface BoardSectorSummary {
  id: string
  title: string
  color: string
  theme: string
  accentKey: string
  accent: string
  starred: boolean
  humanCount: number
  agentCount: number
  wip: number
  blocked: number
  done: number
  total: number
  progressPct: number
  nextTarget: string | null
}

export type ControlTowerSector = BoardSectorSummary

export type AgentOperationalState = 'working' | 'waiting_gate' | 'idle' | 'paused'

export interface AgentFleetStatus {
  memberId: string
  displayName: string
  username: string
  roleLabel: string
  connectedVia: 'mcp_oauth' | 'webhook' | 'api_key'
  state: AgentOperationalState
  paused: boolean
  activeCardId?: string | null
  activeCardKey?: string | null
  activeCardTitle?: string | null
  activeBoardId?: string | null
  activeActionText?: string | null
  pendingProposalId?: string | null
  lastHeartbeatIso: string
}

export type ControlTowerFleetAgent = AgentFleetStatus

export type CommsFrequency =
  | { kind: 'directed'; agentMemberId: string; cardId?: string }
  | { kind: 'sector'; boardId: string }
  | { kind: 'all' }

export type CommsIntentClass =
  | 'routine'
  | 'bulk_update'
  | 'schedule_shift'
  | 'move_done_blocked'
  | 'delete_card'
  | 'deploy'
  | 'external_send'
  | 'permission_change'
  | 'all_call'

export type CommsInputMode = 'ptt' | 'open_mic' | 'text' | 'voice'
export type CommsVoiceMode = 'full' | 'alert_only' | 'muted'

export interface CommsTransmission {
  id: string
  workspaceId: string
  senderMemberId: string
  senderName: string
  senderType: 'human' | 'agent'
  direction: 'tx' | 'rx'
  frequency: CommsFrequency
  boardId: string | null
  cardId: string | null
  commentId: string | null
  inputMode: CommsInputMode
  transcript: string
  intentClass: CommsIntentClass
  proposalId: string | null
  parentTransmissionId: string | null
  createdAt: string
}

export type CommsEvent =
  | { type: 'comms.partial'; transmissionId: string; transcript: string }
  | { type: 'comms.tx'; transmission: CommsTransmission }
  | { type: 'comms.delivered'; transmissionId: string; recipients: string[] }
  | {
      type: 'comms.readback'
      transmissionId: string
      transmission?: CommsTransmission
      agentMemberId: string
      agentName?: string
      boardId?: string | null
      cardId?: string | null
      text: string
      audioUrl?: string | null
      intent: CommsIntentClass
      proposalId?: string | null
      proposal?: AgentProposal | null
    }
  | { type: 'comms.readback_queued'; agentMemberId: string; transmissionId: string; queuedCount: number }
  | { type: 'comms.floor'; holder: 'human' | string | null }
  | { type: 'comms.resolved'; transmissionId: string; proposalId?: string | null; resolution: 'approved' | 'cancelled' | 'executed' | 'undone' }

/**
 * Pluggable client voice transport interface.
 * Default implementation uses browser-native Web Speech API (SpeechRecognition + SpeechSynthesis).
 * Future BYOAI / WebRTC / Whisper+TTS providers can implement this interface cleanly.
 */
export interface VoiceTransportCallbacks {
  onPartial?: (transcript: string) => void
  onFinal?: (transcript: string) => void
  onLevel?: (level: number) => void
  onError?: (reason: 'unsupported' | 'permission_denied' | 'network' | 'aborted' | 'other', detail?: string) => void
  onEnd?: () => void
}

export interface VoiceTransport {
  readonly id: string
  readonly sttSupported: boolean
  readonly ttsSupported: boolean
  startListening(callbacks: VoiceTransportCallbacks): boolean
  stopListening(): void
  abortListening(): void
  speak(text: string, opts?: { onEnd?: () => void; rate?: number }): boolean
  cancelSpeech(): void
}

export interface ControlTowerTelemetry {
  activeMcpCount: number
  shippedTodayCount: number
  pendingGatesCount: number
  anomalyCount: number
  activeWorkCount: number
  totalWip: number
}

export interface ControlTowerSnapshot {
  serverTimeIso: string
  telemetry: ControlTowerTelemetry
  shippedTodayCount: number
  activeWork: ControlTowerWorkStrip[]
  pendingGates: AgentProposal[]
  exceptions: ControlTowerException[]
  sectors: BoardSectorSummary[]
  agentFleet: AgentFleetStatus[]
  auditTape: AuditLogEntry[]
  recentComms: CommsTransmission[]
}
