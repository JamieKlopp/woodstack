import fs from 'node:fs'
import path from 'node:path'
import type { Ctx } from './context'
import { badRequest } from './util/errors'
import { audit } from './services/admin'
import type { Actor } from './services/rows'
import { DEFAULT_ACCENT, isAccentKey, type AccentKey } from '../shared/accents'
import { brandingPayload, environmentDefaultAccent, environmentInstanceLabel, themePackLogoUrl } from './branding'

/**
 * Enterprise co-branding stored by workspace admins: an optional installation label and an optional
 * enterprise logo. Both are shown *beside* the Woodstack brand, which always stays visible.
 * Stored in the existing meta table (no schema change needed).
 */

export const INSTANCE_LABEL_MAX = 60
export const INSTANCE_LOGO_MAX_BYTES = 2 * 1024 * 1024
const LABEL_KEY = 'branding.instance_label'
const LOGO_KEY = 'branding.instance_logo'
const ACCENT_KEY = 'branding.default_accent'

interface StoredLogo {
  file: string
  mime: string
  version: number
}

function metaGet(ctx: Ctx, key: string): string | null {
  return ctx.db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', [key])?.value ?? null
}

function metaSet(ctx: Ctx, key: string, value: string | null): void {
  if (value === null) ctx.db.run('DELETE FROM meta WHERE key = ?', [key])
  else ctx.db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value])
}

/** Admin override for the installation label, or null when none is saved. */
export function adminInstanceLabel(ctx: Ctx): string | null {
  const v = metaGet(ctx, LABEL_KEY)?.trim()
  return v ? v.slice(0, INSTANCE_LABEL_MAX) : null
}

/** Effective label: admin override, else environment / theme pack default, else none. */
export function effectiveInstanceLabel(ctx: Ctx): string | null {
  return adminInstanceLabel(ctx) ?? environmentInstanceLabel()
}

function storedLogo(ctx: Ctx): StoredLogo | null {
  const raw = metaGet(ctx, LOGO_KEY)
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as StoredLogo
    if (typeof v.file === 'string' && /^logo-[a-z0-9]+\.(png|jpg|webp|gif)$/.test(v.file) && typeof v.mime === 'string') return v
  } catch {
    /* ignore corrupt value */
  }
  return null
}

export function brandingDir(ctx: Ctx): string {
  return path.join(ctx.config.dataDir, 'branding')
}

/** Enterprise logo URL (admin upload first, then a theme pack logo), or null. */
export function effectiveInstanceLogoUrl(ctx: Ctx): string | null {
  const logo = storedLogo(ctx)
  if (logo) return 'api/branding/logo?v=' + logo.version
  return themePackLogoUrl()
}

/** Admin override for the site default colorway, or null when none is saved. */
export function adminDefaultAccent(ctx: Ctx): AccentKey | null {
  const v = metaGet(ctx, ACCENT_KEY)?.trim().toLowerCase()
  if (!v) return null
  if (v === 'default') return 'coral-rose'
  return isAccentKey(v) ? v : null
}

/** Effective site colorway: admin override, else environment / theme pack default, else Coral-Rose. */
export function effectiveDefaultAccent(ctx: Ctx): AccentKey {
  return adminDefaultAccent(ctx) ?? environmentDefaultAccent() ?? DEFAULT_ACCENT
}

export function validateDefaultAccent(value: unknown): AccentKey | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw badRequest('Choose one of the eight Woodstack colorways')
  const v = value.trim().toLowerCase()
  if (!v) return null
  if (v === 'default') return 'coral-rose'
  if (isAccentKey(v)) return v
  throw badRequest('Choose one of the eight Woodstack colorways')
}

export function setAdminDefaultAccent(ctx: Ctx, actor: Actor, value: unknown) {
  const next = validateDefaultAccent(value)
  const before = effectiveDefaultAccent(ctx)
  metaSet(ctx, ACCENT_KEY, next)
  const after = effectiveDefaultAccent(ctx)
  audit(
    ctx,
    actor,
    next ? 'branding.colorway_set' : 'branding.colorway_cleared',
    null,
    next ? 'Set the site colorway to "' + next + '"' : 'Cleared the site colorway override (now "' + after + '")',
    { before, after, adminValue: next },
  )
  return adminBrandingState(ctx)
}

export function instanceBrandingPayload(ctx: Ctx): Record<string, unknown> {
  return brandingPayload({
    instanceLabel: effectiveInstanceLabel(ctx),
    instanceLogoUrl: effectiveInstanceLogoUrl(ctx),
    defaultAccent: effectiveDefaultAccent(ctx),
  })
}

/** Admin view: the effective values plus where the label and colorway come from. */
export function adminBrandingState(ctx: Ctx) {
  const admin = adminInstanceLabel(ctx)
  const env = environmentInstanceLabel()
  const adminAccent = adminDefaultAccent(ctx)
  const envAccent = environmentDefaultAccent()
  const logo = storedLogo(ctx)
  return {
    instanceLabel: admin ?? env,
    adminInstanceLabel: admin,
    environmentInstanceLabel: env,
    labelSource: admin ? 'admin' : env ? 'environment' : 'none',
    defaultAccent: adminAccent ?? envAccent ?? DEFAULT_ACCENT,
    adminDefaultAccent: adminAccent,
    environmentDefaultAccent: envAccent,
    accentSource: adminAccent ? 'admin' : envAccent ? 'environment' : 'default',
    instanceLogoUrl: effectiveInstanceLogoUrl(ctx),
    hasUploadedLogo: !!logo,
    maxLabelLength: INSTANCE_LABEL_MAX,
    maxLogoBytes: INSTANCE_LOGO_MAX_BYTES,
  }
}

/** Validates an installation label: trimmed string up to 60 characters; empty or null clears it. */
export function validateInstanceLabel(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw badRequest('Installation label must be text')
  const v = value.replace(/\s+/g, ' ').trim()
  if (!v) return null
  if ([...v].length > INSTANCE_LABEL_MAX) throw badRequest('Installation label must be ' + INSTANCE_LABEL_MAX + ' characters or fewer')
  if (/[\u0000-\u001f\u007f<>]/.test(v)) throw badRequest('Installation label contains characters that are not allowed')
  return v
}

export function setAdminInstanceLabel(ctx: Ctx, actor: Actor, value: unknown) {
  const next = validateInstanceLabel(value)
  const before = effectiveInstanceLabel(ctx)
  metaSet(ctx, LABEL_KEY, next)
  const after = effectiveInstanceLabel(ctx)
  audit(
    ctx,
    actor,
    next ? 'branding.label_set' : 'branding.label_cleared',
    null,
    next ? 'Set the installation label to "' + next + '"' : 'Cleared the installation label' + (after ? ' (now "' + after + '" from the environment)' : ''),
    { before, after, adminValue: next },
  )
  return adminBrandingState(ctx)
}

export type LogoKind = { ext: 'png' | 'jpg' | 'webp' | 'gif'; mime: string }

/** Detects PNG, JPEG, WebP, or GIF by magic bytes. SVG and everything else is rejected. */
export function sniffLogo(bytes: Uint8Array): LogoKind | null {
  const b = bytes
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return { ext: 'png', mime: 'image/png' }
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' }
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) {
    return { ext: 'gif', mime: 'image/gif' }
  }
  if (
    b.length >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' }
  }
  return null
}

function removeLogoFile(ctx: Ctx, logo: StoredLogo | null): void {
  if (!logo) return
  try {
    fs.rmSync(path.join(brandingDir(ctx), logo.file), { force: true })
  } catch {
    /* best effort */
  }
}

export function saveInstanceLogo(ctx: Ctx, actor: Actor, bytes: Uint8Array) {
  if (!bytes.length) throw badRequest('Choose a logo image to upload')
  if (bytes.length > INSTANCE_LOGO_MAX_BYTES) throw badRequest('Logo images must be 2 MB or smaller')
  const kind = sniffLogo(bytes)
  if (!kind) throw badRequest('Logo must be a PNG, JPEG, WebP, or GIF image')
  const previous = storedLogo(ctx)
  const version = Math.max(Date.now(), (previous?.version ?? 0) + 1)
  const file = 'logo-' + version.toString(36) + '.' + kind.ext
  const dir = brandingDir(ctx)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, file), bytes)
  metaSet(ctx, LOGO_KEY, JSON.stringify({ file, mime: kind.mime, version } satisfies StoredLogo))
  if (previous && previous.file !== file) removeLogoFile(ctx, previous)
  audit(ctx, actor, previous ? 'branding.logo_replaced' : 'branding.logo_uploaded', null, previous ? 'Replaced the enterprise logo' : 'Uploaded an enterprise logo', {
    mime: kind.mime,
    bytes: bytes.length,
  })
  return adminBrandingState(ctx)
}

export function deleteInstanceLogo(ctx: Ctx, actor: Actor) {
  const previous = storedLogo(ctx)
  if (previous) {
    metaSet(ctx, LOGO_KEY, null)
    removeLogoFile(ctx, previous)
    audit(ctx, actor, 'branding.logo_removed', null, 'Removed the enterprise logo', {})
  }
  return adminBrandingState(ctx)
}

/** File to serve for GET /api/branding/logo, or null when no admin upload exists. */
export function instanceLogoFile(ctx: Ctx): { absolutePath: string; mime: string } | null {
  const logo = storedLogo(ctx)
  if (!logo) return null
  const absolutePath = path.join(brandingDir(ctx), logo.file)
  if (!fs.existsSync(absolutePath)) return null
  return { absolutePath, mime: logo.mime }
}
