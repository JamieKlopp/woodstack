# Woodstack mobile apps (iOS and Android)

Woodstack ships native iOS and Android apps built with [Capacitor](https://capacitorjs.com/). Each app is a native shell that bundles the same web client used by the browser. Woodstack is self-hosted, so the app does not point at one fixed server: on first launch it asks for the address of **your** Woodstack server and then talks to that server.

- iOS project: `ios/` (Xcode, Swift Package Manager, iOS 16+)
- Android project: `android/` (Gradle, min SDK 26)
- Capacitor config: `capacitor.config.ts` (`appId: ai.woodstack.app`, `appName: Woodstack`, `webDir: dist/public`)

## How it works

### Server address

In a normal browser the client is served by the Woodstack server, so it keeps using relative URLs and the `waypoint_session` cookie. Nothing changes for web deployments.

In the native apps the client is loaded from `capacitor://localhost` (iOS) or `https://localhost` (Android). `src/client/serverUrl.ts` provides:

- `apiUrl(path)` for API calls and server routes
- `wsUrl(path)` for live connections (Woodstack streams updates with server-sent events; the URL is derived the same way)
- `assetUrl(url)` for files, avatars, backgrounds, and previews

On the web these return the same relative paths as before. In the native apps they point at the saved server address. The address is stored with `@capacitor/preferences` (and mirrored to `localStorage`).

First launch shows **Connect to Woodstack Server**. The app checks `GET /healthz`, which answers `{"ok":true,"app":"woodstack"}`, before saving the address. **Switch server** is on the sign-in screen and in the account menu.

### Sign-in

Native WebViews call the server cross-origin, and `SameSite=Lax` cookies are not reliably kept for those origins. The apps therefore use a Bearer session token:

1. The app signs in with `POST /login` (alias `POST /api/auth/login`) and sends `X-Woodstack-Auth: bearer` (or `"tokenResponse": true` in the JSON body). The response then includes `token`, the same session token the cookie carries. Without that request header or field the response is unchanged.
2. Later requests send `Authorization: Bearer <token>`.
3. Images, CSS backgrounds, downloads, and the live-update stream cannot set headers, so `GET` requests for `/files/...`, board backgrounds, avatar originals, and `/api/events` also accept `?access_token=<token>`.
4. `POST /logout` with the Bearer token deletes the session on the server.

The token is the normal session token, so expiry (`WAYPOINT_SESSION_DAYS`), sign-out, and suspension behave the same as on the web.

### CORS

The server answers cross-origin requests from the native app origins `capacitor://localhost`, `ionic://localhost`, `http://localhost`, and `https://localhost` on `/api`, `/files`, `/login`, `/logout`, and `/healthz`. Add more origins with `WAYPOINT_CORS_ORIGINS` (comma-separated). Responses do not allow credentials, because the apps authenticate with the Bearer header, not cookies. Other websites get no CORS headers, and browser cookie auth is unchanged.

### Plain HTTP servers

Self-hosted servers on a LAN are sometimes plain HTTP. The Android manifest sets `usesCleartextTraffic="true"` and the iOS `Info.plist` allows arbitrary loads so those servers work. HTTPS is recommended for anything reachable outside your network.

### Safe areas

`index.html` uses `viewport-fit=cover`, and the stylesheet pads the top bar, sign-in screens, main content, dialogs, card sheets, and toasts with `env(safe-area-inset-*)`, so nothing sits under the notch, the Dynamic Island, or the Android gesture bar.

## npm scripts

| Script | What it does |
| --- | --- |
| `npm run mobile:build` | Build the web client and server, then sync both native projects |
| `npm run mobile:sync` | Same as `mobile:build` |
| `npm run mobile:ios` | Build, sync, and open the iOS project in Xcode (macOS) |
| `npm run mobile:android` | Build, sync, and open the Android project in Android Studio |
| `npm run mobile:brand` | Regenerate native icons and splash screens from `assets/` (optionally copy a brand kit first) |

## Build for iOS

Requirements: a Mac with Xcode 16 or newer, and Node.js 22.13+.

```bash
npm ci
npm run mobile:sync
npx cap open ios
```

In Xcode:

1. Select the **App** target, open **Signing & Capabilities**, and choose your team.
2. Run on a simulator or device.
3. For TestFlight or the App Store, set the version and build number, then **Product > Archive** and distribute through App Store Connect.

The bundle identifier is `app.waypoint.board`. Change `appId` in `capacitor.config.ts` and run `npx cap sync ios` if you publish under your own identifier.

## Build for Android

Requirements: Android Studio (or a command-line Android SDK with platform 37 and build tools), JDK 21, and Node.js 22.13+.

```bash
npm ci
npm run mobile:sync
npx cap open android
```

Debug APK from the command line:

```bash
cd android
./gradlew assembleDebug
# output: android/app/build/outputs/apk/debug/app-debug.apk
```

Release build for the Play Store (Android App Bundle), signed with your upload key:

```bash
cd android
./gradlew bundleRelease
# output: android/app/build/outputs/bundle/release/app-release.aab
```

Configure signing in `android/app/build.gradle` or through Android Studio (**Build > Generate Signed Bundle / APK**). Keep keystores out of git.

## Brand icons and splash screens

The apps use the Woodstack production brand kit (see [BRAND.md](BRAND.md)). The source images are in `assets/`:

| File | Use |
| --- | --- |
| `icon-only.png` | 1024x1024 iOS icon and legacy Android icon |
| `icon-foreground.png` | Android adaptive icon foreground |
| `icon-background.png` | Android adaptive icon background |
| `splash.png` | Light splash screen (2732x2732) |
| `splash-dark.png` | Dark splash screen (2732x2732) |

To swap in a new kit shaped like the Woodstack production kit (`svg/`, `icons/`, `icons/capacitor/`, `tokens/`):

```bash
npm run mobile:brand -- /path/to/brand-kit
npm run mobile:sync
```

Or replace the files in `assets/` yourself and run:

```bash
npx @capacitor/assets generate --ios --android --iconBackgroundColor '#0F172A' --iconBackgroundColorDark '#0F172A' --splashBackgroundColor '#F8FAFC' --splashBackgroundColorDark '#0F172A'
npm run mobile:sync
```
