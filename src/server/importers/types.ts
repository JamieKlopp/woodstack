import type {
  BoardDefaultView,
  BoardViewPreset,
  CustomFieldType,
  CustomFieldValue,
  ImportMode,
  ImportSourceKind,
  ImportSourceSummary,
  Visibility,
} from '../../shared/types'

export interface ImportBundleMember {
  sourceId: string
  username: string
  fullName: string
  email?: string | null
  isBoardAdmin: boolean
}

export interface ImportBundleLabel {
  sourceId: string
  name: string
  color: string
}

export interface ImportBundleCustomFieldDef {
  sourceId: string
  name: string
  fieldType: CustomFieldType
  options?: string[]
  position?: number
}

export interface ImportBundleAttachment {
  sourceId: string
  name: string
  url: string
  mime: string | null
  bytes: number | null
  date: string | null
  isUpload: boolean
  /** Optional downloaded bytes (e.g. from Trello API pull). Never logged. */
  data?: Uint8Array | null
}

export interface ImportBundleChecklistItem {
  sourceId: string
  name: string
  pos: number
  checked: boolean
  due?: string | null
  assigneeSourceId?: string | null
}

export interface ImportBundleChecklist {
  sourceId: string
  cardSourceId: string
  name: string
  pos: number
  items: ImportBundleChecklistItem[]
}

export interface ImportBundleComment {
  sourceId: string
  cardSourceId: string
  memberSourceId: string | null
  authorName: string | null
  text: string
  date: string | null
}

export interface ImportBundleCardLink {
  fromSourceId: string
  toSourceId: string
}

export interface ImportBundleDependency {
  predecessorSourceId: string
  successorSourceId: string
  depType: 'FS' | 'SS' | 'FF' | 'SF'
  lagDays?: number
}

export interface ImportBundleCard {
  sourceId: string
  name: string
  desc: string
  listSourceId: string
  parentCardSourceId?: string | null
  pos: number
  closed: boolean
  due: string | null
  dueComplete: boolean
  start: string | null
  idShort: number | null
  shortLink: string | null
  memberSourceIds: string[]
  labelSourceIds: string[]
  attachments: ImportBundleAttachment[]
  coverAttachmentSourceId?: string | null
  customValues?: Record<string, CustomFieldValue>
  percentComplete?: number
  isMilestone?: boolean
  createdAt: string | null
  updatedAt: string | null
}

export interface ImportBundleList {
  sourceId: string
  name: string
  pos: number
  closed: boolean
  color?: string | null
}

export interface ImportBundleBoard {
  sourceId: string | null
  name: string
  desc: string
  shortLink: string | null
  url: string | null
  closed: boolean
  suggestedVisibility: Visibility
  defaultView?: BoardDefaultView | null
  viewPreset?: BoardViewPreset | null
  lists: ImportBundleList[]
  cards: ImportBundleCard[]
  labels: ImportBundleLabel[]
  customFields: ImportBundleCustomFieldDef[]
  dependencies: ImportBundleDependency[]
  links?: ImportBundleCardLink[]
  checklists: ImportBundleChecklist[]
  comments: ImportBundleComment[]
  actions?: Array<Record<string, unknown>>
}

export interface WaypointImportBundle {
  sourceKind: ImportSourceKind
  mode: ImportMode
  boards: ImportBundleBoard[]
  members: ImportBundleMember[]
  warnings: string[]
  unmappedFields: string[]
}

export interface ImportDetectInput {
  filename?: string
  mimeType?: string
  content: unknown
}

export interface ImportFetchOptions {
  apiKey?: string
  apiToken?: string
  boardIds: string[]
  downloadAttachments?: boolean
  maxUploadMb?: number
  fetchImpl?: typeof fetch
}

export interface ImportAdapter {
  id: ImportSourceKind
  label: string
  modes: ImportMode[]
  detect(input: ImportDetectInput): boolean
  listSources?(credentials: { apiKey?: string; apiToken?: string; fetchImpl?: typeof fetch }): Promise<ImportSourceSummary[]>
  fetch?(options: ImportFetchOptions): Promise<WaypointImportBundle>
  normalize(input: unknown, context?: { filename?: string; mode?: ImportMode }): WaypointImportBundle
}

export interface CommitBundleOptions {
  /** Override title for single-board imports, or per-board titles keyed by board sourceId or index string. */
  title?: string
  boardTitles?: Record<string, string>
  visibility?: Visibility
  defaultView?: BoardDefaultView | null
  viewPreset?: BoardViewPreset | null
  /** Member mapping: sourceId -> existing memberId | 'create' | 'skip'. */
  members?: Record<string, string>
}
