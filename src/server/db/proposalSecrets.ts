import type { Db } from './sqlite'
import { badRequest, conflict } from '../util/errors'
import { decryptSecret, encryptSecret } from '../services/aiProviders'

type Obj = Record<string, unknown>

function isObj(v: unknown): v is Obj {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function has(v: unknown, key: string): boolean {
  return isObj(v) && Object.prototype.hasOwnProperty.call(v, key)
}

/** Validates a caller-supplied webhook signing secret without changing it. */
export function validateWebhookSecret(value: unknown): string {
  if (typeof value !== 'string') {
    throw badRequest('secret must be text between 8 and 200 characters. Omit secret to generate one.')
  }
  if (value.trim().length === 0) {
    throw badRequest('secret must not be empty or only whitespace. Omit secret to generate one.')
  }
  if (value !== value.trim()) {
    throw badRequest('secret must not start or end with whitespace. Internal whitespace is allowed.')
  }
  if (value.length < 8) throw badRequest('secret must be at least 8 characters')
  if (value.length > 200) throw badRequest('secret must be at most 200 characters')
  return value
}

const CREDENTIAL_KEYS = new Set([
  'secret', 'secrets', 'secretenc', 'signingsecret', 'webhooksecret', 'clientsecret',
  'password', 'passwd', 'pwd', 'apikey', 'apisecret', 'privatekey', 'accesskey', 'secretkey',
  'token', 'accesstoken', 'refreshtoken', 'authtoken', 'bearertoken', 'apitoken',
  'authorization', 'credentials', 'credential', 'headers',
])

function isCredentialKey(key: string): boolean {
  return CREDENTIAL_KEYS.has(key.toLowerCase().replace(/[^a-z0-9]/g, ''))
}

/** Automation rules and saved views have no credential fields. Reject unsupported ones before storing them. */
export function rejectCredentialFields(value: unknown, location: string, depth = 0): void {
  if (!value || typeof value !== 'object') return
  if (depth > 100) throw badRequest(location + ' is nested too deeply')
  if (Array.isArray(value)) {
    for (const item of value) rejectCredentialFields(item, location, depth + 1)
    return
  }
  for (const [key, item] of Object.entries(value)) {
    if (isCredentialKey(key)) {
      throw badRequest(location + ' does not support credential fields or custom headers. Remove that field and try again.')
    }
    rejectCredentialFields(item, location, depth + 1)
  }
}

function strip(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strip)
  if (!isObj(value)) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !isCredentialKey(key))
      .map(([key, item]) => [key, strip(item)]),
  )
}

const WEBHOOK_OPS = new Set(['create_webhook', 'update_webhook', 'delete_webhook'])
const RULE_OPS = new Set(['create_rule', 'update_rule', 'delete_rule'])
const SCOPED_OPS = [...WEBHOOK_OPS, ...RULE_OPS]

export function isSecretRelevantProposal(operation: string, payload: unknown): boolean {
  if (WEBHOOK_OPS.has(operation) || RULE_OPS.has(operation)) return true
  return operation === 'agent_change' && isObj(payload) && payload.kind === 'create_saved_view'
}

/** Removes credential fields from integration proposals. Other board content (cards, custom fields) is left alone. */
export function redactProposalData(operation: string, relevant: boolean, value: Obj | null): Obj | null {
  if (!value || !relevant) return value
  return strip(value) as Obj
}

function parse(raw: string | null | undefined): unknown {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export function relevantStoredProposal(operation: string, payloadJson: string): boolean {
  return SCOPED_OPS.includes(operation) || (operation === 'agent_change' && isSecretRelevantProposal(operation, parse(payloadJson)))
}

export interface ProtectedProposal {
  payload: Obj
  before: Obj | null
  after: Obj | null
  secretEnc: string | null
}

/** Separates a caller-supplied webhook secret from the readable proposal. */
export function protectProposal(
  operation: string,
  payload: Obj,
  before: Obj | null,
  after: Obj | null,
): ProtectedProposal {
  if (!isSecretRelevantProposal(operation, payload)) return { payload, before, after, secretEnc: null }
  let secretEnc: string | null = null
  let customSecret = false
  if (operation === 'create_webhook' && isObj(payload.input) && has(payload.input, 'secret') && payload.input.secret !== undefined) {
    secretEnc = encryptSecret(validateWebhookSecret(payload.input.secret))
    customSecret = true
  }
  if (operation === 'update_webhook') assertNoWebhookSecretUpdate(payload.patch)
  const clean = strip(payload) as Obj
  if (operation === 'create_webhook') {
    delete clean.customSecret
    delete clean.customSecretUnavailable
    if (customSecret) clean.customSecret = true
  }
  return {
    payload: clean,
    before: redactProposalData(operation, true, before),
    after: redactProposalData(operation, true, after),
    secretEnc,
  }
}

export function storeProposalSecret(db: Db, proposalId: string, secretEnc: string | null): void {
  if (secretEnc !== null) {
    db.run('INSERT INTO agent_proposal_secrets (proposal_id, secret_enc) VALUES (?, ?)', [proposalId, secretEnc])
  }
}

export function assertNoWebhookSecretUpdate(patch: unknown): void {
  if (has(patch, 'secret') && (patch as Obj).secret !== undefined) {
    throw badRequest('A webhook signing secret can only be set when the webhook is created. Create a new webhook to use a different secret.')
  }
  // Other credential aliases are not supported either.
  if (isObj(patch)) {
    for (const [key, value] of Object.entries(patch)) {
      if (key !== 'secret' && value !== undefined && isCredentialKey(key)) {
        throw badRequest('Webhooks do not support custom credential fields or headers')
      }
    }
  }
}

const UNAVAILABLE =
  'The custom webhook secret for this proposal is unavailable or invalid. Reject this proposal and submit a new webhook request.'

/** Restores the original caller-supplied secret for approval, or fails without generating a replacement. */
export function webhookInputForApproval(db: Db, proposalId: string, payload: Obj): Obj {
  const input = isObj(payload.input) ? payload.input : {}
  if (payload.customSecretUnavailable === true) throw conflict(UNAVAILABLE)
  if (has(input, 'secret')) {
    // Legacy plaintext that has not been migrated yet. Never replace it with a generated secret.
    try {
      return { ...input, secret: validateWebhookSecret(input.secret) }
    } catch {
      throw conflict(UNAVAILABLE)
    }
  }
  if (payload.customSecret === true) {
    const stored = db.get<{ secret_enc: string }>('SELECT secret_enc FROM agent_proposal_secrets WHERE proposal_id = ?', [proposalId])
    const secret = stored ? decryptSecret(stored.secret_enc) : null
    if (secret === null) throw conflict(UNAVAILABLE)
    try {
      return { ...input, secret: validateWebhookSecret(secret) }
    } catch {
      throw conflict(UNAVAILABLE)
    }
  }
  return input
}

/**
 * Idempotent cleanup of plaintext credentials left by earlier versions.
 * Pending webhook proposals keep a valid custom secret in encrypted storage.
 */
export function cleanLegacyProposalSecrets(db: Db): number {
  const previous = db.get<{ secure_delete: number }>('PRAGMA secure_delete')?.secure_delete ?? 0
  let changed = 0

  const cleanJson = (raw: string | null): string | null => {
    const parsed = parse(raw)
    if (!parsed || typeof parsed !== 'object') return raw
    const original = JSON.stringify(parsed)
    const cleaned = JSON.stringify(strip(parsed))
    return original === cleaned ? raw : cleaned
  }

  // Queries first keep normal startups free of write transactions.
  const proposals = db.all<{ id: string; operation: string; status: string; payload_json: string; before_json: string | null; after_json: string | null }>(
    "SELECT id, operation, status, payload_json, before_json, after_json FROM agent_proposals WHERE operation IN ('create_webhook','update_webhook','delete_webhook','create_rule','update_rule','delete_rule') OR (operation = 'agent_change' AND payload_json LIKE '%create_saved_view%')",
  ).filter((p) => relevantStoredProposal(p.operation, p.payload_json))

  db.exec('PRAGMA secure_delete = ON')
  try {
    db.tx(() => {
      for (const p of proposals) {
        const payload = parse(p.payload_json)
        let payloadJson = p.payload_json
        if (isObj(payload)) {
          const clean = strip(payload) as Obj
          if (p.operation === 'create_webhook' && p.status === 'pending' && isObj(payload.input) && has(payload.input, 'secret')) {
            clean.customSecret = true
            try {
              const secret = validateWebhookSecret(payload.input.secret)
              db.run(
                'INSERT INTO agent_proposal_secrets (proposal_id, secret_enc) VALUES (?, ?) ON CONFLICT(proposal_id) DO UPDATE SET secret_enc = excluded.secret_enc',
                [p.id, encryptSecret(secret)],
              )
            } catch (err) {
              // Only validation errors make the proposal unapprovable. Encryption failures must roll back.
              if (err instanceof Error && 'status' in err && (err as { status: unknown }).status === 400) {
                clean.customSecretUnavailable = true
                db.run('DELETE FROM agent_proposal_secrets WHERE proposal_id = ?', [p.id])
              } else {
                throw err
              }
            }
          }
          const cleaned = JSON.stringify(clean)
          if (cleaned !== JSON.stringify(payload)) payloadJson = cleaned
        }
        const before = cleanJson(p.before_json)
        const after = cleanJson(p.after_json)
        if (payloadJson !== p.payload_json || before !== p.before_json || after !== p.after_json) {
          db.run('UPDATE agent_proposals SET payload_json = ?, before_json = ?, after_json = ? WHERE id = ?', [
            payloadJson, before, after, p.id,
          ])
          changed++
        }
      }

      const ids = new Set(proposals.map((p) => p.id))
      if (ids.size) {
        const audits = db.all<{ id: number; proposal_id: string; before_json: string | null; after_json: string | null }>(
          "SELECT id, proposal_id, before_json, after_json FROM audit_log WHERE proposal_id IS NOT NULL AND proposal_id IN (SELECT id FROM agent_proposals WHERE operation IN ('create_webhook','update_webhook','delete_webhook','create_rule','update_rule','delete_rule','agent_change'))",
        )
        for (const a of audits) {
          if (!ids.has(a.proposal_id)) continue
          const before = cleanJson(a.before_json)
          const after = cleanJson(a.after_json)
          if (before !== a.before_json || after !== a.after_json) {
            db.run('UPDATE audit_log SET before_json = ?, after_json = ? WHERE id = ?', [before, after, a.id])
            changed++
          }
        }
      }

      const admin = db.all<{ id: number; details: string }>("SELECT id, details FROM admin_audit_log WHERE action LIKE 'webhook.%'")
      for (const a of admin) {
        const details = cleanJson(a.details)
        if (details !== a.details) {
          db.run('UPDATE admin_audit_log SET details = ? WHERE id = ?', [details, a.id])
          changed++
        }
      }

      // These unsupported fields were also stored on the resulting rules and saved views.
      for (const rule of db.all<{ id: string; condition_json: string; action_json: string }>('SELECT id, condition_json, action_json FROM board_rules')) {
        const condition = cleanJson(rule.condition_json)
        const action = cleanJson(rule.action_json)
        if (condition !== rule.condition_json || action !== rule.action_json) {
          db.run('UPDATE board_rules SET condition_json = ?, action_json = ? WHERE id = ?', [condition, action, rule.id])
          changed++
        }
      }
      for (const view of db.all<{ id: string; filter_json: string }>('SELECT id, filter_json FROM saved_views')) {
        const filter = cleanJson(view.filter_json)
        if (filter !== view.filter_json) {
          db.run('UPDATE saved_views SET filter_json = ? WHERE id = ?', [filter, view.id])
          changed++
        }
      }

      db.run("DELETE FROM agent_proposal_secrets WHERE proposal_id NOT IN (SELECT id FROM agent_proposals WHERE status = 'pending')")
    })
  } finally {
    db.exec('PRAGMA secure_delete = ' + (previous === 2 ? 'FAST' : previous ? 'ON' : 'OFF'))
  }

  if (changed > 0) {
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // The logical cleanup has committed; a busy checkpoint does not undo it.
    }
  }
  return changed
}
