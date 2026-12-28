import type { CapacitorConfig } from '@capacitor/cli'

// Native shells for Woodstack. The web client is bundled into the app (webDir) and connects to
// whichever self-hosted Woodstack server the user enters on first launch. See docs/MOBILE.md.
const config: CapacitorConfig = {
  appId: 'ai.woodstack.app',
  appName: 'Woodstack',
  webDir: 'dist/public',
  backgroundColor: '#111318',
  ios: {
    contentInset: 'never',
    backgroundColor: '#111318',
  },
  android: {
    backgroundColor: '#111318',
    // Self-hosted servers on a LAN are often plain http. The WebView still prefers https.
    allowMixedContent: true,
  },
  server: {
    androidScheme: 'https',
    iosScheme: 'capacitor',
  },
  plugins: {
    SplashScreen: {
      launchAutoHide: true,
      launchShowDuration: 600,
      backgroundColor: '#111318',
      showSpinner: false,
    },
    StatusBar: {
      style: 'DARK',
      backgroundColor: '#111318',
      overlaysWebView: true,
    },
    Keyboard: {
      resize: 'native',
    },
  },
}

export default config
