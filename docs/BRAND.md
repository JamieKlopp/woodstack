# Woodstack — Official Brand Kit v2 (W-Joinery Monogram + Geist SemiBold, Carbon & Coral-Rose)

Production-ready brand identity assets and design tokens for **Woodstack** (self-hosted Kanban, Timeline/Gantt, and AI project builder).

- **Mark:** **W-Joinery Monogram** (Direction B, locked 40px perpendicular diagonal joinery seam, beam angles ±16.04°, uniform 74px beam weight).
- **Wordmark:** unboxed **`Geist` SemiBold** (`font-weight: 600`, `-0.032em` tracking), paired with `Inter` (UI) and `JetBrains Mono` (code/mono).
- **Palette:** **Carbon & Coral-Rose** (default of the v2 Flexible Accent Palette):
  - Carbon: `#111318` | Elevated Slate: `#1C2028` | Dark Border: `#252A34`
  - Pure White: `#FFFFFF` | Warm Alabaster: `#FAFAFA` | Soft Surface: `#F4F4F5` | Light Border: `#E4E4E7`
  - Coral-Rose: `#F43F5E` | Primary button fill: `#E11D48` | Highlight: `#FB7185` | Light Tint: `#FEF0F2`

## Where the assets live in this repo

| Kit folder | Repo location |
| :--- | :--- |
| `svg/` | `src/client/public/brand/` (plus `src/client/public/favicon.svg`) |
| `icons/` | `src/client/public/icons/` (plus root `favicon.ico`, `favicon-32x32.png`, `apple-touch-icon.png`) |
| `icons/capacitor/` | `assets/` (source images for the iOS and Android shells) |
| `tokens/` | `brand/tokens/` |

The in-app logo (`src/client/logotype.tsx`) draws the adaptive W-Joinery Monogram inline (`currentColor` truss, `var(--ws-accent, #F43F5E)` signal beam) and renders the **Woodstack** wordmark in unboxed Geist SemiBold (`-0.032em`). The Woodstack mark and wordmark are always shown in the header, on the sign-in screen, and in the page title; no setting can remove, replace, or hide them.

## Horizontal lockup spacing

For every horizontal lockup, the full 512×512 mark box is **1.25 × the wordmark font size**, and the mark and wordmark are centered vertically. The gap, measured from the right edge of the mark's SVG box to the text origin, is **mark box × 74/512**, equal to one beam width. At 22px text, the mark is 27.5×27.5px and the gap is 3.97px; at 18px, they are 22.5×22.5px and 3.25px.

The app and Control Tower use the shared CSS variables --ws-lockup-mark-size and --ws-lockup-gap; the standalone OAuth consent page uses the same ratio. Change the font size of the whole lockup so the mark and gap scale together. The SVG and any wrapper must be the same size, without extra padding or margin. The enterprise co-brand keeps its separate spacing beside the Woodstack wordmark. The vertically stacked sign-in logo is separate from this horizontal rule.

Preserve the aspect ratio of wordmark-light.svg, wordmark-dark.svg, and wordmark-adaptive.svg (viewBox="0 0 274.714 64") by setting only the width or only the height and leaving the other dimension auto. After changing brand assets, run npm run build and npx cap sync to refresh the web, iOS, and Android copies.

## Enterprise installation label and logo

An enterprise installation can add its own identity *beside* the Woodstack brand:

- `WOODSTACK_INSTANCE_LABEL` sets the installation label (legacy `WAYPOINT_INSTANCE_LABEL` also works). Example: `WOODSTACK_INSTANCE_LABEL=Acme Engineering` renders `[W-Joinery Monogram] Woodstack / Acme Engineering`.
- For backward compatibility, a custom `WOODSTACK_APP_NAME` or `WAYPOINT_APP_NAME` (anything other than `Woodstack` or `Waypoint`) becomes the installation label when `WOODSTACK_INSTANCE_LABEL` is unset.
- Workspace admins can set or clear the label in **Admin Console > Branding**, with a **Generate name** button for suggestions. An admin value overrides the environment; clearing it returns to the environment value. Changes apply live, without a restart.
- Admins can upload an enterprise logo (PNG, JPEG, WebP, or GIF, up to 2 MB; SVG is not accepted). It is stored under `<data dir>/branding/` and shown beside the Woodstack brand.
- The page title becomes `Woodstack · <installation label>` when a label is set.
- Label and logo changes are recorded in the admin audit log.

`WOODSTACK_APP_TAGLINE` and `WOODSTACK_THEME_PACK` (legacy `WAYPOINT_*` names still work) still set the tagline, colors, and extra board themes. A logo in a theme pack is shown as the enterprise logo beside Woodstack, not in place of it. See ARCHITECTURE.md.

## Directory Structure

```text
production-kit/
├── README.md
├── svg/
│   ├── icon-dark.svg              # 512x512 Carbon (#111318) rounded tile + W-Joinery Monogram
│   ├── icon-light.svg             # 512x512 White (#FFFFFF) rounded tile + W-Joinery Monogram
│   ├── icon-mark-dark.svg         # Transparent bg, W-Joinery Monogram for dark surfaces (#FFFFFF truss + #F43F5E signal beam)
│   ├── icon-mark-light.svg        # Transparent bg, W-Joinery Monogram for light surfaces (#111318 truss + #F43F5E signal beam)
│   ├── icon-mono-dark.svg         # Transparent bg, pure #111318 monochrome W-Joinery Monogram
│   ├── icon-mono-light.svg        # Transparent bg, pure #FFFFFF monochrome W-Joinery Monogram
│   ├── favicon.svg                # 32x32 SVG favicon
│   ├── wordmark-light.svg         # Unboxed horizontal W-Joinery Monogram + Woodstack lockup for light backgrounds
│   └── wordmark-dark.svg          # Unboxed horizontal W-Joinery Monogram + Woodstack lockup for dark backgrounds
├── icons/
│   ├── favicon.ico                # Multi-size ICO (16x16, 32x32, 48x48)
│   ├── favicon-16x16.png
│   ├── favicon-32x32.png
│   ├── favicon-48x48.png
│   ├── apple-touch-icon.png       # 180x180 opaque #111318 (iOS)
│   ├── icon-64.png
│   ├── icon-96.png
│   ├── icon-128.png
│   ├── icon-192.png
│   ├── icon-256.png
│   ├── icon-384.png
│   ├── icon-512.png
│   ├── icon-1024.png
│   ├── icon-192-maskable.png      # PWA maskable (W-Joinery Monogram within 80% safe circle)
│   ├── icon-512-maskable.png      # PWA maskable (W-Joinery Monogram within 80% safe circle)
│   ├── capacitor/
│   │   ├── icon-only.png          # 1024x1024 opaque #111318
│   │   ├── icon-foreground.png    # 1024x1024 transparent (W-Joinery Monogram within 66% Android adaptive safe circle)
│   │   ├── icon-background.png    # 1024x1024 solid #111318
│   │   ├── splash.png             # 2732x2732 light splash (#FAFAFA)
│   │   └── splash-dark.png        # 2732x2732 dark splash (#111318)
│   └── social/
│       └── og-image.png           # 1200x630 Open Graph preview card shared by the app and website
├── tokens/
│   ├── tokens.css                 # CSS custom properties (light & dark themes)
│   ├── tailwind.theme.css         # Tailwind CSS v4 @theme tokens
│   ├── tailwind.preset.js         # Tailwind CSS v3 preset
│   └── tokens.json                # W3C design tokens
└── site.webmanifest               # Web app manifest
```

## Color Palette (Carbon + Coral-Rose)

| Role | Token | Value |
| :--- | :--- | :--- |
| Carbon | `--ws-carbon` | `#111318` |
| Elevated Slate | `--ws-slate` | `#1C2028` |
| Dark Border | `--ws-slate-border` | `#252A34` |
| Pure White | `--ws-white` | `#FFFFFF` |
| Warm Alabaster | `--ws-alabaster` | `#FAFAFA` |
| Soft Surface | `--ws-soft-surface` | `#F4F4F5` |
| Light Border | `--ws-border-light` | `#E4E4E7` |
| Coral-Rose | `--ws-orange` | `#F43F5E` |
| Coral-Rose Hover | `--ws-orange-hover` | `#E11D48` |
| Coral-Rose Highlight | `--ws-orange-highlight` | `#FB7185` |
| Light Tint | `--ws-orange-tint` | `#FEF0F2` |

The app's runtime theme uses the matching `--wp-*` custom properties in `src/client/styles.css`. A theme pack can override any of them.

## Typography (SIL OFL 1.1)

- **Wordmark:** `Geist` SemiBold (600), letter-spacing `-0.032em`
- **UI / Body:** `Inter` (400, 500, 600, 700)
- **Monospace (IDs, dates, Gantt ticks, code):** `JetBrains Mono` (400, 500, 600)

All fonts are self-hosted from `src/client/fonts/`. No CDN.

## Open Graph image

`src/client/public/icons/og-image.png` is the 1200×630 image shared by the Woodstack app and website ("Conduct your agent orchestra."). When importing a brand kit with `npm run mobile:brand -- /path/to/brand-kit`, make sure its `icons/social/og-image.png` contains this same image, because the import copies it over the app's version. If the app and website image changes, update the checksum in `test/lockupSpacing.test.ts`.

## HTML `<head>` Favicon & Manifest Snippet

```html
<link rel="icon" href="/icons/favicon.ico" sizes="48x48" />
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link rel="icon" type="image/png" sizes="32x32" href="/icons/favicon-32x32.png" />
<link rel="icon" type="image/png" sizes="16x16" href="/icons/favicon-16x16.png" />
<link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon.png" />
<link rel="manifest" href="/manifest.webmanifest" />
<meta name="theme-color" content="#111318" />
<meta property="og:image" content="/icons/og-image.png" />
```

## Capacitor Mobile Assets (`@capacitor/assets`)

Copy the 5 files from `icons/capacitor/` into `assets/`, then run:

```bash
npm run mobile:brand
```

which runs `@capacitor/assets generate` with icon background `#111318` and splash backgrounds `#FAFAFA` (light) / `#111318` (dark).

## Copyright & License

Copyright 2026 Klopp US LLC — GNU AGPLv3 + Commercial License. Fonts (`Geist`, `Inter`, `JetBrains Mono`, `Plus Jakarta Sans`) are open-source under the SIL Open Font License 1.1.
