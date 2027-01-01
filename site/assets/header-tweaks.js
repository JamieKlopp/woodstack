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

    var lane = null;        // { min, max } left positions, relative to the main header bar
    var x = 0, dir = 1;
    var pose = 'stand';
    var timer = null, raf = null;
    var walk = null;
    var paused = false;

    function setPose(p) { pose = p; el.setAttribute('data-pose', p); }
    function render() { el.style.transform = 'translate3d(' + x.toFixed(1) + 'px, 0, 0)'; }

    function measure() {
      var hb = header.getBoundingClientRect();
      var w = el.offsetWidth || 21;
      var lb = left.getBoundingClientRect();
      // Right boundary: the leftmost visible control in the actions (picker or button), and never under the picker panel.
      var rb = actions.getBoundingClientRect().left;
      Array.prototype.forEach.call(actions.children, function (c) {
        var r = c.getBoundingClientRect();
        if (r.width > 0 && r.left < rb) rb = r.left;
      });
      if (picker && !picker.hidden) rb = Math.min(rb, picker.getBoundingClientRect().left);
      var min = lb.right - hb.left + 28;
      var max = rb - hb.left - 28 - w;
      var mobile = window.innerWidth <= 820;
      var need = mobile ? 24 : 120;
      if (max - min < need) { lane = null; el.classList.remove('is-ready'); return; }
      lane = { min: min, max: max, mobile: mobile };
      if (x < min || x > max) x = min + (max - min) * 0.35;
      render();
      el.classList.add('is-ready');
    }

    function clear() { if (timer) { clearTimeout(timer); timer = null; } if (raf) { cancelAnimationFrame(raf); raf = null; } }
    function later(fn, ms) { timer = setTimeout(function () { timer = null; if (!paused) fn(); }, ms); }

    function standStill() {
      clear();
      setPose('stand');
      el.classList.remove('is-dancing');
      el.setAttribute('data-face', '1');
      if (lane) { x = lane.min + (lane.max - lane.min) * 0.5; render(); }
    }

    function step(now) {
      raf = null;
      if (paused || !walk) return;
      if (!lane) { walk = null; return; }
      var dt = Math.min(64, now - walk.last); walk.last = now;
      var speed = 26; // px per second: a slow stroll
      x += dir * speed * dt / 1000;
      if ((dir > 0 && x >= walk.to) || (dir < 0 && x <= walk.to)) {
        x = walk.to; render();
        var done = walk.done; walk = null;
        setPose('stand');
        done();
        return;
      }
      x = Math.max(lane.min, Math.min(lane.max, x));
      render();
      var phase = Math.floor(now / 380) % 2;
      setPose(phase ? 'walk-a' : 'walk-b');
      raf = requestAnimationFrame(step);
    }

    function walkTo(to, done) {
      dir = to >= x ? 1 : -1;
      el.setAttribute('data-face', String(dir));
      walk = { to: to, last: performance.now(), done: done };
      raf = requestAnimationFrame(step);
    }

    function dance(done) {
      setPose('dance');
      el.classList.add('is-dancing');
      later(function () {
        el.classList.remove('is-dancing');
        setPose('stand');
        done();
      }, 2600);
    }

    function cycle() {
      if (!lane || paused) return;
      if (reduceMotion && reduceMotion.matches) { standStill(); return; }
      if (lane.mobile) {
        // Phones: Stacky stays put and does a small, occasional dance.
        setPose('stand');
        later(function () { dance(function () { later(cycle, 14000); }); }, 9000);
        return;
      }
      // Desktop: quiet gap, stroll across the free gap, pause, brief dance, stroll back.
      setPose('stand');
      later(function () {
        if (!lane) return;
        var target = dir > 0 ? lane.max : lane.min;
        if (Math.abs(target - x) < 30) target = dir > 0 ? lane.min : lane.max;
        walkTo(target, function () {
          later(function () {
            dance(function () {
              later(function () {
                if (!lane) return;
                var back = dir > 0 ? lane.min : lane.max;
                walkTo(back, function () { later(cycle, 6000); });
              }, 1200);
            });
          }, 1400);
        });
      }, 7000);
    }

    function start() {
      clear(); walk = null;
      measure();
      if (!lane) return;
      if (reduceMotion && reduceMotion.matches) { standStill(); return; }
      cycle();
    }

    setPose('stand');
    start();

    var rT = null;
    window.addEventListener('resize', function () {
      clearTimeout(rT);
      rT = setTimeout(start, 150);
    });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { measure(); });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        paused = true;
        clear();
        if (walk) { walk.pausedAt = true; }
        el.classList.add('is-hidden-tab');
      } else {
        paused = false;
        if (walk && lane) { walk.last = performance.now(); raf = requestAnimationFrame(step); }
        else if (lane && !(reduceMotion && reduceMotion.matches)) cycle();
      }
    });
    if (reduceMotion && reduceMotion.addEventListener) reduceMotion.addEventListener('change', start);
  }

  function boot() { initPicker(); initStacky(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

