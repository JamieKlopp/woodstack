#!/usr/bin/env node
// Applies a Waypoint brand kit to the web app and the native iOS/Android shells.
//
//   npm run mobile:brand                       # uses brand/ (the checked-in Woodstack production kit tokens) and assets/
//   npm run mobile:brand -- /path/to/kit       # copies a kit shaped like production-kit first
//
// A kit directory contains svg/, icons/ (with capacitor/ and social/), and tokens/.
// Source images for @capacitor/assets live in assets/: icon-only.png, icon-foreground.png,
// icon-background.png, splash.png, splash-dark.png (all optional except icon-only.png or icon-foreground.png).
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const root = path.resolve(import.meta.dirname, '..')
const kit = process.argv[2] ? path.resolve(process.argv[2]) : null
const pub = path.join(root, 'src', 'client', 'public')

function copy(from, to) {
  if (!fs.existsSync(from)) return false
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.copyFileSync(from, to)
  console.log('copied', path.relative(root, to))
  return true
}

if (kit) {
  if (!fs.existsSync(kit)) {
    console.error('Brand kit not found: ' + kit)
    process.exit(1)
  }
  const svgDir = path.join(kit, 'svg')
  if (fs.existsSync(svgDir)) for (const f of fs.readdirSync(svgDir)) if (f.endsWith('.svg')) copy(path.join(svgDir, f), path.join(pub, 'brand', f))
  const icons = path.join(kit, 'icons')
  if (fs.existsSync(icons)) {
    for (const f of fs.readdirSync(icons)) {
      if (fs.statSync(path.join(icons, f)).isFile()) copy(path.join(icons, f), path.join(pub, 'icons', f))
    }
  }
  copy(path.join(kit, 'svg', 'favicon.svg'), path.join(pub, 'favicon.svg'))
  for (const f of ['favicon.ico', 'favicon-32x32.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png']) copy(path.join(icons, f), path.join(pub, f))
  copy(path.join(icons, 'icon-512-maskable.png'), path.join(pub, 'icons', 'icon-maskable-512.png'))
  // Supply the same Open Graph image used by the Woodstack website.
  copy(path.join(icons, 'social', 'og-image.png'), path.join(pub, 'icons', 'og-image.png'))
  const tokens = path.join(kit, 'tokens')
  if (fs.existsSync(tokens)) for (const f of fs.readdirSync(tokens)) copy(path.join(tokens, f), path.join(root, 'brand', 'tokens', f))
  const cap = path.join(icons, 'capacitor')
  if (fs.existsSync(cap)) for (const f of fs.readdirSync(cap)) copy(path.join(cap, f), path.join(root, 'assets', f))
}

const args = [
  '@capacitor/assets',
  'generate',
  '--ios',
  '--android',
  '--iconBackgroundColor',
  '#111318',
  '--iconBackgroundColorDark',
  '#111318',
  '--splashBackgroundColor',
  '#FAFAFA',
  '--splashBackgroundColorDark',
  '#111318',
]
const res = spawnSync('npx', args, { cwd: root, stdio: 'inherit' })
process.exit(res.status ?? 1)
