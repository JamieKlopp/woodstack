/* Joyful Line homepage hero controller — adapted for inline + external SVG and 8 flexible colorways.
 * Plays once per visitor, honors prefers-reduced-motion, includes Skip and Replay controls.
 */
(function () {
  var root = document.getElementById("joyfulLine");
  if (!root) return;
  var skip = document.getElementById("joyfulSkip");
  var replay = document.getElementById("joyfulReplay");
  var stage = document.getElementById("joyfulStage");
  var beatLabel = document.getElementById("joyfulBeatLabel");
  var KEY = "woodstack-joyful-line-seen";
  var SCHEDULE = [
    ["s2", 1400],
    ["s3", 2800],
    ["s4", 4400],
    ["s5", 6400],
    ["s6", 8100],
    ["s7", 9300],
  ];
  var BEAT_NAMES = {
    s1: "01 / Scattered tasks",
    s2: "02 / Human steps in",
    s3: "03 / AI crew arrives",
    s4: "04 / Work organized",
    s5: "05 / Approval gate pause",
    s6: "06 / Human approves",
    s7: "07 / Quietly shipped",
  };
  var beats = ["s1", "s2", "s3", "s4", "s5", "s6", "s7"];
  var motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  var timer = null;
  var loaded = false;
  var failed = false;
  var inView = true;
  var pending = false;
  var playing = false;
  var paused = false;
  var played = false;
  var completedOrSkipped = false;
  var nextStep = 0;
  var elapsed = 0;
  var segmentStart = 0;

  function reduced() { return motion.matches; }
  function seenNow() {
    try { return sessionStorage.getItem(KEY) === "1"; } catch (e) { return false; }
  }
  function markSeen() {
    try { sessionStorage.setItem(KEY, "1"); } catch (e) {}
  }
  function stopTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function setBeat(beat) {
    beats.forEach(function (b) { root.classList.remove(b); });
    root.classList.add(beat, "is-live");
    root.setAttribute("data-state", beat === "s7" ? "final" : beat);
    if (beatLabel && BEAT_NAMES[beat]) beatLabel.textContent = BEAT_NAMES[beat];
    var active = beat !== "s7";
    if (skip) skip.hidden = !active;
    if (replay) replay.hidden = active || reduced() || failed;
  }

  function settle() {
    stopTimer();
    playing = false;
    paused = false;
    pending = false;
    root.classList.remove("is-paused");
    setBeat("s7");
  }

  function finish() {
    settle();
    completedOrSkipped = true;
    markSeen();
  }

  function scheduleNext() {
    stopTimer();
    if (!playing || paused || nextStep >= SCHEDULE.length) return;
    var step = SCHEDULE[nextStep];
    segmentStart = Date.now();
    timer = setTimeout(function () {
      elapsed = step[1];
      nextStep++;
      timer = null;
      if (step[0] === "s7") finish();
      else {
        setBeat(step[0]);
        scheduleNext();
      }
    }, Math.max(0, step[1] - elapsed));
  }

  function play() {
    stopTimer();
    pending = false;
    root.classList.remove("reduced", "is-paused", "is-static");
    playing = true;
    paused = false;
    played = true;
    nextStep = 0;
    elapsed = 0;
    setBeat("s1");
    scheduleNext();
  }

  function maybeStart() {
    if (!loaded || failed) return;
    if (playing) {
      if (inView && paused) {
        paused = false;
        root.classList.remove("is-paused");
        scheduleNext();
      } else if (!inView && !paused) {
        elapsed += Date.now() - segmentStart;
        paused = true;
        stopTimer();
        root.classList.add("is-paused");
      }
      return;
    }
    if (!pending) return;
    if (reduced()) { settle(); return; }
    if (inView) play();
  }

  if (skip) skip.addEventListener("click", function () {
    finish();
    if (replay && !replay.hidden) replay.focus({ preventScroll: true });
  });
  if (replay) replay.addEventListener("click", function () {
    if (reduced() || !loaded || failed) { settle(); return; }
    inView = true;
    play();
    if (skip && !skip.hidden) skip.focus({ preventScroll: true });
  });

  if (motion.addEventListener) {
    motion.addEventListener("change", function () {
      if (reduced()) {
        settle();
        root.classList.add("is-static", "reduced");
      } else if (replay && loaded && !failed && !playing) {
        replay.hidden = false;
      }
    });
  }

  function ready() {
    loaded = true;
    if (reduced() || seenNow() || completedOrSkipped || !pending) {
      root.classList.add("is-static");
      settle();
      return;
    }
    maybeStart();
  }

  function loadOrUseInlineSvg() {
    if (stage.querySelector(":scope > svg")) {
      ready();
      return;
    }
    fetch("assets/joyful-line.svg")
      .then(function (r) {
        if (!r.ok) throw new Error("SVG HTTP " + r.status);
        return r.text();
      })
      .then(function (txt) {
        if (!/<svg[\s>]/i.test(txt) || txt.indexOf('id="cast-s7"') === -1) throw new Error("Invalid SVG");
        stage.insertAdjacentHTML("beforeend", txt);
        ready();
      })
      .catch(function () {
        failed = true;
        root.classList.add("is-static");
        settle();
      });
  }

  if (reduced() || seenNow()) {
    root.classList.add("is-static");
    pending = false;
  } else {
    pending = true;
  }

  if ("IntersectionObserver" in window) {
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        inView = entry.isIntersecting && entry.intersectionRatio >= 0.25;
      });
      maybeStart();
    }, { threshold: 0.25 });
    observer.observe(stage);
  }

  loadOrUseInlineSvg();
})();
