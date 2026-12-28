import { Capacitor } from '@capacitor/core'
import { isNativeApp, loadServerSettings } from './serverUrl'
import { loadWorkspaces } from './workspaces'

/**
 * Starts the native shell pieces before React renders: reads the saved server address, multi-workspace
 * registry, and per-workspace session tokens, marks the document so CSS can adapt, styles the status
 * bar, and wires the Android back button. Does nothing in a normal browser.
 */
export async function prepareNativeShell(): Promise<void> {
  if (!Capacitor.isNativePlatform() || !isNativeApp()) return
  document.documentElement.classList.add('native-app', 'native-' + Capacitor.getPlatform())
  await loadServerSettings()
  await loadWorkspaces()
  try {
    const { StatusBar, Style } = await import('@capacitor/status-bar')
    // Dark style = light text, which suits the dark top bar. The WebView draws under the status bar
    // and CSS safe-area insets keep content clear of it.
    await StatusBar.setStyle({ style: Style.Dark })
    if (Capacitor.getPlatform() === 'android') await StatusBar.setOverlaysWebView({ overlay: true })
  } catch {
    /* status bar plugin unavailable */
  }
  try {
    const { App } = await import('@capacitor/app')
    await App.addListener('backButton', ({ canGoBack }) => {
      const openDialog = document.querySelector('[role="dialog"], .dialog, .modal')
      if (openDialog) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        return
      }
      if (canGoBack && history.length > 1) history.back()
      else void App.minimizeApp()
    })
  } catch {
    /* app plugin unavailable */
  }
}
