/**
 * Woodstack Flexible Accent Palette v2 (adopted December 27, 2026).
 *
 * Eight bespoke accents. Each has a light-surface base and, where the base is too dark on Carbon #111318,
 * a brighter dark-surface companion. Only the W-Joinery Monogram's rising signal beam, accent UI, and
 * primary buttons follow the accent; the left truss stays Carbon #111318 on light surfaces and
 * White #FFFFFF on dark surfaces.
 *
 * Board theme keys: the default theme ('default') is Coral-Rose. Each other accent is also a board theme key
 * ('signal-orange', ...). 'coral-rose' is accepted as an alias of 'default'. The older curated theme keys
 * (cobalt, coral, terracotta, cedar, coastal, lavender, midnight, forest) keep their own look; only the
 * mark's signal beam follows the matching accent.
 */

export type AccentKey =
  | 'coral-rose'
  | 'signal-orange'
  | 'ochre-amber'
  | 'timber-pine'
  | 'lagoon-teal'
  | 'blueprint-cobalt'
  | 'plum-iris'
  | 'carbon-mono'

export interface AccentSurface {
  /** Accent color (shapes, rings, the mark signal bar). */
  accent: string
  hover: string
  /** Small accent text. */
  text: string
  soft: string
  /** Primary button fill, hover fill, and label. */
  button: string
  buttonHover: string
  buttonInk: string
  /** W-Joinery Monogram rising signal beam. */
  signal: string
}

export interface AccentInfo {
  key: AccentKey
  name: string
  mood: string
  light: AccentSurface
  dark: AccentSurface
}

export const DEFAULT_ACCENT: AccentKey = 'coral-rose'

export const ACCENTS: Record<AccentKey, AccentInfo> = {
  'coral-rose': {
    key: 'coral-rose',
    name: 'Coral-Rose',
    mood: 'Default',
    light: { accent: '#F43F5E', hover: '#E11D48', text: '#BE123C', soft: '#FEF0F2', button: '#E11D48', buttonHover: '#BE123C', buttonInk: '#FFFFFF', signal: '#F43F5E' },
    dark: { accent: '#F43F5E', hover: '#FB7185', text: '#F43F5E', soft: 'rgba(244, 63, 94, 0.12)', button: '#F43F5E', buttonHover: '#FB7185', buttonInk: '#111318', signal: '#F43F5E' },
  },
  'signal-orange': {
    key: 'signal-orange',
    name: 'Signal Orange',
    mood: 'Accent',
    light: { accent: '#EA580C', hover: '#C2410C', text: '#C2410C', soft: '#FDF2EC', button: '#EA580C', buttonHover: '#C2410C', buttonInk: '#111318', signal: '#EA580C' },
    dark: { accent: '#EA580C', hover: '#FB923C', text: '#EA580C', soft: 'rgba(234, 88, 12, 0.12)', button: '#EA580C', buttonHover: '#FB923C', buttonInk: '#111318', signal: '#EA580C' },
  },
  'ochre-amber': {
    key: 'ochre-amber',
    name: 'Ochre Amber',
    mood: 'Accent',
    light: { accent: '#B45309', hover: '#92400E', text: '#92400E', soft: '#F9F1EB', button: '#B45309', buttonHover: '#92400E', buttonInk: '#FFFFFF', signal: '#B45309' },
    dark: { accent: '#F59E0B', hover: '#FBBF24', text: '#F59E0B', soft: 'rgba(245, 158, 11, 0.12)', button: '#F59E0B', buttonHover: '#FBBF24', buttonInk: '#111318', signal: '#F59E0B' },
  },
  'timber-pine': {
    key: 'timber-pine',
    name: 'Timber Pine',
    mood: 'Accent',
    light: { accent: '#2B6B2A', hover: '#235723', text: '#1C471C', soft: '#EEF3EE', button: '#2B6B2A', buttonHover: '#235723', buttonInk: '#FFFFFF', signal: '#2B6B2A' },
    dark: { accent: '#4ADE80', hover: '#6EE79A', text: '#4ADE80', soft: 'rgba(74, 222, 128, 0.12)', button: '#4ADE80', buttonHover: '#6EE79A', buttonInk: '#111318', signal: '#4ADE80' },
  },
  'lagoon-teal': {
    key: 'lagoon-teal',
    name: 'Lagoon Teal',
    mood: 'Accent',
    light: { accent: '#0F766E', hover: '#115E59', text: '#115E59', soft: '#ECF4F3', button: '#0F766E', buttonHover: '#115E59', buttonInk: '#FFFFFF', signal: '#0F766E' },
    dark: { accent: '#2DD4BF', hover: '#5EEAD4', text: '#2DD4BF', soft: 'rgba(45, 212, 191, 0.12)', button: '#2DD4BF', buttonHover: '#5EEAD4', buttonInk: '#111318', signal: '#2DD4BF' },
  },
  'blueprint-cobalt': {
    key: 'blueprint-cobalt',
    name: 'Blueprint Cobalt',
    mood: 'Accent',
    light: { accent: '#0E5CAD', hover: '#0B4C8F', text: '#093F78', soft: '#ECF2F8', button: '#0E5CAD', buttonHover: '#0B4C8F', buttonInk: '#FFFFFF', signal: '#0E5CAD' },
    dark: { accent: '#74B0F5', hover: '#8CBDF8', text: '#74B0F5', soft: 'rgba(116, 176, 245, 0.12)', button: '#74B0F5', buttonHover: '#8CBDF8', buttonInk: '#111318', signal: '#74B0F5' },
  },
  'plum-iris': {
    key: 'plum-iris',
    name: 'Plum Iris',
    mood: 'Accent',
    light: { accent: '#8B2D8A', hover: '#742574', text: '#612061', soft: '#F6EEF6', button: '#8B2D8A', buttonHover: '#742574', buttonInk: '#FFFFFF', signal: '#8B2D8A' },
    dark: { accent: '#D48FD9', hover: '#DDA6E3', text: '#D48FD9', soft: 'rgba(212, 143, 217, 0.12)', button: '#D48FD9', buttonHover: '#DDA6E3', buttonInk: '#111318', signal: '#D48FD9' },
  },
  'carbon-mono': {
    key: 'carbon-mono',
    name: 'Carbon Mono',
    mood: 'Accent',
    light: { accent: '#111318', hover: '#334155', text: '#111318', soft: '#ECECED', button: '#111318', buttonHover: '#334155', buttonInk: '#FFFFFF', signal: '#111318' },
    dark: { accent: '#E2E8F0', hover: '#FFFFFF', text: '#E2E8F0', soft: 'rgba(226, 232, 240, 0.12)', button: '#E2E8F0', buttonHover: '#FFFFFF', buttonInk: '#111318', signal: '#E2E8F0' },
  },
}

export const ACCENT_KEYS = Object.keys(ACCENTS) as AccentKey[]

/** Accent keys that are also board theme keys (Coral-Rose is stored as the existing 'default' key). */
export const ACCENT_THEME_KEYS: AccentKey[] = ACCENT_KEYS.filter((k) => k !== 'coral-rose')

export function isAccentKey(value: unknown): value is AccentKey {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ACCENTS, value)
}

/** Older curated board themes and the accent whose hue their mark signal bar follows. */
export const LEGACY_THEME_ACCENTS: Record<string, AccentKey> = {
  cobalt: 'blueprint-cobalt',
  coral: 'coral-rose',
  terracotta: 'ochre-amber',
  cedar: 'ochre-amber',
  coastal: 'lagoon-teal',
  lavender: 'plum-iris',
  midnight: 'blueprint-cobalt',
  forest: 'timber-pine',
}

/** True for a board theme key that paints with an accent palette (default/Coral-Rose or one of the other accents). */
export function isAccentTheme(theme: string | null | undefined): boolean {
  return theme === 'default' || theme === 'coral-rose' || (typeof theme === 'string' && (ACCENT_THEME_KEYS as string[]).includes(theme))
}

function hsl(hex: string): { h: number; s: number } | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return null
  const n = parseInt(m[1], 16)
  const r = ((n >> 16) & 255) / 255
  const g = ((n >> 8) & 255) / 255
  const b = (n & 255) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const d = max - min
  if (d === 0) return { h: 0, s: 0 }
  const s = d / (1 - Math.abs(2 * l - 1))
  let h: number
  if (max === r) h = ((g - b) / d) % 6
  else if (max === g) h = (b - r) / d + 2
  else h = (r - g) / d + 4
  h *= 60
  if (h < 0) h += 360
  return { h, s }
}

/** Nearest accent by hue for an arbitrary color (custom, thumbnail, or background themes). Grays map to Carbon Mono. */
export function nearestAccent(hex: string | null | undefined): AccentKey {
  if (!hex) return DEFAULT_ACCENT
  const c = hsl(hex)
  if (!c) return DEFAULT_ACCENT
  if (c.s < 0.15) return 'carbon-mono'
  let best: AccentKey = DEFAULT_ACCENT
  let bestDist = Infinity
  for (const key of ACCENT_KEYS) {
    if (key === 'carbon-mono') continue
    const a = hsl(ACCENTS[key].light.accent)!
    const raw = Math.abs(a.h - c.h) % 360
    const dist = Math.min(raw, 360 - raw)
    if (dist < bestDist) {
      bestDist = dist
      best = key
    }
  }
  return best
}

/**
 * The accent a board theme maps to.
 * theme: the stored board theme key. customAccent: the accent color of a resolved custom/image theme, if any.
 */
export function accentForTheme(theme: string | null | undefined, customAccent?: string | null): AccentKey {
  if (!theme || theme === 'default' || theme === 'coral-rose') return 'coral-rose'
  if (isAccentKey(theme)) return theme
  if (LEGACY_THEME_ACCENTS[theme]) return LEGACY_THEME_ACCENTS[theme]
  if (theme === 'custom' || theme === 'thumbnail' || theme === 'background' || theme.startsWith('custom:')) {
    return customAccent ? nearestAccent(customAccent) : DEFAULT_ACCENT
  }
  return DEFAULT_ACCENT
}
