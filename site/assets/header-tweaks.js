/* Woodstack.ai — header tweaks: nested header colorway picker + Stacky in the header. */
(function () {
  'use strict';
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
  var fineHover = window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)');

  function colorName(key) {
    var list = window.WOODSTACK_COLORWAYS || [];
    for (var i = 0; i < list.length; i++) if (list[i].key === key) return list[i].name;
    return key;
  }
  function currentKey() {
    return document.documentElement.getAttribute('data-accent') || 'coral-rose';
  }

  /* ---------------- Header colorway picker ---------------- */
  function initPicker() {
    var root = document.querySelector('[data-hdr-cw]');
    if (!root) return;
    var trigger = root.querySelector('[data-hdr-cw-trigger]');
    var panel = root.querySelector('.hdr-cw-panel');
    var opts = Array.prototype.slice.call(panel.querySelectorAll('[role="radio"]'));
    var pinned = false;      // opened by tap, click, or keyboard: stays open until dismissed
    var hoverOpened = false;
    var suppressFocusOpen = false;
    var lastPointerType = 'mouse';
    var openedByThisPress = false;

    function isOpen() { return root.classList.contains('is-expanded'); }
    function setOpen(open) {
      root.classList.toggle('is-expanded', open);
      trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (!open) { pinned = false; hoverOpened = false; }
    }
    function syncLabel() {
      trigger.setAttribute('aria-label', 'Colorway: ' + colorName(currentKey()) + '. Change colorway');
      var k = currentKey();
      opts.forEach(function (o) { o.setAttribute('tabindex', o.getAttribute('data-cw-set') === k ? '0' : '-1'); });
    }
    function checkedIndex() {
      var k = currentKey();
      for (var i = 0; i < opts.length; i++) if (opts[i].getAttribute('data-cw-set') === k) return i;
      return 0;
    }
    function choose(i, focus) {
      var o = opts[(i + opts.length) % opts.length];
      if (window.WoodstackColorway) window.WoodstackColorway.set(o.getAttribute('data-cw-set'));
      syncLabel();
      if (focus) o.focus();
    }

    syncLabel();
    new MutationObserver(syncLabel).observe(document.documentElement, { attributes: true, attributeFilter: ['data-accent'] });

    trigger.addEventListener('pointerdown', function (e) { lastPointerType = e.pointerType || 'mouse'; openedByThisPress = false; });

    // Hover (mouse only) expands; leaving collapses unless it was pinned open.
    root.addEventListener('pointerenter', function (e) {
      if (e.pointerType && e.pointerType !== 'mouse') return;
      if (fineHover && !fineHover.matches) return;
      if (!isOpen()) { hoverOpened = true; setOpenKeep(true); }
    });
    root.addEventListener('pointerleave', function (e) {
      if (e.pointerType && e.pointerType !== 'mouse') return;
      if (!pinned && !root.contains(document.activeElement)) setOpen(false);
    });
    function setOpenKeep(open) {
      root.classList.toggle('is-expanded', open);
      trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    }

    // Keyboard focus-within expands.
    root.addEventListener('focusin', function () {
      if (suppressFocusOpen) { suppressFocusOpen = false; return; }
      if (!isOpen()) { pinned = true; openedByThisPress = true; setOpenKeep(true); }
    });
    root.addEventListener('focusout', function (e) {
      if (!root.contains(e.relatedTarget)) setOpen(false);
    });

    trigger.addEventListener('click', function (e) {
      e.stopPropagation();
      if (lastPointerType === 'mouse' && fineHover && fineHover.matches) {
        // Mouse hover already expanded it; a click pins it open.
        pinned = true; setOpenKeep(true);
        return;
      }
      // Touch / pen: first tap expands, a second tap on the trigger collapses.
      // If this same tap focused the trigger and focus already expanded it, keep it open.
      if (isOpen() && pinned && !openedByThisPress) { setOpen(false); }
      else { pinned = true; setOpenKeep(true); }
      openedByThisPress = false;
    });

    opts.forEach(function (o, i) {
      o.addEventListener('click', function (e) {
        e.stopPropagation();
        choose(i, false);
        setOpen(false);
        suppressFocusOpen = true;
        trigger.focus({ preventScroll: true });
        setTimeout(function () { suppressFocusOpen = false; }, 0);
      });
    });

    root.addEventListener('keydown', function (e) {
      var idx = opts.indexOf(document.activeElement);
      if (e.key === 'Escape') {
        if (isOpen()) {
          e.preventDefault();
          setOpen(false);
          suppressFocusOpen = true;
          trigger.focus({ preventScroll: true });
          setTimeout(function () { suppressFocusOpen = false; }, 0);
        }
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
        e.preventDefault();
        if (!isOpen()) { pinned = true; setOpenKeep(true); }
        if (document.activeElement === trigger) opts[checkedIndex()].focus();
        else choose(idx + 1, true);
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
        e.preventDefault();
        if (!isOpen()) { pinned = true; setOpenKeep(true); }
        if (document.activeElement === trigger) opts[checkedIndex()].focus();
        else choose(idx - 1, true);
      } else if (e.key === 'Home' && idx >= 0) {
        e.preventDefault(); choose(0, true);
      } else if (e.key === 'End' && idx >= 0) {
        e.preventDefault(); choose(opts.length - 1, true);
      } else if ((e.key === 'Enter' || e.key === ' ') && idx >= 0) {
        // Let the button click fire, then collapse.
      }
    });

    document.addEventListener('pointerdown', function (e) {
      if (isOpen() && !root.contains(e.target)) setOpen(false);
    }, true);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && isOpen() && !root.contains(document.activeElement)) setOpen(false);
    });
  }

  /* ---------------- Stacky in the header ---------------- */
  function initStacky() {
    var el = document.querySelector('[data-hdr-stacky]');
    var header = document.querySelector('.jp-header-inner');
    if (!el || !header) return;
    var left = header.querySelector('.jp-nav-left');
    var actions = header.querySelector('.jp-nav-actions');
    var picker = header.querySelector('[data-hdr-cw]');

    var lane = null;        // left positions, relative to the main header bar
    var x = 0, dir = 1, placed = false;
    var timer = null, timerFn = null, deadline = 0, remaining = 0;
    var raf = null, move = null;
    var paused = !!document.hidden;
    var busy = false;
    var lastBout = '';
    var cooldownUntil = 0;

    function reduced() { return !!(reduceMotion && reduceMotion.matches); }
    function rand(a, b) { return a + Math.random() * (b - a); }
    function clamp(v) { return lane ? Math.max(lane.min, Math.min(lane.max, v)) : v; }
    function setPose(p) { el.setAttribute('data-pose', p); }
    function render() { el.style.transform = 'translate3d(' + x.toFixed(1) + 'px, 0, 0)'; }

    function cancelTimer() {
      if (timer) clearTimeout(timer);
      timer = null; timerFn = null;
    }
    function arm(ms) {
      deadline = performance.now() + ms;
      timer = setTimeout(function () {
        var fn = timerFn;
        timer = null; timerFn = null;
        if (fn && !paused) fn();
      }, ms);
    }
    function later(fn, ms) {
      cancelTimer();
      timerFn = fn;
      if (!paused) arm(ms); else remaining = ms;
    }
    function clear() {
      cancelTimer();
      if (raf) cancelAnimationFrame(raf);
      raf = null; move = null;
    }

    function measure() {
      var hb = header.getBoundingClientRect();
      var w = el.getBoundingClientRect().width || 26.25;
      var lb = left.getBoundingClientRect();
      var rb = actions.getBoundingClientRect().left;
      Array.prototype.forEach.call(actions.children, function (c) {
        var r = c.getBoundingClientRect();
        if (r.width > 0 && r.left < rb) rb = r.left;
      });
      if (picker && !picker.hidden) rb = Math.min(rb, picker.getBoundingClientRect().left);
      // Clearance contains the padded 44px hover area and the scaled shadow.
      var clearance = Math.max(28, (44 - w) / 2 + 16);
      var min = lb.right - hb.left + clearance;
      var max = rb - hb.left - clearance - w;
      var mobile = window.innerWidth <= 820;
      var need = mobile ? 24 : 120;
      if (max - min < need) { lane = null; el.classList.remove('is-ready'); return; }
      lane = { min: min, max: max, mobile: mobile };
      if (!placed) { x = min + (max - min) * 0.35; placed = true; }
      x = clamp(x);
      render();
      el.classList.add('is-ready');
    }

    function rest() {
      busy = false;
      el.classList.remove('is-dancing', 'is-walking', 'is-running');
      setPose('stand');
      el.setAttribute('data-activity', 'idle');
    }
    function schedule(ms) {
      rest();
      if (!lane || reduced()) return;
      later(automatic, ms);
    }

    function targetFor(distance) {
      // Prefer continuing in the current direction; turn around if there is not enough room.
      var room = dir > 0 ? lane.max - x : x - lane.min;
      if (room < distance) {
        var other = dir > 0 ? x - lane.min : lane.max - x;
        if (other > room) dir = -dir;
      }
      return clamp(x + dir * distance);
    }

    function frame(now) {
      raf = null;
      if (paused || !move) return;
      if (!lane) { start(); return; }
      var dt = move.last == null ? 0 : Math.min(64, now - move.last);
      move.last = now;
      move.elapsed += dt;
      var t = Math.min(1, move.elapsed / move.duration);
      var eased = move.running ? (1 - Math.pow(1 - t, 1.6)) : (t * t * (3 - 2 * t));
      x = clamp(move.from + (move.to - move.from) * eased);
      render();
      if (t >= 1) {
        var done = move.done;
        move = null;
        el.classList.remove('is-walking', 'is-running');
        setPose('stand');
        done();
        return;
      }
      var phase = Math.floor(move.elapsed / (move.running ? 130 : 320)) % 2;
      setPose(phase ? 'walk-a' : 'walk-b');
      raf = requestAnimationFrame(frame);
    }

    function travel(distance, duration, running, done) {
      var to = targetFor(distance);
      if (to !== x) dir = to > x ? 1 : -1;
      el.setAttribute('data-face', String(dir));
      el.classList.add(running ? 'is-running' : 'is-walking');
      move = { from: x, to: to, duration: duration, elapsed: 0, last: null, running: running, done: done };
      // If moving flips made no change, the next bout can still choose a side.
      if (to === x) dir = -dir;
      raf = requestAnimationFrame(frame);
    }

    function finish() {
      cooldownUntil = performance.now() + 700;
      schedule(rand(25000, 45000));
    }
    function dance(ms) {
      setPose('dance');
      el.classList.add('is-dancing');
      later(finish, ms);
    }
    function begin(kind) {
      clear();
      busy = true;
      el.classList.remove('is-dancing', 'is-walking', 'is-running');
      el.setAttribute('data-activity', kind);
    }

    function automatic() {
      if (!lane || reduced() || paused) return;
      // Avoid always repeating the same kind of bout.
      var kind = Math.random() < 0.2 ? lastBout : (lastBout === 'walk' ? 'dance' : 'walk');
      if (!kind) kind = Math.random() < 0.5 ? 'walk' : 'dance';
      lastBout = kind;
      begin(kind);
      if (kind === 'walk') {
        var mobile = lane.mobile;
        travel(mobile ? rand(30, 48) : rand(65, 110), rand(3200, 4600), false, finish);
      } else {
        dance(rand(3200, 4500));
      }
    }

    function trigger() {
      if (!lane || paused || busy || document.hidden) return;
      if (performance.now() < cooldownUntil) return;
      if (reduced()) {
        begin('wave');
        setPose('wave');
        later(function () {
          cooldownUntil = performance.now() + 700;
          rest();
        }, 800);
        return;
      }
      begin('hover');
      travel(lane.mobile ? 55 : 95, 1000, true, function () {
        later(function () { dance(1800); }, 120);
      });
    }

    el.addEventListener('pointerenter', function (e) {
      if (e.pointerType === 'touch' || e.pointerType === 'pen') return;
      trigger();
    });
    var downType = '';
    el.addEventListener('pointerdown', function (e) { downType = e.pointerType || ''; });
    el.addEventListener('click', function (e) {
      if (e.detail === 0) return;
      if (downType === 'touch' || downType === 'pen') trigger();
      downType = '';
    });

    function start() {
      clear();
      measure();
      schedule(rand(12000, 20000));
    }

    el.setAttribute('data-face', '1');
    start();

    var rT = null;
    window.addEventListener('resize', function () {
      measure();
      clearTimeout(rT);
      rT = setTimeout(function () {
        measure();
        if (!lane) {
          clear();
          rest();
        } else if (busy && !move && !timerFn) {
          finish();
        } else if (!busy && !timerFn && !reduced()) {
          schedule(rand(25000, 45000));
        }
        if (move && lane) move.to = clamp(move.to);
      }, 150);
    });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(measure);

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        if (paused) return;
        if (timer) {
          remaining = Math.max(0, deadline - performance.now());
          clearTimeout(timer);
          timer = null;
        }
        if (raf) cancelAnimationFrame(raf);
        raf = null;
        paused = true;
        el.classList.add('is-hidden-tab');
      } else {
        if (!paused) return;
        paused = false;
        el.classList.remove('is-hidden-tab');
        if (timerFn) arm(remaining);
        if (move) {
          move.last = null;
          raf = requestAnimationFrame(frame);
        }
      }
    });
    if (paused) el.classList.add('is-hidden-tab');
    if (reduceMotion && reduceMotion.addEventListener) reduceMotion.addEventListener('change', start);
  }

  // Keep old #colorways bookmarks working now that the lower picker is gone.
  function legacyAnchor() {
    if (location.hash !== '#colorways') return;
    var product = document.getElementById('product-views');
    if (product) product.scrollIntoView();
  }
  window.addEventListener('hashchange', legacyAnchor);

  function boot() { initPicker(); initStacky(); legacyAnchor(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

