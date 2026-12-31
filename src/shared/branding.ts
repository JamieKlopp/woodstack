/**
 * Instance branding. The defaults below are Woodstack's Carbon & Coral-Rose look. A deployment can override the
 * app name, tagline, logos, palette, and add its own board themes through environment variables and an
 * optional theme pack (WOODSTACK_THEME_PACK / WAYPOINT_THEME_PACK). See ARCHITECTURE.md, "Instance branding and theme packs".
 *
 * This module is shared by the server (which loads the pack from disk) and the browser (which receives
 * the resolved branding from GET /api/branding before the app renders).
 */
import { DEFAULT_ACCENT, isAccentKey, type AccentKey } from './accents'
import { SURFACE_SWATCHES } from './color'
import { BOARD_COLORS, BOARD_THEMES, BOARD_THEME_KEYS, LABEL_COLORS, THEME_CANVAS_COLORS, type BoardThemeInfo } from './palette'
import { THEME_PRESET_TOKENS, THEME_TOKEN_KEYS, type ThemeTokens } from './customTheme'

export interface BrandSwatch {
  name: string
  hex: string
  /** Optional swatch code shown under the name (for example a paint or print reference). */
  code?: string
}

export interface InstanceTheme extends BoardThemeInfo {
  key: string
  /** Canvas painted when the board has no background of its own (display only; not stored). */
  fallbackCanvas?: string | null
  /** Optional CSS background for the board tile bar on the home page. */
  tileBar?: string
  tokens?: ThemeTokens
}

export interface Branding {
  /** Always "Woodstack". The core brand cannot be renamed, replaced, or hidden by configuration. */
  appName: string
  /** Optional enterprise installation label shown beside the Woodstack brand (for example "Acme Engineering"). */
  instanceLabel: string | null
  /** Optional enterprise logo shown beside the Woodstack brand and the installation label. */
  instanceLogoUrl: string | null
  tagline: string
  /** Name of the built-in 'default' board theme. */
  defaultThemeName: string
  /** Site default colorway (one of the eight Flexible Identity v2 accents). */
  defaultAccent: AccentKey
  logoUrl: string | null
  logoStackedUrl: string | null
  faviconUrl: string | null
  cssUrl: string | null
  themeColor: string
  backgroundColor: string
  /** Extra CSS custom properties applied to :root. */
  rootTokens: Record<string, string>
  themes: InstanceTheme[]
  backgroundSwatches: BrandSwatch[]
  backgroundSwatchesLabel: string
  listSwatchNames: Record<string, string>
  /** Swatches offered for list colors, board backgrounds, and color covers. Empty keeps Waypoint's built-in set. */
  surfaceSwatches: string[]
}

export const DEFAULT_BRANDING: Branding = {
  appName: 'Woodstack',
  instanceLabel: null,
  instanceLogoUrl: null,
  tagline: 'Self-hosted boards, timelines, and Gantt charts for teams.',
  defaultThemeName: 'Coral-Rose',
  defaultAccent: DEFAULT_ACCENT,
  logoUrl: null,
  logoStackedUrl: null,
  faviconUrl: null,
  cssUrl: null,
  themeColor: '#111318',
  backgroundColor: '#111318',
  rootTokens: {},
  themes: [],
  backgroundSwatches: [],
  backgroundSwatchesLabel: 'Brand backgrounds',
  listSwatchNames: {},
  surfaceSwatches: [],
}

/** The core product name. Always rendered, never configurable. */
export const CORE_APP_NAME = 'Woodstack'

let current: Branding = { ...DEFAULT_BRANDING }
const listeners = new Set<() => void>()

/** Subscribe to branding changes (used by React via useSyncExternalStore). */
export function subscribeBranding(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** Page title base: "Woodstack" or "Woodstack · <installation label>". */
export function brandTitle(b: Branding = current): string {
  const label = typeof b.instanceLabel === 'string' ? b.instanceLabel.trim() : ''
  return label ? CORE_APP_NAME + ' · ' + label : CORE_APP_NAME
}
const fallbackCanvasByTheme = new Map<string, string>()
const tileBarByTheme = new Map<string, string>()
const instanceThemeKeys = new Set<string>()
const DEFAULT_SURFACE_SWATCHES = [...SURFACE_SWATCHES]

export function getBranding(): Branding {
  return current
}

/** Canvas an instance theme paints when the board has no background of its own, or null. */
export function themeFallbackCanvas(theme: string | null | undefined): string | null {
  return (theme && fallbackCanvasByTheme.get(theme)) || null
}

export function themeTileBar(theme: string | null | undefined): string | null {
  return (theme && tileBarByTheme.get(theme)) || null
}

export function isInstanceTheme(theme: unknown): boolean {
  return typeof theme === 'string' && instanceThemeKeys.has(theme)
}

function isHex(v: unknown): v is string {
  return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)
}

/** Applies resolved branding: registers instance themes and palette overrides in the shared tables. */
export function applyBranding(next: Branding, palette?: { boardColors?: Record<string, { name: string; hex: string }>; labelColors?: Record<string, { name: string; hex: string }>; defaultPreview?: BoardThemeInfo['preview'] }): void {
  // The core brand is fixed: whatever a caller passes, the app name stays Woodstack.
  current = {
    ...next,
    appName: CORE_APP_NAME,
    instanceLabel: next.instanceLabel ?? null,
    instanceLogoUrl: next.instanceLogoUrl ?? null,
    defaultAccent: isAccentKey(next.defaultAccent) ? next.defaultAccent : DEFAULT_BRANDING.defaultAccent,
  }
  for (const fn of listeners) fn()
  for (const key of instanceThemeKeys) {
    delete BOARD_THEMES[key]
    const i = BOARD_THEME_KEYS.indexOf(key)
    if (i >= 0) BOARD_THEME_KEYS.splice(i, 1)
    delete THEME_PRESET_TOKENS[key]
  }
  instanceThemeKeys.clear()
  fallbackCanvasByTheme.clear()
  tileBarByTheme.clear()
  BOARD_THEMES.default.name = next.defaultThemeName
  if (palette?.defaultPreview) BOARD_THEMES.default.preview = palette.defaultPreview
  for (const theme of next.themes) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(theme.key) || ['default', 'thumbnail', 'background', 'custom'].includes(theme.key)) continue
    if (BOARD_THEME_KEYS.includes(theme.key)) continue
    BOARD_THEMES[theme.key] = { name: theme.name, mood: theme.mood, canvas: theme.canvas ?? null, dark: theme.dark, preview: theme.preview }
    BOARD_THEME_KEYS.push(theme.key)
    instanceThemeKeys.add(theme.key)
    if (isHex(theme.fallbackCanvas)) fallbackCanvasByTheme.set(theme.key, theme.fallbackCanvas.toLowerCase())
    if (theme.tileBar) tileBarByTheme.set(theme.key, theme.tileBar)
    if (theme.canvas && !THEME_CANVAS_COLORS.includes(theme.canvas.toLowerCase())) THEME_CANVAS_COLORS.push(theme.canvas.toLowerCase())
    if (isHex(theme.fallbackCanvas) && !THEME_CANVAS_COLORS.includes(theme.fallbackCanvas.toLowerCase())) THEME_CANVAS_COLORS.push(theme.fallbackCanvas.toLowerCase())
    if (theme.tokens && THEME_TOKEN_KEYS.every((k) => isHex(theme.tokens![k]))) THEME_PRESET_TOKENS[theme.key] = theme.tokens
  }
  if (palette?.boardColors) {
    for (const [key, value] of Object.entries(palette.boardColors)) {
      if (BOARD_COLORS[key] && isHex(value?.hex)) BOARD_COLORS[key] = { name: String(value.name ?? BOARD_COLORS[key].name), hex: value.hex.toLowerCase() }
    }
  }
  const swatches = (next.surfaceSwatches ?? []).filter(isHex).map((h) => h.toLowerCase())
  SURFACE_SWATCHES.splice(0, SURFACE_SWATCHES.length, ...(swatches.length ? swatches : DEFAULT_SURFACE_SWATCHES))
  if (palette?.labelColors) {
    for (const [key, value] of Object.entries(palette.labelColors)) {
      if (LABEL_COLORS[key] && isHex(value?.hex)) LABEL_COLORS[key] = { name: String(value.name ?? LABEL_COLORS[key].name), hex: value.hex.toLowerCase() }
    }
  }
}
