/* Woodstack trial request — posts to the same endpoint as the previous woodstack.ai form.
 *
 * Endpoint: POST https://api.woodstack.ai/api/trial (JSON). No Turnstile or captcha.
 * Payload matches the previous site's app.js:
 *   email, name, company, teamSize, planInterest, deployment, source, pageUrl, referrer,
 *   submittedAt, utm {first,last}, clickIds {first,last}, landingPage, initialReferrer
 * Attribution uses the same sessionStorage key ("woodstack_attribution_v1") that the
 * legacy pages' /app.js writes, so campaign data survives the jump to /#trial.
 * The optional "Initial Site Colorway" choice is a preview only and is not sent.
 */
(function () {
  "use strict";

  var API_BASE = "https://api.woodstack.ai";
  var ATTR_STORE_KEY = "woodstack_attribution_v1";
  var UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];
  var CLICK_ID_KEYS = ["gclid", "rdt_cid", "twclid", "fbclid", "li_fat_id"];
  var ATTR_KEYS = UTM_KEYS.concat(CLICK_ID_KEYS);
  var ATTR_VALUE_MAX = 500;
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  var SUPPORT = " or email support@woodstack.ai.";

  function cleanAttrValue(value) {
    if (typeof value !== "string") return "";
    return value.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, ATTR_VALUE_MAX);
  }
  function readAttrParams(search) {
    var out = {};
    var params;
    try { params = new URLSearchParams(search || ""); } catch (_) { return out; }
    ATTR_KEYS.forEach(function (key) {
      var v = cleanAttrValue(params.get(key) || "");
      if (v) out[key] = v;
    });
    return out;
  }
  function pickKeys(obj, keys) {
    var out = {};
    if (!obj || typeof obj !== "object") return out;
    keys.forEach(function (key) {
      var v = cleanAttrValue(obj[key]);
      if (v) out[key] = v;
    });
    return out;
  }
  var memoryAttribution = null;
  function loadAttribution() {
    try {
      var raw = sessionStorage.getItem(ATTR_STORE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") return parsed;
      }
    } catch (_) {}
    return memoryAttribution;
  }
  function saveAttribution(data) {
    memoryAttribution = data;
    try { sessionStorage.setItem(ATTR_STORE_KEY, JSON.stringify(data)); } catch (_) {}
  }
  function captureAttribution() {
    var fromUrl = readAttrParams(window.location.search);
    var tagged = Object.keys(fromUrl).length > 0;
    var now = new Date().toISOString();
    var path = window.location.pathname || "/";
    var store = loadAttribution();
    if (!store || typeof store !== "object" || !store.first || typeof store.first !== "object") {
      store = {
        first: Object.assign({}, fromUrl, {
          landingPage: path,
          referrer: cleanAttrValue(document.referrer || "").slice(0, 2000),
          capturedAt: now,
        }),
        last: null,
      };
      if (tagged) store.last = Object.assign({}, fromUrl, { landingPage: path, capturedAt: now });
    } else if (tagged) {
      store.last = Object.assign({}, fromUrl, { landingPage: path, capturedAt: now });
    }
    saveAttribution(store);
    return store;
  }
  function getAttribution() {
    var store = loadAttribution() || {};
    var first = store.first && typeof store.first === "object" ? store.first : {};
    var last = store.last && typeof store.last === "object" ? store.last : null;
    var current = readAttrParams(window.location.search);
    var effective = Object.keys(current).length ? current : pickKeys(last || first, ATTR_KEYS);
    return {
      utm: { first: pickKeys(first, UTM_KEYS), last: pickKeys(last || first, UTM_KEYS) },
      clickIds: { first: pickKeys(first, CLICK_ID_KEYS), last: pickKeys(last || first, CLICK_ID_KEYS) },
      effective: effective,
      landingPage: typeof first.landingPage === "string" ? first.landingPage : (window.location.pathname || "/"),
      initialReferrer: typeof first.referrer === "string" ? first.referrer : "",
    };
  }
  function attributedPageUrl(values) {
    var href = window.location.href;
    try {
      var url = new URL(href);
      var changed = false;
      ATTR_KEYS.forEach(function (key) {
        if (values[key] && !url.searchParams.get(key)) {
          url.searchParams.set(key, values[key]);
          changed = true;
        }
      });
      return changed ? url.toString() : href;
    } catch (_) {
      return href;
    }
  }
  captureAttribution();

  var form = document.getElementById("trialForm");
  if (!form) return;
  var confirmBox = document.getElementById("trialConfirm");
  var errorBox = document.getElementById("trialError");
  var submitBtn = form.querySelector('button[type="submit"]');
  var submitLabel = submitBtn ? submitBtn.textContent : "";
  var sending = false;

  function showError(message, focusEl) {
    if (confirmBox) confirmBox.hidden = true;
    if (errorBox) {
      errorBox.textContent = message;
      errorBox.hidden = false;
    }
    if (focusEl && typeof focusEl.focus === "function") focusEl.focus();
  }
  function clearMessages() {
    if (errorBox) { errorBox.textContent = ""; errorBox.hidden = true; }
  }
  function setLoading(loading) {
    sending = loading;
    if (!submitBtn) return;
    submitBtn.disabled = loading;
    submitBtn.setAttribute("aria-busy", String(loading));
    submitBtn.textContent = loading ? "Sending your request\u2026" : submitLabel;
  }
  function val(id) {
    var el = document.getElementById(id);
    return el ? (el.value || "").trim() : "";
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (sending) return;
    clearMessages();

    var name = val("trialName");
    var email = val("trialEmail");
    var company = val("trialTeam");
    var teamSize = val("trialSize");
    var planInterest = val("trialPlan");
    var deployEl = form.querySelector('input[name="deploy"]:checked');
    var deployment = deployEl ? deployEl.value : "";
    var honeypot = document.getElementById("trialWebsite");

    if (!name) return showError("Please enter your name.", document.getElementById("trialName"));
    if (!email || !EMAIL_RE.test(email)) return showError("Please enter a valid work email address.", document.getElementById("trialEmail"));
    if (!company) return showError("Please enter your company or team name.", document.getElementById("trialTeam"));
    if (!teamSize) return showError("Please select your team size.", document.getElementById("trialSize"));
    if (!planInterest) return showError("Please select the plan you are interested in.", document.getElementById("trialPlan"));
    if (deployment !== "cloud" && deployment !== "self-hosted") {
      return showError("Please choose Cloud or Self-Hosted.", form.querySelector('input[name="deploy"]'));
    }

    // Silently drop obvious bot submissions that filled the hidden field.
    if (honeypot && honeypot.value) return;

    var attribution = getAttribution();
    var payload = {
      email: email,
      name: name,
      company: company,
      teamSize: teamSize,
      planInterest: planInterest,
      deployment: deployment,
      source: window.location.pathname || "/",
      pageUrl: attributedPageUrl(attribution.effective),
      referrer: document.referrer || "",
      submittedAt: new Date().toISOString(),
      utm: attribution.utm,
      clickIds: attribution.clickIds,
      landingPage: attribution.landingPage,
      initialReferrer: attribution.initialReferrer,
    };

    setLoading(true);
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 20000) : null;

    fetch(API_BASE + "/api/trial", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
      signal: controller ? controller.signal : undefined,
    }).then(function (res) {
      if (timer) clearTimeout(timer);
      if (!res.ok) {
        return res.json().catch(function () { return null; }).then(function (data) {
          var detail = "";
          if (data && typeof data.error === "string") detail = data.error;
          else if (data && typeof data.message === "string") detail = data.message;
          if (res.status === 429) {
            showError("Too many requests right now. Please wait a minute and try again.");
          } else if (res.status >= 400 && res.status < 500) {
            showError(detail || "We couldn't accept that request. Please check your details and try again.");
          } else {
            showError("Our signup service is temporarily unavailable. Please try again shortly" + SUPPORT);
          }
        });
      }
      if (confirmBox) {
        confirmBox.textContent = "Stacky passed along your request. Thanks, " + name + ". We received your request for " + company +
          " and will follow up at " + email + ". No credit card is required.";
        confirmBox.hidden = false;
        if (typeof confirmBox.focus === "function") confirmBox.focus();
      }
      Array.prototype.forEach.call(form.querySelectorAll("input, select, button"), function (el) {
        if (el.type !== "hidden") el.disabled = true;
      });
      try {
        window.dispatchEvent(new CustomEvent("woodstack:trial_submitted", { detail: {
          planInterest: planInterest, teamSize: teamSize, deployment: deployment, source: payload.source, utm: payload.utm,
        } }));
      } catch (_) {}
    }).catch(function (err) {
      if (timer) clearTimeout(timer);
      var timedOut = err && err.name === "AbortError";
      showError(timedOut
        ? "The request timed out. Please check your connection and try again."
        : "We couldn't reach the signup service. Please check your connection and try again" + SUPPORT);
    }).then(function () {
      setLoading(false);
      if (confirmBox && !confirmBox.hidden && submitBtn) submitBtn.disabled = true;
    });
  });
})();
