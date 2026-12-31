import { isCustomThemeKey } from './customTheme'
import { ACCENTS, ACCENT_THEME_KEYS } from './accents'
/**
 * Board accent colors. Keys are stored in the data, so they never change; only the hex values and names are
 * restyled. Waypoint's neutral palette: indigo, slate, and warm neutrals. A theme pack can rename and recolor
 * any key (see shared/branding.ts).
 */
export const BOARD_COLORS: Record<string, { name: string; hex: string }> = {
  teal: { name: 'Indigo', hex: '#4f46e5' },
  cobalt: { name: 'Slate', hex: '#334155' },
  plum: { name: 'Deep Slate', hex: '#1e293b' },
  copper: { name: 'Cool Gray', hex: '#64748b' },
  moss: { name: 'Mist', hex: '#cbd5e1' },
  rust: { name: 'Amber', hex: '#d97706' },
  pine: { name: 'Teal', hex: '#0f766e' },
  ink: { name: 'Charcoal', hex: '#475569' },
  sand: { name: 'Sand', hex: '#e7dcc8' },
  orchid: { name: 'Violet', hex: '#7c6bb0' },
}

export const BOARD_COLOR_KEYS = Object.keys(BOARD_COLORS)

export const AVATAR_COLORS = ['teal', 'cobalt', 'plum', 'copper', 'moss', 'rust', 'pine', 'ink', 'sand', 'orchid']

/**
 * Card label colors. Labels are categories, so they keep distinct hues (the brand guide defines no category
 * colors). The hues are muted toward the neutral palette and each one meets WCAG AA for its text color.
 */
export const LABEL_COLORS: Record<string, { name: string; hex: string }> = {
  green: { name: 'Green', hex: '#2f7a44' },
  yellow: { name: 'Yellow', hex: '#d9a514' },
  orange: { name: 'Orange', hex: '#c2570c' },
  red: { name: 'Red', hex: '#b3261e' },
  purple: { name: 'Purple', hex: '#6f4aa3' },
  blue: { name: 'Blue', hex: '#2a5fb0' },
  sky: { name: 'Sky', hex: '#1d7a96' },
  lime: { name: 'Lime', hex: '#5b7f1a' },
  pink: { name: 'Pink', hex: '#a8396f' },
  gray: { name: 'Gray', hex: '#75767a' },
}

export const LABEL_COLOR_KEYS = Object.keys(LABEL_COLORS)

export function boardHex(key: string): string {
  return BOARD_COLORS[key]?.hex ?? BOARD_COLORS.teal.hex
}

function luminance(hex: string): number {
  const channel = (offset: number) => {
    const v = parseInt(hex.slice(offset, offset + 2), 16) / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

/** Black or white, whichever reads better on the given #rrggbb background (WCAG contrast). */
export function onColor(hex: string): '#000000' | '#ffffff' {
  const l = luminance(hex)
  return (l + 0.05) / 0.05 >= 1.05 / (l + 0.05) ? '#000000' : '#ffffff'
}

export function labelHex(key: string): string {
  return LABEL_COLORS[key]?.hex ?? LABEL_COLORS.gray.hex
}

/** Board themes a board admin can pick in Board settings or when creating a board. 'default' is the Waypoint look;
 *  a theme pack can add instance themes and rename the default.
 *  canvas: the board background a theme paints when picked (null keeps the board's own background).
 *  preview: swatches shown in the theme picker (background, list, card, accent).
 */
export interface BoardThemeInfo {
  name: string
  mood: string
  canvas: string | null
  dark?: boolean
  preview: { bg: string; list: string; card: string; accent: string }
}

export const BOARD_THEMES: Record<string, BoardThemeInfo> = {
  default: { name: 'Coral-Rose', mood: 'Default · Carbon & Coral-Rose', canvas: null, preview: { bg: '#fafafa', list: '#f4f4f5', card: '#ffffff', accent: '#f43f5e' } },
  // Flexible Accent Palette v2: the other seven accents, on the default neutral canvas.
  ...Object.fromEntries(
    ACCENT_THEME_KEYS.map((key) => [
      key,
      {
        name: ACCENTS[key].name,
        mood: 'Colorway',
        canvas: null,
        preview: { bg: '#fafafa', list: '#f4f4f5', card: '#ffffff', accent: ACCENTS[key].light.accent.toLowerCase() },
      },
    ]),
  ),
  cobalt: { name: 'Electric Cobalt', mood: 'Vibrant', canvas: '#dbe6fb', preview: { bg: '#dbe6fb', list: '#c9d9f7', card: '#ffffff', accent: '#1d4ed8' } },
  coral: { name: 'Sunset Coral', mood: 'Vibrant', canvas: '#ffd9cc', preview: { bg: '#ffd9cc', list: '#ffc9b8', card: '#fffaf8', accent: '#c2331f' } },
  terracotta: { name: 'Terracotta & Sage', mood: 'Earthy', canvas: '#e9dccb', preview: { bg: '#e9dccb', list: '#dccbb5', card: '#fdf9f3', accent: '#9c4a2b' } },
  cedar: { name: 'Warm Cedar', mood: 'Earthy', canvas: '#e3cfb2', preview: { bg: '#e3cfb2', list: '#d6bd9c', card: '#fbf4e8', accent: '#6e4324' } },
  coastal: { name: 'Coastal Mist', mood: 'Relaxed', canvas: '#d9e7ea', preview: { bg: '#d9e7ea', list: '#c8dce0', card: '#fbfdfe', accent: '#1f6b7a' } },
  lavender: { name: 'Lavender Dusk', mood: 'Relaxed', canvas: '#e3dff0', preview: { bg: '#e3dff0', list: '#d5d0e8', card: '#fcfbfe', accent: '#5b4b8a' } },
  midnight: { name: 'Midnight Slate', mood: 'Dark', canvas: '#0f172a', dark: true, preview: { bg: '#0f172a', list: '#1b2540', card: '#24304f', accent: '#7cb4ff' } },
  forest: { name: 'Deep Forest', mood: 'Dark', canvas: '#0d1a14', dark: true, preview: { bg: '#0d1a14', list: '#172c22', card: '#1f3a2d', accent: '#e3b75a' } },
}

export const BOARD_THEME_KEYS = Object.keys(BOARD_THEMES)

export type BoardTheme =
  | 'default'
  | 'instance'
  | 'cobalt'
  | 'coral'
  | 'terracotta'
  | 'cedar'
  | 'coastal'
  | 'lavender'
  | 'midnight'
  | 'forest'
  | 'coral-rose'
  | 'signal-orange'
  | 'ochre-amber'
  | 'timber-pine'
  | 'lagoon-teal'
  | 'blueprint-cobalt'
  | 'plum-iris'
  | 'carbon-mono'
  | 'thumbnail'
  | 'background'
  | `custom:${string}`

export function isBoardTheme(value: unknown): value is BoardTheme {
  return typeof value === 'string' && BOARD_THEME_KEYS.includes(value)
}

/** Unknown or legacy values fall back to the Waypoint default, so old boards keep their look. */
/** A saved custom theme key ('custom:<id>') is kept as is; whether it still exists is checked by the caller. */
/** True for the 'Match thumbnail' theme, whose colors come from the board's uploaded thumbnail. */
export function isThumbnailTheme(value: unknown): boolean {
  return value === 'thumbnail'
}

/** True for the 'Match background' theme, whose colors come from the board's background image. */
export function isBackgroundTheme(value: unknown): boolean {
  return value === 'background'
}

/** True for a theme whose palette is generated from a board image (thumbnail or background). */
export function isImageTheme(value: unknown): boolean {
  return isThumbnailTheme(value) || isBackgroundTheme(value)
}

export function boardTheme(value: string | null | undefined): BoardTheme {
  // 'coral-rose' is an alias of the default theme (Coral-Rose).
  if (value === 'coral-rose') return 'default'
  if (isBoardTheme(value)) return value
  if (isThumbnailTheme(value)) return 'thumbnail'
  if (isBackgroundTheme(value)) return 'background'
  if (isCustomThemeKey(value)) return value as BoardTheme
  return 'default'
}

/** Canvas colors that belong to a theme; going back to Default clears these so the Waypoint look returns. */
export const THEME_CANVAS_COLORS: string[] = [
  ...Object.values(BOARD_THEMES).flatMap((t) => (t.canvas ? [t.canvas] : [])),
]
