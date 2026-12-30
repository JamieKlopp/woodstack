import type { CustomFieldType, CustomFieldValue, ImportMode, ImportSourceSummary, Visibility } from '../../shared/types'
import { LABEL_COLOR_KEYS } from '../../shared/palette'
import { normalizeUsername } from '../../shared/mentions'
import { badRequest } from '../util/errors'
import { newId } from '../util/ids'
import type {
  ImportAdapter,
  ImportBundleAttachment,
  ImportBundleBoard,
  ImportBundleCard,
  ImportBundleChecklist,
  ImportBundleComment,
  ImportBundleCustomFieldDef,
  ImportBundleLabel,
  ImportBundleList,
  ImportBundleMember,
  ImportFetchOptions,
  WaypointImportBundle,
} from './types'

const LABEL_MAP: Record<string, string> = {
  green: 'green',
  yellow: 'yellow',
  orange: 'orange',
  red: 'red',
  purple: 'purple',
  blue: 'blue',
  sky: 'sky',
  lime: 'lime',
  pink: 'pink',
  black: 'gray',
  gray: 'gray',
}

type Raw = Record<string, unknown>

function isObj(v: unknown): v is Raw {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}
function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}
function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}
function flag(v: unknown): boolean {
  return v === true || v === 1 || v === 'true'
}
function time(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return null
  const t = Date.parse(v)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}
function clip(v: string, max: number): string {
  return v.replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * Trello's REST API returns uploaded attachment download URLs on https://trello.com/1/...,
 * which rejects OAuth Authorization headers unless routed through https://api.trello.com/1/...
 */
export function trelloAttachmentDownloadUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase()
    if ((host === 'trello.com' || host === 'www.trello.com') && parsed.pathname.startsWith('/1/')) {
      parsed.hostname = 'api.trello.com'
      return parsed.toString()
    }
  } catch {
    /* keep rawUrl */
  }
  return rawUrl
}

function ensureMemberStub(map: Map<string, ImportBundleMember>, id: string) {
  if (!id || map.has(id)) return
  const suffix = id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-8) || String(map.size + 1)
  map.set(id, { sourceId: id, username: 'imported' + suffix, fullName: 'Imported member', email: null, isBoardAdmin: false })
}

function mapTrelloCustomFieldType(rawType: string): CustomFieldType {
  switch (rawType.toLowerCase()) {
    case 'number':
      return 'number'
    case 'date':
      return 'date'
    case 'checkbox':
      return 'checkbox'
    case 'list':
      return 'select'
    default:
      return 'text'
  }
}

export function normalizeSingleTrelloBoard(
  value: unknown,
  membersById: Map<string, ImportBundleMember>,
  warnings: string[],
  opts?: { legacyCustomFieldsNotice?: boolean },
): ImportBundleBoard {
  if (!isObj(value)) throw badRequest('This file is not a board export. Choose the JSON export of a single board.')
  if (!Array.isArray(value.lists) || !Array.isArray(value.cards)) {
    throw badRequest('This file is not a board export. It needs lists and cards.')
  }

  const permission = str(isObj(value.prefs) ? value.prefs.permissionLevel : '')
  let suggestedVisibility: Visibility = 'workspace'
  if (permission === 'private') suggestedVisibility = 'private'
  if (permission === 'public') warnings.push('The export was world-visible. This copy stays inside the workspace.')

  const adminIds = new Set<string>()
  for (const m of arr(value.memberships)) {
    if (!isObj(m)) continue
    const id = str(m.idMember)
    if (id && (m.memberType === 'admin' || m.memberType === 'owner')) adminIds.add(id)
  }
  const takeMember = (m: Raw, admin = false) => {
    const sourceId = str(m.id)
    if (!sourceId) return
    const fullName = clip(str(m.fullName) || str(m.username) || 'Imported member', 80)
    const username = normalizeUsername(str(m.username) || fullName) || 'member' + (membersById.size + 1)
    const prev = membersById.get(sourceId)
    membersById.set(sourceId, {
      sourceId,
      username: prev?.username || username,
      fullName: prev?.fullName || fullName,
      email: prev?.email ?? (str(m.email) || null),
      isBoardAdmin: admin || prev?.isBoardAdmin || adminIds.has(sourceId) || m.memberType === 'admin',
    })
  }
  for (const m of arr(value.members)) if (isObj(m)) takeMember(m)

  // Parse Trello customFields definitions
  const customFields: ImportBundleCustomFieldDef[] = []
  const optionTextById = new Map<string, string>()
  const rawCustomFields = arr(value.customFields).filter(isObj)
  rawCustomFields.forEach((cf, idx) => {
    const cfId = str(cf.id) || 'cf_' + (idx + 1)
    const cfName = clip(str(cf.name) || 'Custom field ' + (idx + 1), 120)
    const fieldType = mapTrelloCustomFieldType(str(cf.type))
    const options: string[] = []
    for (const opt of arr(cf.options)) {
      if (!isObj(opt)) continue
      const optId = str(opt.id)
      const val = isObj(opt.value) ? str(opt.value.text) : str(opt.value)
      if (val) {
        options.push(val)
        if (optId) optionTextById.set(optId, val)
      }
    }
    customFields.push({
      sourceId: cfId,
      name: cfName,
      fieldType,
      options,
      position: num(cf.pos, (idx + 1) * 1024),
    })
  })
  if (rawCustomFields.length > 0 && opts?.legacyCustomFieldsNotice) {
    warnings.push(rawCustomFields.length + ' custom fields will be imported into board custom fields.')
  }

  const labels: ImportBundleLabel[] = []
  const seenLabels = new Set<string>()
  const takeLabel = (l: Raw) => {
    const sourceId = str(l.id)
    if (!sourceId || seenLabels.has(sourceId)) return
    seenLabels.add(sourceId)
    const color = LABEL_MAP[str(l.color).toLowerCase()] ?? 'gray'
    labels.push({ sourceId, name: clip(str(l.name), 60), color: LABEL_COLOR_KEYS.includes(color) ? color : 'gray' })
  }
  for (const l of arr(value.labels)) if (isObj(l)) takeLabel(l)

  const lists: ImportBundleList[] = []
  arr(value.lists).forEach((l, i) => {
    if (!isObj(l) || !str(l.id)) return
    lists.push({
      sourceId: str(l.id),
      name: clip(str(l.name) || 'List', 120),
      pos: num(l.pos, (i + 1) * 1024),
      closed: flag(l.closed),
    })
  })
  lists.sort((a, b) => a.pos - b.pos)

  const createdAt = new Map<string, string>()
  const actions = arr(value.actions).filter(isObj)
  for (const action of actions) {
    if (str(action.type) !== 'createCard' && str(action.type) !== 'copyCard') continue
    const data = isObj(action.data) ? action.data : {}
    const card = isObj(data.card) ? data.card : {}
    const id = str(card.id)
    const date = time(action.date)
    if (id && date && !createdAt.has(id)) createdAt.set(id, date)
    if (isObj(action.memberCreator)) takeMember(action.memberCreator)
  }

  const cards: ImportBundleCard[] = []
  let skipped = 0
  for (const [i, c] of arr(value.cards).entries()) {
    if (!isObj(c) || !str(c.id) || !str(c.idList)) {
      skipped++
      continue
    }
    if (!lists.some((l) => l.sourceId === str(c.idList))) {
      skipped++
      continue
    }
    const attachments: ImportBundleAttachment[] = []
    for (const a of arr(c.attachments)) {
      if (!isObj(a) || !str(a.url)) continue
      attachments.push({
        sourceId: str(a.id) || newId('at'),
        name: clip(str(a.name) || 'Attachment', 180),
        url: str(a.url).slice(0, 2000),
        mime: str(a.mimeType).slice(0, 120) || null,
        bytes: typeof a.bytes === 'number' ? a.bytes : null,
        date: time(a.date),
        isUpload: a.isUpload === true,
      })
    }
    for (const l of arr(c.labels)) if (isObj(l)) takeLabel(l)
    for (const id of arr(c.idMembers)) if (typeof id === 'string') ensureMemberStub(membersById, id)

    const customValues: Record<string, CustomFieldValue> = {}
    for (const item of arr(c.customFieldItems)) {
      if (!isObj(item)) continue
      const fieldId = str(item.idCustomField)
      if (!fieldId) continue
      const idValue = str(item.idValue)
      if (idValue && optionTextById.has(idValue)) {
        customValues[fieldId] = optionTextById.get(idValue)!
        continue
      }
      if (isObj(item.value)) {
        if (typeof item.value.text === 'string') customValues[fieldId] = item.value.text
        else if (typeof item.value.number === 'string' || typeof item.value.number === 'number') {
          const n = Number(item.value.number)
          if (Number.isFinite(n)) customValues[fieldId] = n
        } else if (typeof item.value.date === 'string') customValues[fieldId] = item.value.date
        else if (typeof item.value.checked === 'string' || typeof item.value.checked === 'boolean') {
          customValues[fieldId] = item.value.checked === true || item.value.checked === 'true'
        }
      }
    }

    const idShort = typeof c.idShort === 'number' && c.idShort > 0 ? Math.floor(c.idShort) : null
    const coverObj = isObj(c.cover) ? c.cover : null
    const coverAttachmentSourceId = str(c.idAttachmentCover) || (coverObj ? str(coverObj.idAttachment) : '') || null
    cards.push({
      sourceId: str(c.id),
      name: clip(str(c.name) || 'Untitled', 500),
      desc: str(c.desc).slice(0, 50000),
      listSourceId: str(c.idList),
      pos: num(c.pos, (i + 1) * 1024),
      closed: flag(c.closed),
      due: time(c.due),
      dueComplete: flag(c.dueComplete),
      start: time(c.start),
      idShort,
      shortLink: str(c.shortLink) || null,
      memberSourceIds: arr(c.idMembers).filter((x): x is string => typeof x === 'string'),
      labelSourceIds: arr(c.idLabels).filter((x): x is string => typeof x === 'string'),
      attachments,
      coverAttachmentSourceId,
      customValues,
      createdAt: createdAt.get(str(c.id)) ?? time(c.dateLastActivity) ?? null,
      updatedAt: time(c.dateLastActivity) ?? createdAt.get(str(c.id)) ?? null,
    })
  }
  if (skipped) warnings.push(skipped + ' cards were skipped because their list was missing.')

  const checklists: ImportBundleChecklist[] = []
  const takeChecklist = (cl: Raw) => {
    const cardId = str(cl.idCard)
    const sourceId = str(cl.id)
    if (!cardId || !sourceId) return
    checklists.push({
      sourceId,
      cardSourceId: cardId,
      name: clip(str(cl.name) || 'Checklist', 200),
      pos: num(cl.pos, (checklists.length + 1) * 1024),
      items: arr(cl.checkItems).flatMap((item, n) => {
        if (!isObj(item)) return []
        return [
          {
            sourceId: str(item.id) || sourceId + ':' + n,
            name: clip(str(item.name) || 'Item', 1000),
            pos: num(item.pos, (n + 1) * 1024),
            checked: str(item.state) === 'complete' || flag(item.checked),
          },
        ]
      }),
    })
  }
  for (const cl of arr(value.checklists)) if (isObj(cl)) takeChecklist(cl)
  if (checklists.length === 0) {
    for (const c of arr(value.cards)) {
      if (!isObj(c)) continue
      for (const cl of arr(c.checklists)) if (isObj(cl)) takeChecklist({ ...cl, idCard: cl.idCard ?? c.id })
    }
  }

  const comments: ImportBundleComment[] = []
  for (const action of actions) {
    if (str(action.type) !== 'commentCard') continue
    const data = isObj(action.data) ? action.data : {}
    const card = isObj(data.card) ? data.card : {}
    const text = str(data.text).slice(0, 20000)
    if (!str(card.id) || !text) continue
    const creator = isObj(action.memberCreator) ? action.memberCreator : {}
    if (isObj(action.memberCreator)) takeMember(action.memberCreator)
    comments.push({
      sourceId: str(action.id) || newId('cm'),
      cardSourceId: str(card.id),
      memberSourceId: str(creator.id) || null,
      authorName: clip(str(creator.fullName) || str(creator.username), 80) || null,
      text,
      date: time(action.date),
    })
  }
  if (comments.length > 10000) {
    comments.length = 10000
    warnings.push('Only the first 10,000 comments were imported.')
  }

  const uploads = cards.reduce((n, c) => n + c.attachments.filter((a) => a.isUpload && !a.data).length, 0)
  if (uploads) {
    warnings.push(
      uploads + ' uploaded files are kept as links. The export does not include the file bytes, so covers cannot be rebuilt from them.',
    )
  }

  return {
    sourceId: str(value.id) || null,
    name: clip(str(value.name) || 'Imported board', 200),
    desc: str(value.desc).slice(0, 5000),
    shortLink: str(value.shortLink) || null,
    url: str(value.url) || null,
    closed: flag(value.closed),
    suggestedVisibility,
    defaultView: 'board',
    viewPreset: 'trello',
    lists,
    cards,
    labels,
    customFields,
    dependencies: [],
    checklists,
    comments,
    actions,
  }
}

export const trelloAdapter: ImportAdapter = {
  id: 'trello',
  label: 'Trello',
  modes: ['file', 'api_token'],

  detect({ filename, content }) {
    if (typeof content === 'string') {
      const trimmed = content.trim()
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false
      try {
        const parsed = JSON.parse(trimmed) as unknown
        return isObj(parsed) && Array.isArray(parsed.lists) && Array.isArray(parsed.cards)
      } catch {
        return false
      }
    }
    if (isObj(content) && Array.isArray(content.lists) && Array.isArray(content.cards)) return true
    if (filename && filename.toLowerCase().endsWith('.json')) return isObj(content) && 'lists' in content && 'cards' in content
    return false
  },

  normalize(input: unknown, context?: { filename?: string; mode?: ImportMode }): WaypointImportBundle {
    let parsed = input
    if (typeof input === 'string') {
      try {
        parsed = JSON.parse(input) as unknown
      } catch {
        throw badRequest('Invalid Trello JSON export')
      }
    }
    const membersById = new Map<string, ImportBundleMember>()
    const warnings: string[] = []
    const items = Array.isArray(parsed) ? parsed : [parsed]
    if (items.length === 0) throw badRequest('No Trello boards found in export')
    const boards = items.map((item) => normalizeSingleTrelloBoard(item, membersById, warnings))
    return {
      sourceKind: 'trello',
      mode: context?.mode ?? 'file',
      boards,
      members: [...membersById.values()],
      warnings,
      unmappedFields: [],
    }
  },

  async listSources({ apiKey, apiToken, fetchImpl = fetch }): Promise<ImportSourceSummary[]> {
    const key = (apiKey ?? '').trim()
    const token = (apiToken ?? '').trim()
    if (!key || !token) throw badRequest('Trello API key and token are required')
    const url = new URL('https://api.trello.com/1/members/me/boards')
    url.searchParams.set('key', key)
    url.searchParams.set('token', token)
    url.searchParams.set('fields', 'id,name,desc,closed,url,shortLink')

    let res: Response
    try {
      res = await fetchImpl(url.toString(), { headers: { Accept: 'application/json' } })
    } catch {
      throw badRequest('Could not reach Trello API. Check network connectivity and try again.')
    }
    if (!res.ok) {
      throw badRequest('Trello API rejected the request (HTTP ' + res.status + '). Verify your API key and token.')
    }
    const data = (await res.json()) as unknown
    if (!Array.isArray(data)) throw badRequest('Unexpected response from Trello API')
    return data.filter(isObj).map((b) => ({
      id: str(b.id),
      name: clip(str(b.name) || 'Untitled board', 200),
      url: str(b.url) || null,
      closed: flag(b.closed),
      description: str(b.desc).slice(0, 500) || null,
    })).filter((b) => !!b.id)
  },

  async fetch(options: ImportFetchOptions): Promise<WaypointImportBundle> {
    const key = (options.apiKey ?? '').trim()
    const token = (options.apiToken ?? '').trim()
    const fetchImpl = options.fetchImpl ?? fetch
    if (!key || !token) throw badRequest('Trello API key and token are required')
    if (!options.boardIds.length) throw badRequest('Select at least one Trello board to import')

    const maxBytes = Math.max(1, options.maxUploadMb ?? 50) * 1024 * 1024
    const downloadAttachments = options.downloadAttachments !== false
    const membersById = new Map<string, ImportBundleMember>()
    const warnings: string[] = []
    const boards: ImportBundleBoard[] = []

    for (const boardId of options.boardIds) {
      const url = new URL('https://api.trello.com/1/boards/' + encodeURIComponent(boardId))
      url.searchParams.set('key', key)
      url.searchParams.set('token', token)
      url.searchParams.set('lists', 'all')
      url.searchParams.set('cards', 'all')
      url.searchParams.set('card_attachments', 'true')
      url.searchParams.set('card_customFieldItems', 'true')
      url.searchParams.set('customFields', 'true')
      url.searchParams.set('labels', 'all')
      url.searchParams.set('members', 'all')
      url.searchParams.set('memberships', 'all')
      url.searchParams.set('checklists', 'all')
      url.searchParams.set('actions', 'commentCard,createCard,copyCard,updateCard')
      url.searchParams.set('actions_limit', '1000')

      let res: Response
      try {
        res = await fetchImpl(url.toString(), { headers: { Accept: 'application/json' } })
      } catch {
        throw badRequest('Could not reach Trello API while fetching board ' + boardId)
      }
      if (!res.ok) {
        throw badRequest('Trello API failed to fetch board ' + boardId + ' (HTTP ' + res.status + ')')
      }
      const rawBoard = (await res.json()) as unknown
      const boardWarnings: string[] = []
      const board = normalizeSingleTrelloBoard(rawBoard, membersById, boardWarnings)

      // Download uploaded attachments if enabled, falling back to external link + warning on failure.
      // Trello's API requires OAuth-authenticated attachment downloads to hit api.trello.com/1/... rather than trello.com/1/...
      let downloadedCount = 0
      if (downloadAttachments) {
        const authHeader = 'OAuth oauth_consumer_key="' + key + '", oauth_token="' + token + '"'
        const downloadTargets: ImportBundleAttachment[] = []
        for (const card of board.cards) {
          for (const att of card.attachments) {
            if (!att.isUpload || !att.url) continue
            if (att.bytes && att.bytes > maxBytes) {
              warnings.push(
                'Attachment "' + att.name + '" exceeds the ' + Math.round(maxBytes / (1024 * 1024)) + ' MB upload limit and was kept as an external link.',
              )
              continue
            }
            downloadTargets.push(att)
          }
        }
        const downloadOne = async (att: ImportBundleAttachment) => {
          const primaryUrl = trelloAttachmentDownloadUrl(att.url)
          try {
            let attRes = await fetchImpl(primaryUrl, { headers: { Authorization: authHeader } })
            if (!attRes.ok && primaryUrl !== att.url) {
              attRes = await fetchImpl(att.url, { headers: { Authorization: authHeader } })
            }
            if (!attRes.ok) {
              warnings.push('Could not download attachment "' + att.name + '" (HTTP ' + attRes.status + '); kept as an external link.')
              return
            }
            const buf = new Uint8Array(await attRes.arrayBuffer())
            if (buf.byteLength > maxBytes) {
              warnings.push(
                'Attachment "' + att.name + '" exceeds the ' + Math.round(maxBytes / (1024 * 1024)) + ' MB upload limit and was kept as an external link.',
              )
              return
            }
            att.data = buf
            att.bytes = buf.byteLength
            if (!att.mime) att.mime = attRes.headers.get('content-type')?.split(';')[0]?.trim() || null
            downloadedCount++
          } catch {
            warnings.push('Could not download attachment "' + att.name + '"; kept as an external link.')
          }
        }
        const CONCURRENCY = 6
        for (let i = 0; i < downloadTargets.length; i += CONCURRENCY) {
          await Promise.all(downloadTargets.slice(i, i + CONCURRENCY).map(downloadOne))
        }
      }

      // Filter out the generic "file bytes not in export" warning if all uploads were downloaded
      const remainingUploads = board.cards.reduce((n, c) => n + c.attachments.filter((a) => a.isUpload && !a.data).length, 0)
      for (const w of boardWarnings) {
        if (downloadedCount > 0 && remainingUploads === 0 && w.includes('uploaded files are kept as links')) continue
        warnings.push(w)
      }
      boards.push(board)
    }

    return {
      sourceKind: 'trello',
      mode: 'api_token',
      boards,
      members: [...membersById.values()],
      warnings,
      unmappedFields: [],
    }
  },
}
