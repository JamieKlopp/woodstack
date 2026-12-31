# Woodstack Marketing Site (`#05 Japandi · Signal Orange`)

Static, zero-CDN website implementing the **#05 Japandi** editorial layout with **Signal Orange** (`signal-orange`) as the default colorway and all 8 **Woodstack Flexible Identity v2** colorways built in.

## Files

- `index.html` — Complete landing page with inline 7-beat Joyful Line Stacky hero, interactive 5-tab workspace preview, Shoji Monograph chapters, colorway configurator, 7 live importers, pricing ledger, trial request form, and dark shoji footer.
- `styles.css` — Japandi paper/joinery design tokens, all 8 canonical light + dark colorway definitions (including the Signal Orange light-hover white text AA fix, `5.18:1`), and responsive reduced-motion rules.
- `colorways.js` — Developer and visitor colorway controller.
- `assets/joyful-line.svg` & `assets/joyful-line.js` — Accent-adaptive 7-beat Joyful Line Stacky animation (works both inline and via external fetch).

## Developer Colorway Configuration

Change the site default in one line using any of the 8 keys:

- `signal-orange` *(default)*
- `timber-pine`
- `lagoon-teal`
- `blueprint-cobalt`
- `ochre-amber`
- `plum-iris`
- `carbon-mono`
- `coral-rose`

Options (highest priority wins):

1. URL query preview: `https://woodstack.ai/?colorway=lagoon-teal`
2. Visitor preview selection in `sessionStorage` (`woodstack-site-colorway`)
3. JavaScript config before `colorways.js`:
   ```html
   <script>
     window.WOODSTACK_SITE_CONFIG = {
       defaultColorway: 'timber-pine',
       allowUrlOverride: true,
       allowVisitorPicker: true,
     };
   </script>
   ```
4. `<meta name="woodstack-colorway" content="signal-orange">`
5. `<html lang="en" data-accent="signal-orange">`

For self-hosted Woodstack app instances, set `WOODSTACK_COLORWAY=signal-orange` in `.env` (or choose a colorway during first-run setup or in **Admin Console → Branding**).
