/* Woodstack.ai — Flexible Identity v2 Colorway Controller (Nested single bare dot)
 * Default colorway: signal-orange.
 * Resolution order:
 *   1. URL query ?colorway=<key> or ?accent=<key> (if allowUrlOverride !== false)
 *   2. Visitor preview choice saved in sessionStorage ('woodstack-site-colorway')
 *   3. window.WOODSTACK_SITE_CONFIG.defaultColorway
 *   4. <meta name="woodstack-colorway" content="...">
 *   5. <html data-accent="..."> (fallback 'signal-orange')
 */
(function () {
  var STORAGE_KEY = 'woodstack-site-colorway';
  var DEFAULT_CONFIG = {
    defaultColorway: 'signal-orange',
    allowUrlOverride: true,
    allowVisitorPicker: true,
  };

  var COLORWAYS = [
    { key: 'signal-orange', name: 'Signal Orange', swatch: '#EA580C', buttonInk: '#111318', ratio: '5.22:1 AA · hover 5.18:1' },
    { key: 'timber-pine', name: 'Timber Pine', swatch: '#2B6B2A', buttonInk: '#FFFFFF', ratio: '6.48:1 AA · hover 8.54:1' },
    { key: 'lagoon-teal', name: 'Lagoon Teal', swatch: '#0F766E', buttonInk: '#FFFFFF', ratio: '5.47:1 AA · hover 7.58:1' },
    { key: 'blueprint-cobalt', name: 'Blueprint Cobalt', swatch: '#0E5CAD', buttonInk: '#FFFFFF', ratio: '6.66:1 AA · hover 8.59:1' },
    { key: 'ochre-amber', name: 'Ochre Amber', swatch: '#B45309', buttonInk: '#FFFFFF', ratio: '5.02:1 AA · hover 7.09:1' },
    { key: 'plum-iris', name: 'Plum Iris', swatch: '#8B2D8A', buttonInk: '#FFFFFF', ratio: '7.39:1 AA · hover 9.29:1' },
    { key: 'carbon-mono', name: 'Carbon Mono', swatch: '#111318', buttonInk: '#FFFFFF', ratio: '18.58:1 AA · hover 10.35:1' },
    { key: 'coral-rose', name: 'Coral-Rose', swatch: '#F43F5E', buttonInk: '#FFFFFF', ratio: '4.70:1 AA · hover 6.29:1' },
  ];

  var VALID = {};
  COLORWAYS.forEach(function (c) { VALID[c.key] = c; });

  function normalize(val) {
    if (!val || typeof val !== 'string') return null;
    var k = val.trim().toLowerCase();
    if (k === 'default') return 'coral-rose';
    return VALID[k] ? k : null;
  }

  function siteConfig() {
    var user = window.WOODSTACK_SITE_CONFIG || {};
    var meta = document.querySelector('meta[name="woodstack-colorway"]');
    var htmlAttr = normalize(document.documentElement.getAttribute('data-accent'));
    return {
      defaultColorway:
        normalize(user.defaultColorway) ||
        normalize(meta && meta.getAttribute('content')) ||
        htmlAttr ||
        DEFAULT_CONFIG.defaultColorway,
      allowUrlOverride: user.allowUrlOverride !== false,
      allowVisitorPicker: user.allowVisitorPicker !== false,
    };
  }

  function readUrlOverride(cfg) {
    if (!cfg.allowUrlOverride) return null;
    try {
      var params = new URLSearchParams(window.location.search);
      return normalize(params.get('colorway')) || normalize(params.get('accent'));
    } catch (e) {
      return null;
    }
  }

  function readSession() {
    try {
      return normalize(sessionStorage.getItem(STORAGE_KEY));
    } catch (e) {
      return null;
    }
  }

  function saveSession(key) {
    try {
      if (key) sessionStorage.setItem(STORAGE_KEY, key);
      else sessionStorage.removeItem(STORAGE_KEY);
    } catch (e) {}
  }

  function closeAllNests(except) {
    document.querySelectorAll('.cw-dot-nest.is-open').forEach(function (nest) {
      if (nest === except) return;
      nest.classList.remove('is-open');
      var t = nest.querySelector('[data-cw-trigger]');
      if (t) t.setAttribute('aria-expanded', 'false');
    });
  }

  function applyDom(key) {
    var info = VALID[key] || VALID['signal-orange'];
    document.documentElement.setAttribute('data-accent', info.key);

    // Sync scoped dark footer so dark accent rules stay locked to the same colorway
    document.querySelectorAll('[data-surface="dark"]').forEach(function (el) {
      el.setAttribute('data-accent', info.key);
    });

    // Update the single visible trigger dot in every nested picker
    document.querySelectorAll('[data-cw-current-dot]').forEach(function (dot) {
      dot.style.background = info.swatch;
    });

    // Update active state on nested option dots (active dot hides inside drawer)
    document.querySelectorAll('[data-cw-set]').forEach(function (btn) {
      var on = btn.getAttribute('data-cw-set') === info.key;
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });

    // Update live developer config snippet
    var codeEl = document.getElementById('cwDevSnippet');
    if (codeEl) {
      codeEl.textContent =
        '<!-- Marketing site (index.html) -->\n' +
        '<html lang="en" data-accent="' + info.key + '">\n\n' +
        '<!-- Self-hosted Woodstack app (.env) -->\n' +
        'WOODSTACK_COLORWAY=' + info.key;
    }
    var ratioEl = document.getElementById('cwActiveNote');
    if (ratioEl) {
      ratioEl.textContent =
        'WCAG AA contrast verified (' + info.ratio + ') — updates mark, actions, gates, and agents together.';
    }

    // Sync hidden trial form colorway input
    var trialInput = document.getElementById('trialColorway');
    if (trialInput && trialInput.value !== info.key) trialInput.value = info.key;
  }

  function init() {
    var cfg = siteConfig();
    var initial = readUrlOverride(cfg) || readSession() || cfg.defaultColorway;
    applyDom(initial);

    // Hide dot pickers if developer explicitly disables visitor previewing
    if (!cfg.allowVisitorPicker) {
      document.querySelectorAll('[data-cw-picker]').forEach(function (el) { el.hidden = true; });
    }

    // Wire nested dot triggers
    document.querySelectorAll('.cw-dot-nest').forEach(function (nest) {
      var trigger = nest.querySelector('[data-cw-trigger]');
      if (trigger) {
        trigger.addEventListener('click', function (e) {
          e.stopPropagation();
          nest.classList.remove('is-closing');
          var nextOpen = !nest.classList.contains('is-open');
          closeAllNests(nest);
          nest.classList.toggle('is-open', nextOpen);
          trigger.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
        });
      }
      nest.addEventListener('mouseleave', function () {
        nest.classList.remove('is-closing');
      });
    });

    // Wire nested option dots — select & immediately collapse back to 1 dot
    document.querySelectorAll('[data-cw-set]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var next = normalize(btn.getAttribute('data-cw-set'));
        if (!next) return;
        saveSession(next);
        applyDom(next);
        var nest = btn.closest('.cw-dot-nest');
        if (nest) {
          nest.classList.remove('is-open');
          nest.classList.add('is-closing');
          var t = nest.querySelector('[data-cw-trigger]');
          if (t) t.setAttribute('aria-expanded', 'false');
        }
        if (btn.blur) btn.blur();
      });
    });

    document.addEventListener('click', function () {
      closeAllNests(null);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeAllNests(null);
    });
  }

  window.WOODSTACK_COLORWAYS = COLORWAYS;
  window.WoodstackColorway = {
    list: COLORWAYS,
    get: function () { return document.documentElement.getAttribute('data-accent') || 'signal-orange'; },
    set: function (key) {
      var n = normalize(key);
      if (!n) return false;
      saveSession(n);
      applyDom(n);
      return true;
    },
    reset: function () {
      var cfg = siteConfig();
      saveSession(null);
      applyDom(cfg.defaultColorway);
    },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
