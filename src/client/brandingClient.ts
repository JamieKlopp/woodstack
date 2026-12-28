import { applyBranding, brandTitle, DEFAULT_BRANDING, type Branding } from '../shared/branding'
import { THEME_PRESET_TOKENS, type ThemeTokens } from '../shared/customTheme'
import { apiUrl, applyNativeAuth, fetchCredentials, getServerUrl, isNativeApp } from './serverUrl'
import { updateWorkspaceMeta } from './workspaces'

/** Loads instance branding before the app renders. Falls back to Woodstack defaults if it cannot be read. */
export async function loadBrandingClient(opts: { updateTitle?: boolean; resetOnError?: boolean } = {}): Promise<void> {
  if (isNativeApp() && !getServerUrl()) {
    applyBranding(DEFAULT_BRANDING)
    if (opts.updateTitle !== false) document.title = brandTitle(DEFAULT_BRANDING)
    return
  }
  try {
    const headers = new Headers({ accept: 'application/json' })
    applyNativeAuth(headers)
    const res = await fetch(apiUrl('api/branding'), { credentials: isNativeApp() ? fetchCredentials() : 'same-origin', headers })
    if (!res.ok) {
      if (opts.resetOnError) applyBranding(DEFAULT_BRANDING)
      return
    }
    const data = (await res.json()) as Partial<Branding> & {
      palette?: {
        boardColors?: Record<string, { name: string; hex: string }>
        labelColors?: Record<string, { name: string; hex: string }>
        defaultPreview?: { bg: string; list: string; card: string; accent: string }
        defaultTokens?: ThemeTokens
      }
    }
    const branding: Branding = {
      ...DEFAULT_BRANDING,
      ...data,
      appName: DEFAULT_BRANDING.appName,
      themes: data.themes ?? [],
      rootTokens: data.rootTokens ?? {},
      listSwatchNames: data.listSwatchNames ?? {},
    }
    applyBranding(branding, data.palette)
    if (data.palette?.defaultTokens) THEME_PRESET_TOKENS.default = data.palette.defaultTokens
    if (opts.updateTitle !== false) document.title = brandTitle(branding)
    if (isNativeApp() && getServerUrl()) {
      void updateWorkspaceMeta(getServerUrl(), {
        name: branding.instanceLabel,
        logoUrl: branding.instanceLogoUrl,
      }).catch(() => undefined)
    }
  } catch {
    if (opts.resetOnError) applyBranding(DEFAULT_BRANDING)
  }
}

/** Re-reads branding after an admin changes the installation label or enterprise logo (live, no reload). */
export async function refreshBrandingClient(): Promise<void> {
  await loadBrandingClient({ updateTitle: false })
}
