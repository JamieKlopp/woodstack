/* Woodstack.ai — homepage board screenshot follows the colorway picker.
 * The picker (colorways.js) writes the active colorway to <html data-accent="...">.
 * This script mirrors that attribute onto the board screenshot:
 *   - On load, the inline script next to the image has already set the stored/default
 *     colorway's capture (Coral-Rose by default), so only that one image loads eagerly.
 *   - The other seven captures load when the pointer, keyboard focus, or touch reaches a
 *     colorway picker, or a few seconds after the page has loaded, whichever comes first.
 *   - Switching crossfades over 180 ms; with prefers-reduced-motion it swaps instantly.
 */
(function () {
  var KEYS = ['coral-rose', 'signal-orange', 'ochre-amber', 'timber-pine', 'lagoon-teal', 'blueprint-cobalt', 'plum-iris', 'carbon-mono'];
  var NAMES = {
    'coral-rose': 'Coral-Rose', 'signal-orange': 'Signal Orange', 'ochre-amber': 'Ochre Amber', 'timber-pine': 'Timber Pine',
    'lagoon-teal': 'Lagoon Teal', 'blueprint-cobalt': 'Blueprint Cobalt', 'plum-iris': 'Plum Iris', 'carbon-mono': 'Carbon Mono'
  };
  var BASE_ALT = 'Woodstack Kanban board with columns, priorities, and assignees';

  function src(key) { return '/assets/screens/board-' + key + '.webp'; }
  function current() {
    var k = document.documentElement.getAttribute('data-accent');
    return KEYS.indexOf(k) >= 0 ? k : 'coral-rose';
  }
  function altFor(key) { return BASE_ALT + ', in the ' + NAMES[key] + ' colorway'; }

  var shot = document.querySelector('[data-board-shot]');
  if (!shot) return;
  var layers = shot.querySelectorAll('.lh-shot-layer');
  if (layers.length < 2) return;
  var shown = 0;
  var active = layers[0].getAttribute('data-accent-shown') || 'coral-rose';
  var desired = active;
  var token = 0;
  var preloaded = false;

  function preloadAll() {
    if (preloaded) return;
    preloaded = true;
    KEYS.forEach(function (k) {
      if (k === active) return;
      var im = new Image();
      im.decoding = 'async';
      im.src = src(k);
    });
  }

  function settle(next, key) {
    var prev = layers[shown];
    next.classList.add('is-shown');
    prev.classList.remove('is-shown');
    prev.setAttribute('aria-hidden', 'true');
    prev.alt = '';
    next.removeAttribute('aria-hidden');
    next.alt = altFor(key);
    shown = next === layers[0] ? 0 : 1;
    active = key;
    shot.setAttribute('data-accent-shown', key);
  }

  function show(key) {
    desired = key;
    var my = ++token;
    if (key === active) return;
    var next = layers[1 - shown];
    next.src = src(key);
    next.setAttribute('data-accent-shown', key);
    var done = function () {
      if (my !== token || desired !== key) return;
      settle(next, key);
    };
    if (next.decode) next.decode().then(done, done);
    else if (next.complete) done();
    else { next.onload = done; next.onerror = done; }
  }

  function sync() {
    var key = current();
    if (key !== desired) show(key);
  }

  new MutationObserver(sync).observe(document.documentElement, { attributes: true, attributeFilter: ['data-accent'] });
  // colorways.js applies the stored/URL colorway on DOMContentLoaded (it loads before this script,
  // so its listener runs first). The static markup says coral-rose until then, so sync only after.
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', sync);
  else sync();

  var warm = function () { preloadAll(); };
  document.querySelectorAll('[data-cw-picker], [data-cw-set], [data-cw-trigger]').forEach(function (el) {
    el.addEventListener('pointerenter', warm, { once: true, passive: true });
    el.addEventListener('focusin', warm, { once: true });
    el.addEventListener('touchstart', warm, { once: true, passive: true });
  });
  // Warm the other captures only once the page has loaded and settled, so they never
  // compete with the first render. Hover, focus, or touch on a picker warms them sooner.
  var later = function () {
    setTimeout(function () {
      if ('requestIdleCallback' in window) requestIdleCallback(warm, { timeout: 3000 });
      else warm();
    }, 2500);
  };
  if (document.readyState === 'complete') later();
  else window.addEventListener('load', later, { once: true });
})();
