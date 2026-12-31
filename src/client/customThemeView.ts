import { useEffect } from 'react'
import { accentForTheme, isAccentTheme, type AccentKey } from '../shared/accents'
import type { CustomTheme, ThemeTokens } from '../shared/customTheme'
import { isCustomThemeKey, isDarkTokens, themeTokenStyle } from '../shared/customTheme'

/** The saved custom theme a board theme key points at, if it still exists. */
export function findCustomTheme(theme: string | null | undefined, themes: CustomTheme[] | undefined): CustomTheme | null {
  if (!isCustomThemeKey(theme) || !themes) return null
  return themes.find((t) => t.key === theme) ?? null
}

/** Inline style that paints a custom theme (empty for built-in themes). */
export function customThemeStyle(theme: CustomTheme | null): Record<string, string> {
  return theme ? themeTokenStyle(theme.tokens) : {}
}

/**
 * 'thumbnail' when the board paints with the generated Match thumbnail palette, 'saved' for a saved custom theme.
 * Match thumbnail paints through the custom-theme path (data-theme="custom"), so this lets styles tell them apart.
 */
export function customThemeKind(theme: CustomTheme | null): 'thumbnail' | 'saved' | undefined {
  if (!theme) return undefined
  return theme.key === 'thumbnail' || theme.key === 'background' ? 'thumbnail' : 'saved'
}

export function customThemeDark(theme: CustomTheme | null): 'true' | undefined {
  return theme && isDarkTokens(theme.tokens) ? 'true' : undefined
}

/**
 * Custom theme colors live as inline variables on the themed element. Portals and the page body sit outside it,
 * so mirror the variables onto <html> while a custom theme is showing.
 */
export function useRootCustomTheme(theme: CustomTheme | null): void {
  const json = theme ? JSON.stringify(theme.tokens) : ''
  useEffect(() => {
    const root = document.documentElement
    if (!theme) return
    const style = themeTokenStyle(theme.tokens)
    for (const [k, v] of Object.entries(style)) root.style.setProperty(k, v)
    root.setAttribute('data-root-custom-theme', 'true')
    return () => {
      for (const k of Object.keys(style)) root.style.removeProperty(k)
      root.removeAttribute('data-root-custom-theme')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [json])
}

/** The generated 'Match thumbnail' theme, shaped like a saved custom theme so it paints through the same path. */
export function thumbnailCustomTheme(tokens: ThemeTokens | null | undefined): CustomTheme | null {
  if (!tokens) return null
  return { id: 'thumbnail', key: 'thumbnail', name: 'Match thumbnail', tokens, createdBy: null, createdAt: '', updatedAt: '' }
}

/** The generated 'Match background' theme, shaped like a saved custom theme so it paints through the same path. */
export function backgroundCustomTheme(tokens: ThemeTokens | null | undefined): CustomTheme | null {
  if (!tokens) return null
  return { id: 'background', key: 'background', name: 'Match background', tokens, createdBy: null, createdAt: '', updatedAt: '' }
}

/**
 * The custom-style theme a board paints with: a saved custom theme, or the palette drawn from its thumbnail when
 * the board uses 'Match thumbnail'. Null for built-in themes, and for 'Match thumbnail' when the board has no
 * uploaded or pasted thumbnail (the board then falls back to the default theme).
 */
export function resolveBoardTheme(
  theme: string | null | undefined,
  customThemes: CustomTheme[] | undefined,
  thumbnailTokens: ThemeTokens | null | undefined,
  backgroundTokens?: ThemeTokens | null,
): CustomTheme | null {
  if (theme === 'thumbnail') return thumbnailCustomTheme(thumbnailTokens)
  if (theme === 'background') return backgroundCustomTheme(backgroundTokens)
  return findCustomTheme(theme, customThemes)
}

/** data-theme value for a board, given the resolved custom-style theme. */
export function boardThemeAttr(theme: string | null | undefined, resolved: CustomTheme | null, fallback: string): string {
  if (resolved) return 'custom'
  if (theme === 'thumbnail' || theme === 'background' || isCustomThemeKey(theme)) return 'default'
  return fallback
}

/* ---------- Flexible Accent Palette v2 ---------- */

function topbarIsLight(hex: string | undefined): boolean {
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return false
  const ch = (o: number) => {
    const v = parseInt(hex.slice(o, o + 2), 16) / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5) > 0.4
}

/**
 * Mirrors the active accent onto <html> (data-accent) so the adaptive W-Joinery Monogram's signal beam and, for accent
 * themes, the accent UI follow the board theme. Dialogs and portals render outside the app shell, so the
 * attribute lives on the root element.
 *
 * theme: the board's stored theme key (or the data-theme value). custom: the resolved custom/image theme, if any.
 */
export function useRootAccent(
  theme: string | null | undefined,
  custom: CustomTheme | null,
  siteDefaultAccent: AccentKey = 'coral-rose',
  onBoard = true,
): void {
  const stored = theme ?? 'default'
  const accent: AccentKey = !onBoard
    ? siteDefaultAccent
    : custom
      ? accentForTheme(stored === 'custom' ? 'custom' : stored, custom.tokens.accent)
      : accentForTheme(stored)
  const ui = !onBoard || (!custom && isAccentTheme(stored)) ? 'on' : 'off'
  const lightTopbar = onBoard && !!custom && customThemeKind(custom) === 'saved' && topbarIsLight(custom.tokens.topbar)
  useEffect(() => {
    const root = document.documentElement
    root.setAttribute('data-accent', accent)
    root.setAttribute('data-accent-ui', ui)
    if (lightTopbar) root.setAttribute('data-topbar-light', 'true')
    else root.removeAttribute('data-topbar-light')
    return () => {
      root.removeAttribute('data-accent')
      root.removeAttribute('data-accent-ui')
      root.removeAttribute('data-topbar-light')
    }
  }, [accent, ui, lightTopbar])
}
