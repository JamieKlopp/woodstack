import fs from 'node:fs'
import path from 'node:path'
import { envGet } from './config'
import {
  DEFAULT_BRANDING,
  applyBranding,
  getBranding,
  type BrandSwatch,
  type Branding,
  type InstanceTheme,
} from '../shared/branding'
import { DEFAULT_ACCENT, isAccentKey, type AccentKey } from '../shared/accents'
import { THEME_PRESET_TOKENS, THEME_TOKEN_KEYS, type ThemeTokens } from '../shared/customTheme'

/**
 * Loads instance branding from the environment and the optional theme pack.
 *
 * WOODSTACK_INSTANCE_LABEL optional enterprise installation label shown beside the Woodstack brand
 * WOODSTACK_APP_NAME       legacy: a custom value (other than "Woodstack"/"Waypoint") becomes the installation label
 *                          when no installation label is set. The core brand always stays "Woodstack".
 * WAYPOINT_APP_TAGLINE     short description shown on the sign-in page and in the manifest
 * WAYPOINT_THEME_PACK      path to a theme pack JSON file (relative paths resolve from the working directory)
 *
 * See ARCHITECTURE.md, "Instance branding and theme packs", for the pack file format.
 * Asset paths are relative to the pack file and may not leave its directory.
 */

export interface LoadedBranding {
  branding: Branding
  palette: {
    boardColors?: Record<string, { name: string; hex: string }>
    labelColors?: Record<string, { name: string; hex: string }>
    defaultPreview?: { bg: string; list: string; card: string; accent: string }
    defaultTokens?: ThemeTokens
  }
  files: Map<string, string>
}

let loaded: LoadedBranding | null = null
/** Installation label resolved from the environment / theme pack (before any in-app admin override). */
let envInstanceLabel: string | null = null
/** Logo from the theme pack, shown as the enterprise logo beside Woodstack when no admin upload exists. */
let packLogoUrl: string | null = null
/** Site default colorway resolved from environment / theme pack (before any in-app admin override). */
let envDefaultAccent: AccentKey | null = null

const CORE_NAMES = new Set(['woodstack', 'waypoint'])

function parseAccentOption(v: unknown): AccentKey | null {
  if (typeof v !== 'string') return null
  const s = v.trim().toLowerCase()
  if (!s) return null
  if (s === 'default') return 'coral-rose'
  return isAccentKey(s) ? s : null
}

/** A configured name counts as an enterprise label only when it is not the core product name. */
function customName(v: string | null): string | null {
  return v && !CORE_NAMES.has(v.trim().toLowerCase()) ? v : null
}

export function environmentInstanceLabel(): string | null {
  if (!loaded) loadBranding()
  return envInstanceLabel
}

export function environmentDefaultAccent(): AccentKey | null {
  if (!loaded) loadBranding()
  return envDefaultAccent
}

export function themePackLogoUrl(): string | null {
  if (!loaded) loadBranding()
  return packLogoUrl
}

const HEX = /^#[0-9a-fA-F]{6}$/

function str(v: unknown, max = 200): string | null {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null
}

function hex(v: unknown): string | null {
  return typeof v === 'string' && HEX.test(v.trim()) ? v.trim().toLowerCase() : null
}

function tokens(v: unknown): ThemeTokens | undefined {
  if (!v || typeof v !== 'object') return undefined
  const src = v as Record<string, unknown>
  const out: Record<string, string> = {}
  for (const key of THEME_TOKEN_KEYS) {
    const h = hex(src[key])
    if (!h) return undefined
    out[key] = h
  }
  return out as ThemeTokens
}

function preview(v: unknown): InstanceTheme['preview'] | null {
  if (!v || typeof v !== 'object') return null
  const p = v as Record<string, unknown>
  const bg = hex(p.bg), list = hex(p.list), card = hex(p.card), accent = hex(p.accent)
  return bg && list && card && accent ? { bg, list, card, accent } : null
}

function colorMap(v: unknown): Record<string, { name: string; hex: string }> | undefined {
  if (!v || typeof v !== 'object') return undefined
  const out: Record<string, { name: string; hex: string }> = {}
  for (const [key, raw] of Object.entries(v as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue
    const h = hex((raw as Record<string, unknown>).hex)
    if (!h) continue
    out[key] = { name: str((raw as Record<string, unknown>).name, 60) ?? key, hex: h }
  }
  return out
}

function safeAsset(packDir: string, rel: unknown, files: Map<string, string>): string | null {
  const name = str(rel, 200)
  if (!name) return null
  if (name.includes('\0') || name.includes('\\') || path.isAbsolute(name) || name.split('/').includes('..')) {
    console.warn('[branding] ignoring unsafe theme pack asset path: ' + name)
    return null
  }
  const full = path.resolve(packDir, name)
  if (!full.startsWith(packDir + path.sep)) return null
  try {
    if (!fs.statSync(full).isFile()) throw new Error('not a file')
  } catch {
    console.warn('[branding] theme pack asset not found: ' + name)
    return null
  }
  files.set(name, full)
  return 'branding/' + name.split('/').map(encodeURIComponent).join('/')
}

export function loadBranding(env: NodeJS.ProcessEnv = process.env): LoadedBranding {
  const branding: Branding = { ...DEFAULT_BRANDING, rootTokens: {}, themes: [], backgroundSwatches: [], listSwatchNames: {}, surfaceSwatches: [] }
  const palette: LoadedBranding['palette'] = {}
  const files = new Map<string, string>()
  let packAppName: string | null = null
  let packDefaultAccent: AccentKey | null = null

  const packPath = envGet(env, 'THEME_PACK')?.trim()
  if (packPath) {
    const full = path.resolve(packPath)
    try {
      const pack = JSON.parse(fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>
      const packDir = path.dirname(full)
      packAppName = str(pack.appName, 60)
      packDefaultAccent = parseAccentOption(pack.defaultAccent) ?? parseAccentOption(pack.colorway)
      branding.tagline = str(pack.tagline, 200) ?? branding.tagline
      branding.defaultThemeName = str(pack.defaultThemeName, 60) ?? branding.defaultThemeName
      branding.themeColor = hex(pack.themeColor) ?? branding.themeColor
      branding.backgroundColor = hex(pack.backgroundColor) ?? branding.backgroundColor
      branding.backgroundSwatchesLabel = str(pack.backgroundSwatchesLabel, 80) ?? branding.backgroundSwatchesLabel
      branding.logoUrl = safeAsset(packDir, pack.logo, files)
      branding.logoStackedUrl = safeAsset(packDir, pack.logoStacked, files) ?? branding.logoUrl
      branding.faviconUrl = safeAsset(packDir, pack.favicon, files)
      branding.cssUrl = safeAsset(packDir, pack.css, files)
      if (pack.rootTokens && typeof pack.rootTokens === 'object') {
        for (const [k, v] of Object.entries(pack.rootTokens as Record<string, unknown>)) {
          if (/^--[a-zA-Z0-9-]{1,60}$/.test(k) && typeof v === 'string' && /^[^;{}<>]{1,200}$/.test(v)) branding.rootTokens[k] = v.trim()
        }
      }
      palette.boardColors = colorMap(pack.boardColors)
      palette.labelColors = colorMap(pack.labelColors)
      if (pack.listSwatchNames && typeof pack.listSwatchNames === 'object') {
        for (const [k, v] of Object.entries(pack.listSwatchNames as Record<string, unknown>)) {
          const h = hex(k)
          const n = str(v, 60)
          if (h && n) branding.listSwatchNames[h] = n
        }
      }
      if (pack.defaultTheme && typeof pack.defaultTheme === 'object') {
        const d = pack.defaultTheme as Record<string, unknown>
        branding.defaultThemeName = str(d.name, 60) ?? branding.defaultThemeName
        const p = preview(d.preview)
        if (p) palette.defaultPreview = p
        const t = tokens(d.tokens)
        if (t) palette.defaultTokens = t
      }
      if (Array.isArray(pack.themes)) {
        for (const raw of pack.themes) {
          if (!raw || typeof raw !== 'object') continue
          const t = raw as Record<string, unknown>
          const key = str(t.key, 41)
          const p = preview(t.preview)
          if (!key || !/^[a-z][a-z0-9-]{0,40}$/.test(key) || !p) {
            console.warn('[branding] skipping a theme pack theme without a valid key or preview')
            continue
          }
          const theme: InstanceTheme = {
            key,
            name: str(t.name, 60) ?? key,
            mood: str(t.mood, 60) ?? '',
            canvas: hex(t.canvas),
            fallbackCanvas: hex(t.fallbackCanvas),
            dark: t.dark === true,
            preview: p,
          }
          const tk = tokens(t.tokens)
          if (tk) theme.tokens = tk
          const tile = str(t.tileBar, 300)
          if (tile && /^[^;{}<>]{1,300}$/.test(tile)) theme.tileBar = tile
          branding.themes.push(theme)
        }
      }
      if (Array.isArray(pack.surfaceSwatches)) {
        for (const raw of pack.surfaceSwatches) {
          const h = hex(raw)
          if (h && !branding.surfaceSwatches.includes(h)) branding.surfaceSwatches.push(h)
        }
      }
      if (Array.isArray(pack.backgroundSwatches)) {
        for (const raw of pack.backgroundSwatches) {
          if (!raw || typeof raw !== 'object') continue
          const s = raw as Record<string, unknown>
          const h = hex(s.hex)
          if (!h) continue
          const sw: BrandSwatch = { name: str(s.name, 60) ?? h, hex: h }
          const code = str(s.code, 30)
          if (code) sw.code = code
          branding.backgroundSwatches.push(sw)
        }
      }
    } catch (err) {
      console.error('[branding] could not load theme pack ' + full + ': ' + (err instanceof Error ? err.message : String(err)))
    }
  }

  // Environment variables win over the pack, so one pack can serve several named installs.
  // The core brand is never renamed. A custom legacy app name (or theme pack app name) becomes the
  // additive installation label instead, unless an explicit installation label is configured.
  const envAppName = str(envGet(env, 'APP_NAME'), 60)
  envInstanceLabel =
    str(envGet(env, 'INSTANCE_LABEL'), 60) ?? customName(envAppName) ?? (envAppName ? null : customName(packAppName))
  branding.appName = DEFAULT_BRANDING.appName
  branding.instanceLabel = envInstanceLabel
  envDefaultAccent = parseAccentOption(envGet(env, 'COLORWAY')) ?? parseAccentOption(envGet(env, 'ACCENT')) ?? packDefaultAccent
  branding.defaultAccent = envDefaultAccent ?? DEFAULT_ACCENT
  branding.tagline = str(envGet(env, 'APP_TAGLINE'), 200) ?? branding.tagline

  packLogoUrl = branding.logoUrl
  // Theme pack logos are shown beside the Woodstack mark (as the enterprise logo), never in place of it.
  branding.logoUrl = null
  branding.logoStackedUrl = null
  branding.instanceLogoUrl = packLogoUrl

  applyBranding(branding, palette)
  if (palette.defaultTokens) THEME_PRESET_TOKENS.default = palette.defaultTokens
  loaded = { branding: getBranding(), palette, files }
  return loaded
}

export function currentBranding(): LoadedBranding {
  return loaded ?? loadBranding()
}

export function brandingFile(name: string): string | null {
  return currentBranding().files.get(name) ?? null
}

/** Public branding payload for GET /api/branding. Contains no secrets. */
export function brandingPayload(extra: { instanceLabel?: string | null; instanceLogoUrl?: string | null; defaultAccent?: AccentKey } = {}): Record<string, unknown> {
  const b = currentBranding()
  return {
    ...b.branding,
    appName: DEFAULT_BRANDING.appName,
    instanceLabel: extra.instanceLabel !== undefined ? extra.instanceLabel : b.branding.instanceLabel,
    instanceLogoUrl: extra.instanceLogoUrl !== undefined ? extra.instanceLogoUrl : b.branding.instanceLogoUrl,
    defaultAccent: extra.defaultAccent !== undefined ? extra.defaultAccent : b.branding.defaultAccent,
    palette: b.palette,
  }
}
