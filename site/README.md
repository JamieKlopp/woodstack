# Woodstack marketing site

Static website for Woodstack. The homepage uses Brand Kit v2: the W-Joinery Monogram, an unboxed Geist SemiBold wordmark, and Coral-Rose (coral-rose) as the default accent. All 8 colorways are available.

## Files

- index.html — Homepage with five sections: hero with the Joyful Line animation, product screenshot and colorway picker, what Woodstack does, pricing, and the signup form.
- styles.css — Homepage styles, colorway tokens, and responsive rules.
- styles-legacy.css — Styles for the Moving from pages and the legal pages.
- colorways.js — Colorway controller for the homepage.
- assets/joyful-line.js — Joyful Line animation controller. The animation is inline in index.html.
- switch-from-* — Moving from pages for Trello, Asana, monday.com, Jira, ClickUp, Smartsheet, and Airtable.
- terms, privacy, license, subprocessors — Legal pages.

## Developer Colorway Configuration

Change the site default in one line using any of the 8 keys:

- coral-rose (default)
- signal-orange
- timber-pine
- lagoon-teal
- blueprint-cobalt
- ochre-amber
- plum-iris
- carbon-mono

Options (highest priority wins):

1. URL query preview: https://woodstack.ai/?colorway=lagoon-teal
2. Visitor preview selection in sessionStorage (woodstack-site-colorway)
3. JavaScript config before colorways.js.
4. meta name woodstack-colorway content coral-rose
5. html data-accent coral-rose

For self-hosted Woodstack app instances, set WOODSTACK_COLORWAY in .env, or choose a colorway during first-run setup or in Admin Console, Branding.
