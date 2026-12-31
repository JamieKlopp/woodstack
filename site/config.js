/*
 * Woodstack marketing site runtime config.
 *
 * WOODSTACK_API_BASE is the origin that serves POST /api/trial.
 *   ""                      -> same-origin: the form posts to /api/trial on this site's host
 *                              (use this when Cloudflare Pages/Workers routes /api/trial).
 *   "https://api.example"   -> the form posts to https://api.example/api/trial
 *                              (the API must allow CORS from https://woodstack.ai).
 *
 * Resolution order in app.js:
 *   1. window.WOODSTACK_API_BASE, if it is a non-empty string
 *   2. <meta name="woodstack-api-base" content="...">, if it is a non-empty string
 *   3. "" (same-origin /api/trial)
 *
 * Cloud & Ops: edit the value below before deploy. No rebuild step is required.
 */
window.WOODSTACK_API_BASE = "https://api.woodstack.ai";
